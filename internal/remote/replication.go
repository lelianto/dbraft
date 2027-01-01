package remote

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/lelianto/dbraft/internal/backup"
	"github.com/lelianto/dbraft/internal/storage"
)

// MaxReplicas bounds the extra destinations of one backup.
const MaxReplicas = 4

// ErrSharedDestination rejects replicas that reuse a remote, and so its credentials.
var ErrSharedDestination = errors.New("each backup destination needs its own rclone remote and credentials")

// Variables so tests can shorten them.
var (
	replicaAttempts = 3
	replicaBackoff  = 2 * time.Second
)

// DestinationResult reports one destination of a backup.
type DestinationResult struct {
	Destination string `json:"destination"`
	// Role is "primary" or "replica".
	Role string `json:"role"`
	// Status is "verified", "failed", or "skipped" when an earlier step failed.
	Status   string `json:"status"`
	Attempts int    `json:"attempts"`
	Error    string `json:"error,omitempty"`
}

// ReplicationError reports a backup that did not reach every destination.
// The backup is not successful, even when some copies are verified.
type ReplicationError struct {
	Results []DestinationResult
	Err     error
}

func (e *ReplicationError) Error() string {
	failed := 0
	for _, r := range e.Results {
		if r.Status != "verified" {
			failed++
		}
	}
	return fmt.Sprintf("backup incomplete on %d of %d destinations: %v", failed, len(e.Results), e.Err)
}

func (e *ReplicationError) Unwrap() error { return e.Err }

// ParseReplicas splits a comma-separated list of rclone destinations.
func ParseReplicas(value string) []string {
	var replicas []string
	for _, item := range strings.Split(value, ",") {
		if item = strings.TrimSpace(item); item != "" {
			replicas = append(replicas, item)
		}
	}
	return replicas
}

// ValidateDestinations checks that the primary and every replica are valid
// rclone destinations on different remotes, so no two copies share credentials.
func ValidateDestinations(primary string, replicas []string) error {
	if len(replicas) > MaxReplicas {
		return fmt.Errorf("at most %d replica destinations are supported", MaxReplicas)
	}
	seen := map[string]bool{}
	for _, destination := range append([]string{primary}, replicas...) {
		if !remotePattern.MatchString(destination) {
			return errors.New("invalid backup destination")
		}
		name, _, _ := strings.Cut(destination, ":")
		if seen[strings.ToLower(name)] {
			return ErrSharedDestination
		}
		seen[strings.ToLower(name)] = true
	}
	return nil
}

// RunWithReplicas encrypts once, publishes to the primary destination, and then
// copies the same ciphertext to each replica with its own signed manifest. It
// succeeds only when every destination is verified. Replicas are skipped when
// the primary fails, and each replica is retried a bounded number of times.
func RunWithReplicas(ctx context.Context, src backup.Source, recipient, primary string, replicas []string, name string, beforeUpload func(backup.Result) error) (backup.Result, []DestinationResult, error) {
	if err := ValidateDestinations(primary, replicas); err != nil {
		return backup.Result{}, nil, err
	}
	mode, err := compressionMode()
	if err != nil {
		return backup.Result{}, nil, err
	}
	result, results, err := runEncrypted(ctx, src, recipient, primary, replicas, name, mode, beforeUpload)
	if err != nil && len(replicas) > 0 {
		err = &ReplicationError{Results: results, Err: err}
	}
	return result, results, err
}

// replicate copies a verified primary backup to every replica.
func replicate(ctx context.Context, keys manifestKeys, local string, spec storage.ObjectSpec, primary Manifest, replicas []string, results []DestinationResult) error {
	var failures []error
	for i, destination := range replicas {
		r := &results[i+1]
		for r.Attempts < replicaAttempts {
			if r.Attempts > 0 {
				select {
				case <-ctx.Done():
				case <-time.After(replicaBackoff * time.Duration(r.Attempts)):
				}
			}
			if ctx.Err() != nil {
				break
			}
			r.Attempts++
			err := publishReplica(ctx, keys, local, spec, primary, destination)
			if err == nil {
				r.Status, r.Error = "verified", ""
				break
			}
			r.Status, r.Error = "failed", err.Error()
			var permanent permanentError
			if errors.As(err, &permanent) {
				break
			}
		}
		if ctx.Err() != nil && r.Status != "verified" {
			r.Status, r.Error = "failed", ctx.Err().Error()
		}
		if r.Status != "verified" {
			failures = append(failures, fmt.Errorf("replica %s: %s", destination, r.Error))
		}
	}
	return errors.Join(failures...)
}

type permanentError struct{ error }

func (e permanentError) Unwrap() error { return e.error }

// publishReplica is safe to repeat: an archive or manifest left by an earlier
// attempt is accepted only when it matches this backup, and is never replaced.
func publishReplica(ctx context.Context, keys manifestKeys, local string, spec storage.ObjectSpec, primary Manifest, destination string) error {
	backend, err := storage.NewRcloneBackend(destination)
	if err != nil {
		return permanentError{err}
	}
	target, err := backend.ObjectPath(spec.Key)
	if err != nil {
		return permanentError{err}
	}
	m := Manifest{Path: target, Bytes: primary.Bytes, SHA256: primary.SHA256, Compression: primary.Compression}
	keys.prepare(&m)
	// An earlier attempt may have uploaded the archive before failing, so an
	// existing object is accepted only when it holds exactly this ciphertext.
	err = backend.PutEncryptedFile(ctx, spec, local)
	existed := errors.Is(err, storage.ErrAlreadyExists)
	if err != nil && !existed {
		return fmt.Errorf("encrypted upload failed: %w", err)
	}
	if err := verifyBytes(ctx, m); existed && errors.Is(err, errRemoteMismatch) {
		return permanentError{errors.New("a different object already uses this backup name")}
	} else if err != nil {
		return err
	}
	m.VerifiedAt = time.Now().UTC()
	if err := keys.sign(&m); err != nil {
		return permanentError{err}
	}
	data, err := json.Marshal(m)
	if err != nil {
		return permanentError{err}
	}
	err = backend.PutManifest(ctx, spec.Key+".json", data)
	if errors.Is(err, storage.ErrAlreadyExists) {
		existing, verifyErr := (Catalog{Destination: destination}).authenticatedManifest(ctx, strings.TrimSuffix(spec.Key, ".age"))
		if err := ctx.Err(); err != nil {
			return err
		}
		if verifyErr != nil && (!errors.Is(verifyErr, ErrUnverified) ||
			errors.Is(verifyErr, ErrStorageUnavailable) || errors.Is(verifyErr, storage.ErrNotFound)) {
			return fmt.Errorf("cannot read existing replica manifest: %w", verifyErr)
		}
		if verifyErr != nil || existing.SHA256 != m.SHA256 || existing.Bytes != m.Bytes {
			return permanentError{errors.New("a different manifest already uses this backup name")}
		}
		return nil
	}
	if err != nil {
		return fmt.Errorf("manifest upload failed: %w", err)
	}
	return nil
}
