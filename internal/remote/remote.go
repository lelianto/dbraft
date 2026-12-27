// Package remote implements encrypted-only remote backups.
package remote

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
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
	return RunWithOptions(ctx, src, recipient, destination, name, RunOptions{BeforeUpload: beforeUpload})
}

type RunOptions struct {
	BeforeUpload func() error
	// BeforeUploadResult runs before any remote write and receives ciphertext metadata.
	BeforeUploadResult func(backup.Result) error
	Compression        *backup.Compression
}

// RunWithOptions exports and verifies an encrypted backup and signs its metadata.
func RunWithOptions(ctx context.Context, src backup.Source, recipient, destination, name string, opts RunOptions) (backup.Result, error) {
	if opts.Compression != nil && !opts.Compression.Valid() {
		return backup.Result{}, errors.New("invalid backup compression metadata")
	}
	if !recipientPattern.MatchString(recipient) {
		return backup.Result{}, errors.New("native age public recipient required")
	}
	backend, err := storage.NewRcloneBackend(destination)
	if err != nil || !namePattern.MatchString(name) {
		return backup.Result{}, errors.New("invalid remote or backup name")
	}
	target, err := backend.ObjectPath(name)
	if err != nil {
		return backup.Result{}, err
	}
	keys, err := loadManifestKeys()
	if err != nil {
		return backup.Result{}, err
	}
	dir, err := os.MkdirTemp("", "dbraft-encrypted-*")
	if err != nil {
		return backup.Result{}, err
	}
	defer os.RemoveAll(dir)
	local := filepath.Join(dir, name)
	workflow.Stage("export")
	result, err := backup.Run(ctx, encryptedSource{src, recipient}, local)
	if err != nil {
		return backup.Result{}, err
	}
	if opts.BeforeUpload != nil {
		if err := opts.BeforeUpload(); err != nil {
			return backup.Result{}, err
		}
	}
	if opts.BeforeUploadResult != nil {
		if err := opts.BeforeUploadResult(backup.Result{Path: target, Bytes: result.Bytes, SHA256: result.SHA256}); err != nil {
			return backup.Result{}, err
		}
	}
	workflow.Stage("upload")
	spec := storage.ObjectSpec{Key: name, Bytes: result.Bytes, SHA256: result.SHA256, Encrypted: true, Encryption: "age"}
	if err = backend.PutEncryptedFile(ctx, spec, local); err != nil {
		return backup.Result{}, fmt.Errorf("encrypted upload failed: %w", err)
	}
	result.Path = target
	m := Manifest{Path: target, Bytes: result.Bytes, SHA256: result.SHA256, Compression: opts.Compression}
	keys.prepare(&m)
	workflow.Stage("verify")
	if err := verifyBytes(ctx, m); err != nil {
		return backup.Result{}, err
	}
	m.VerifiedAt = time.Now().UTC()
	if err := keys.sign(&m); err != nil {
		return backup.Result{}, err
	}
	data, err := json.Marshal(m)
	if err != nil {
		return backup.Result{}, err
	}
	if err = backend.PutManifest(ctx, name+".json", data); err != nil {
		return backup.Result{}, fmt.Errorf("manifest upload failed: %w", err)
	}
	return result, nil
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
