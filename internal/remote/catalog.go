package remote

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"os/exec"
	"regexp"
	"strings"
	"time"

	"github.com/lelianto/dbraft/internal/backup"
	"github.com/lelianto/dbraft/internal/storage"
)

var backupID = regexp.MustCompile("^[A-Za-z0-9_-]{1,100}$")
var ErrUnverified = errors.New("backup could not be verified")

// ErrStorageUnavailable reports that a manifest could not be read from storage.
// It is always joined with ErrUnverified, so callers that only need to know
// whether a backup is verified can keep checking that error.
var ErrStorageUnavailable = errors.New("backup storage unavailable")

func manifestReadError(err error) error {
	if errors.Is(err, storage.ErrNotFound) {
		return fmt.Errorf("%w: %w", ErrUnverified, storage.ErrNotFound)
	}
	return fmt.Errorf("%w: %w", ErrUnverified, ErrStorageUnavailable)
}

type Catalog struct {
	Destination string
}

func (c Catalog) List(ctx context.Context) ([]string, error) {
	return c.list(ctx, "")
}

func (c Catalog) Delete(ctx context.Context, id string) error {
	manifest, err := c.Verify(ctx, id)
	if err != nil {
		return err
	}
	backend, key, err := archiveLocation(manifest.Path)
	if err != nil {
		return err
	}
	for _, object := range []string{key, key + ".json"} {
		if err := backend.Delete(ctx, object); err != nil {
			return errors.New("remote deletion failed")
		}
	}
	return nil
}

// Reconcile returns the verified ciphertext digest, or an empty digest when both objects are absent.
func (c Catalog) Reconcile(ctx context.Context, id string) (string, error) {
	if !backupID.MatchString(id) {
		return "", ErrUnverified
	}
	ids, err := c.list(ctx, id)
	if err != nil || len(ids) == 0 {
		return "", err
	}
	manifest, err := c.Verify(ctx, id)
	if err != nil {
		return "", err
	}
	return manifest.SHA256, nil
}

func (c Catalog) list(ctx context.Context, id string) ([]string, error) {
	if !remotePattern.MatchString(c.Destination) {
		return nil, errors.New("invalid remote")
	}
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	args := []string{"lsf", "--files-only"}
	if id != "" {
		args = append(args, "--include", "/"+id+".age", "--include", "/"+id+".age.json")
	}
	cmd := exec.CommandContext(ctx, "rclone", append(args, "--", c.Destination)...)
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, err
	}
	if err = cmd.Start(); err != nil {
		return nil, err
	}
	ids := make(map[string]bool)
	scanner := bufio.NewScanner(stdout)
	for lines := 0; scanner.Scan(); lines++ {
		if lines >= 20000 {
			cancel()
			_ = cmd.Wait()
			return nil, errors.New("remote catalog exceeds limit")
		}
		name := scanner.Text()
		id, found := strings.CutSuffix(name, ".age.json")
		if !found {
			id, found = strings.CutSuffix(name, ".age")
		}
		if found && backupID.MatchString(id) {
			ids[id] = true
		}
	}
	if scanner.Err() != nil {
		cancel()
	}
	if err = cmd.Wait(); err != nil || scanner.Err() != nil {
		var exitErr *exec.ExitError
		if id != "" && scanner.Err() == nil && len(ids) == 0 && ctx.Err() == nil &&
			errors.As(err, &exitErr) && exitErr.ExitCode() == 3 {
			return []string{}, nil
		}
		return nil, errors.New("remote catalog unavailable")
	}
	result := make([]string, 0, len(ids))
	for id := range ids {
		result = append(result, id)
	}
	return result, nil
}

// Verify derives the remote object from server configuration before accepting its signed manifest.
func (c Catalog) Verify(ctx context.Context, id string) (Manifest, error) {
	m, err := c.authenticatedManifest(ctx, id)
	if err != nil {
		return Manifest{}, err
	}
	if verifyBytes(ctx, m) != nil {
		return Manifest{}, ErrUnverified
	}
	return m, nil
}

// Restore authenticates the remote manifest and checks the ciphertext while decrypting.
func (c Catalog) Restore(ctx context.Context, id, identity, dest string) (backup.Result, error) {
	if identity == "" || dest == "" {
		return backup.Result{}, errors.New("identity and output required")
	}
	m, err := c.authenticatedManifest(ctx, id)
	if err != nil {
		return backup.Result{}, err
	}
	return recoverTo(ctx, m, identity, dest)
}

// RestoreBounded authenticates the archive and bounds ciphertext and decoded data.
// When decryption fails, it reads the rest of the bounded download to report
// whether the ciphertext still matches its manifest.
func (c Catalog) RestoreBounded(ctx context.Context, id, identity, dest string, maxBytes int64) (backup.Result, error) {
	if identity == "" || dest == "" || maxBytes <= 0 {
		return backup.Result{}, errors.New("identity, output and a positive size limit required")
	}
	m, err := c.authenticatedManifest(ctx, id)
	if err != nil {
		return backup.Result{}, err
	}
	if m.Bytes > maxBytes {
		return backup.Result{}, fmt.Errorf("%w: ciphertext", ErrArchiveTooLarge)
	}
	return backup.Run(ctx, boundedArchive{recoverySource(m, identity, true), maxBytes}, dest)
}

type boundedArchive struct {
	source backup.Source
	limit  int64
}

