// Package remote implements encrypted-only remote backups.
package remote

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/lelianto/dbraft/internal/compression"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/lelianto/dbraft/internal/backup"
	"github.com/lelianto/dbraft/internal/storage"
	"github.com/lelianto/dbraft/internal/workflow"
)

type encryptedSource struct {
	source    backup.Source
	recipient string
}

func (s encryptedSource) Compression() (compression.Resolved, error) {
	if r, ok := s.source.(backup.CompressionReporter); ok {
		return r.Compression()
	}
	return compression.Resolved{Algorithm: "none"}, nil
}

func (s encryptedSource) Export(ctx context.Context, w io.Writer) error {
	cmd := exec.CommandContext(ctx, "age", "--encrypt", "--recipient", s.recipient)
	cmd.Stdout = w
	cmd.Stderr = io.Discard
	pipe, err := cmd.StdinPipe()
	if err != nil {
		return err
	}
	if err = cmd.Start(); err != nil {
		return err
	}
	written := &counter{w: pipe}
	exportErr := s.source.Export(ctx, written)
	if exportErr == nil && written.n == 0 {
		exportErr = errors.New("database export was empty")
	}
	closeErr := pipe.Close()
	if exportErr != nil || closeErr != nil {
		_ = cmd.Process.Kill()
	}
	waitErr := cmd.Wait()
	if exportErr != nil {
		return exportErr
	}
	if closeErr != nil {
		return closeErr
	}
	if waitErr != nil {
		return fmt.Errorf("encryption failed: %w", waitErr)
	}
	return ctx.Err()
}

var remotePattern = regexp.MustCompile("^[A-Za-z0-9_-]+:[A-Za-z0-9_/-]*$")
var namePattern = regexp.MustCompile("^[A-Za-z0-9_-]+[.]age$")
var recipientPattern = regexp.MustCompile("^age1[0-9a-z]+$")

// Run accepts a source, never a preexisting upload file. Only successful
// age output can reach rclone. Remote names must be unique per backup.
func Run(ctx context.Context, src backup.Source, recipient, destination, name string) (backup.Result, error) {
	return RunWithUploadCheck(ctx, src, recipient, destination, name, nil)
}

// RunWithUploadCheck records the upload boundary before the first remote side effect.
func RunWithUploadCheck(ctx context.Context, src backup.Source, recipient, destination, name string, beforeUpload func() error) (backup.Result, error) {
	mode, err := compressionMode()
	if err != nil {
		return backup.Result{}, err
	}
	var check func(backup.Result) error
	if beforeUpload != nil {
		check = func(backup.Result) error { return beforeUpload() }
	}
	result, _, err := runEncrypted(ctx, src, recipient, destination, nil, name, mode, check)
	return result, err
}

// RunWithResultCheck records the staged ciphertext digest before uploading a
// source whose compression format is defined independently of database settings.
func RunWithResultCheck(ctx context.Context, src backup.Source, recipient, destination, name string, check func(backup.Result) error) (backup.Result, error) {
	result, _, err := runEncrypted(ctx, src, recipient, destination, nil, name, true, check)
	return result, err
}

// compressionMode reports whether manifests should record the compression used.
func compressionMode() (bool, error) {
	mode, err := compression.FromEnv()
	if err != nil {
		return false, err
	}
	return mode.Mode != compression.ModeDefault, nil
}

// runEncrypted returns one result per destination, primary first, whenever it
// gets far enough to know the destinations.
func runEncrypted(ctx context.Context, src backup.Source, recipient, destination string, replicas []string, name string, recordCompression bool, beforeUpload func(backup.Result) error) (backup.Result, []DestinationResult, error) {
	results := []DestinationResult{{Destination: destination, Role: "primary", Status: "failed"}}
	for _, replica := range replicas {
		results = append(results, DestinationResult{Destination: replica, Role: "replica", Status: "skipped"})
	}
	fail := func(err error) (backup.Result, []DestinationResult, error) {
		if results[0].Error == "" {
			results[0].Error = err.Error()
		}
		return backup.Result{}, results, err
	}
	if !recipientPattern.MatchString(recipient) {
		return fail(errors.New("native age public recipient required"))
	}
	backend, err := storage.NewRcloneBackend(destination)
	if err != nil || !namePattern.MatchString(name) {
		return fail(errors.New("invalid remote or backup name"))
	}
	target, err := backend.ObjectPath(name)
	if err != nil {
		return fail(err)
	}
	keys, err := loadManifestKeys()
	if err != nil {
		return fail(err)
	}
	dir, err := os.MkdirTemp("", "dbraft-encrypted-*")
	if err != nil {
		return fail(err)
	}
	defer os.RemoveAll(dir)
	local := filepath.Join(dir, name)
	workflow.Stage("export")
	result, err := backup.Run(ctx, encryptedSource{src, recipient}, local)
	if err != nil {
		return fail(err)
	}
	if beforeUpload != nil {
		if err := beforeUpload(result); err != nil {
			return fail(err)
		}
	}
	workflow.Stage("upload")
	results[0].Attempts = 1
	spec := storage.ObjectSpec{Key: name, Bytes: result.Bytes, SHA256: result.SHA256, Encrypted: true, Encryption: "age"}
	if err = backend.PutEncryptedFile(ctx, spec, local); err != nil {
		return fail(fmt.Errorf("encrypted upload failed: %w", err))
	}
	result.Path = target
	m := Manifest{Path: target, Bytes: result.Bytes, SHA256: result.SHA256}
	// Default archives keep the historical manifest shape for older recovery hosts.
	if recordCompression {
		m.Compression = result.Compression
	}
	keys.prepare(&m)
	workflow.Stage("verify")
	if err := verifyBytes(ctx, m); err != nil {
		return fail(err)
	}
	m.VerifiedAt = time.Now().UTC()
	if err := keys.sign(&m); err != nil {
		return fail(err)
	}
	data, err := json.Marshal(m)
	if err != nil {
		return fail(err)
	}
	if err = backend.PutManifest(ctx, name+".json", data); err != nil {
		return fail(fmt.Errorf("manifest upload failed: %w", err))
	}
	results[0].Status = "verified"
	if len(replicas) > 0 {
		workflow.Stage("replicate")
		if err := replicate(ctx, keys, local, spec, m, replicas, results); err != nil {
			return result, results, err
		}
	}
	return result, results, nil
}

func archiveLocation(path string) (*storage.RcloneBackend, string, error) {
	remote, relative, found := strings.Cut(path, ":")
	if !found {
		return nil, "", errors.New("invalid remote archive path")
	}
	destination, key := remote+":", relative
	if slash := strings.LastIndexByte(relative, '/'); slash >= 0 {
		destination += relative[:slash+1]
		key = relative[slash+1:]
	}
	backend, err := storage.NewRcloneBackend(destination)
	return backend, key, err
}