func (a boundedArchive) Export(ctx context.Context, writer io.Writer) error {
	return a.source.Export(ctx, &archiveLimit{writer: writer, remaining: a.limit})
}

type archiveLimit struct {
	writer    io.Writer
	remaining int64
}

func (w *archiveLimit) Write(data []byte) (int, error) {
	if int64(len(data)) > w.remaining {
		return 0, fmt.Errorf("%w: decoded data", ErrArchiveTooLarge)
	}
	n, err := w.writer.Write(data)
	w.remaining -= int64(n)
	return n, err
}

func (c Catalog) authenticatedManifest(ctx context.Context, id string) (Manifest, error) {
	if !backupID.MatchString(id) || !remotePattern.MatchString(c.Destination) {
		return Manifest{}, ErrUnverified
	}
	keys, err := loadManifestKeys()
	if err != nil {
		return Manifest{}, err
	}
	backend, err := storage.NewRcloneBackend(c.Destination)
	if err != nil {
		return Manifest{}, err
	}
	key := id + ".age"
	target, err := backend.ObjectPath(key)
	if err != nil {
		return Manifest{}, ErrUnverified
	}
	reader, err := backend.Get(ctx, key+".json")
	if err != nil {
		return Manifest{}, manifestReadError(err)
	}
	defer reader.Close()
	raw, err := io.ReadAll(io.LimitReader(reader, storage.MaxManifestBytes+1))
	if err != nil {
		return Manifest{}, manifestReadError(err)
	}
	if len(raw) > storage.MaxManifestBytes {
		return Manifest{}, ErrUnverified
	}
	var m Manifest
	if json.Unmarshal(raw, &m) != nil || m.Path != target || !validArchiveManifest(m) || m.VerifiedAt.IsZero() ||
		m.VerifiedAt.After(time.Now()) || keys.authenticate(m) != nil {
		return Manifest{}, ErrUnverified
	}
	return m, nil
}

type storageQuota struct {
	Total *int64 `json:"total"`
	Used  *int64 `json:"used"`
	Free  *int64 `json:"free"`
}

type storageDestination struct {
	Destination string `json:"destination"`
	Backend     string `json:"backend"`
}

type storageUsage struct {
	storageQuota
	storageDestination
	BackupBytes   *int64 `json:"backupBytes"`
	ArchiveBytes  *int64 `json:"archiveBytes"`
	ManifestBytes *int64 `json:"manifestBytes"`
	ObjectCount   *int64 `json:"objectCount"`
}

func (c Catalog) StorageDestination(ctx context.Context) (any, error) {
	return c.storageDestination(ctx)
}

func (c Catalog) storageDestination(ctx context.Context) (storageDestination, error) {
	if !remotePattern.MatchString(c.Destination) {
		return storageDestination{}, errors.New("invalid remote")
	}
	name, _, _ := strings.Cut(c.Destination, ":")
	destination := storageDestination{Destination: c.Destination}
	if output, err := storageCommand(ctx, time.Second, "listremotes", "--long"); err == nil {
		for _, line := range strings.Split(string(output), "\n") {
			if fields := strings.Fields(line); len(fields) >= 2 && strings.EqualFold(fields[0], name+":") {
				destination.Backend = fields[1]
				break
			}
		}
	}
	return destination, nil
}

func storageCommand(ctx context.Context, timeout time.Duration, args ...string) ([]byte, error) {
	commandCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	return exec.CommandContext(commandCtx, "rclone", args...).Output()
}

type storageSize struct {
	Bytes    *int64 `json:"bytes"`
	Count    *int64 `json:"count"`
	Sizeless int64  `json:"sizeless"`
}

func parseStorageSize(output []byte) storageSize {
	var size storageSize
	if json.Unmarshal(output, &size) != nil {
		return storageSize{}
	}
	if size.Sizeless != 0 || (size.Bytes != nil && *size.Bytes < 0) {
		size.Bytes = nil
	}
	if size.Count != nil && *size.Count < 0 {
		size.Count = nil
	}
	return size
}

func sumStorageValues(first, second *int64) *int64 {
	if first == nil || second == nil || *first > math.MaxInt64-*second {
		return nil
	}
	total := *first + *second
	return &total
}

func (c Catalog) objectSize(ctx context.Context, pattern string) storageSize {
	output, err := storageCommand(ctx, 10*time.Second, "size", "--json", "--max-depth", "1", "--include", pattern, "--", c.Destination)
	if err != nil {
		return storageSize{}
	}
	return parseStorageSize(output)
}

func (c Catalog) Quota(ctx context.Context) (any, error) {
	destination, err := c.storageDestination(ctx)
	if err != nil {
		return nil, err
	}
	usage := storageUsage{storageDestination: destination}
	manifestSizes := make(chan storageSize, 1)
	go func() { manifestSizes <- c.objectSize(ctx, "/*.age.json") }()
	archives := c.objectSize(ctx, "/*.age")
	manifests := <-manifestSizes
	usage.ArchiveBytes = archives.Bytes
	usage.ManifestBytes = manifests.Bytes
	usage.BackupBytes = sumStorageValues(archives.Bytes, manifests.Bytes)
	usage.ObjectCount = sumStorageValues(archives.Count, manifests.Count)
	if output, err := storageCommand(ctx, 4*time.Second, "about", c.Destination, "--json"); err == nil {
		var quota storageQuota
		if json.Unmarshal(output, &quota) == nil {
			usage.storageQuota = quota
		}
	}
	return usage, nil
}
