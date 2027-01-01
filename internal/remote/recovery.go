package remote

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/lelianto/dbraft/internal/backup"
	"github.com/lelianto/dbraft/internal/compression"
	"github.com/lelianto/dbraft/internal/storage"
	"io"
	"os"
	"os/exec"
	"strings"
	"time"
)

type Manifest struct {
	Version     int
	Signature   string
	Path        string
	Bytes       int64
	SHA256      string
	Compression *compression.Resolved `json:",omitempty"`
	VerifiedAt  time.Time
	KeyID       string `json:",omitempty"`
}

func Verify(ctx context.Context, m Manifest) error {
	keys, e := loadManifestKeys()
	if e != nil {
		return e
	}
	if e = keys.authenticate(m); e != nil {
		return e
	}
	return verifyBytes(ctx, m)
}
func validArchiveManifest(m Manifest) bool {
	if !strings.HasSuffix(m.Path, ".age") ||
		!remotePattern.MatchString(strings.TrimSuffix(m.Path, ".age")) || m.Bytes <= 0 || len(m.SHA256) != 64 {
		return false
	}
	switch m.Version {
	case 1:
		return m.KeyID == ""
	case 2:
		return manifestKeyIDPattern.MatchString(m.KeyID)
	default:
		return false
	}
}

var errRemoteMismatch = errors.New("remote integrity mismatch")

func verifyBytes(ctx context.Context, m Manifest) error {
	if !validArchiveManifest(m) {
		return errors.New("invalid manifest")
	}
	backend, key, err := archiveLocation(m.Path)
	if err != nil {
		return err
	}
	reader, err := backend.Get(ctx, key)
	if err != nil {
		return fmt.Errorf("remote read failed: %w", err)
	}
	defer reader.Close()
	h := sha256.New()
	count := &counter{w: h}
	if _, err := io.Copy(count, reader); err != nil {
		return fmt.Errorf("remote read failed: %w", err)
	}
	if count.n != m.Bytes || hex.EncodeToString(h.Sum(nil)) != m.SHA256 {
		return errRemoteMismatch
	}
	return nil
}

type counter struct {
	w io.Writer
	n int64
}

func (c *counter) Write(p []byte) (int, error) { n, e := c.w.Write(p); c.n += int64(n); return n, e }

func LoadManifest(path string) (Manifest, error) {
	var m Manifest
	f, e := os.Open(path)
	if e != nil {
		return m, e
	}
	defer f.Close()
	d := json.NewDecoder(io.LimitReader(f, storage.MaxManifestBytes))
	d.DisallowUnknownFields()
	if e = d.Decode(&m); e != nil {
		return m, e
	}
	var extra any
	if e = d.Decode(&extra); e != io.EOF {
		return m, errors.New("invalid trailing manifest data")
	}
	return m, nil
}

type decryptSource struct {
	m        Manifest
	identity string
	// drain finishes the download after age rejects the archive, so a digest
	// mismatch can be told apart from a wrong identity.
	drain bool
}

// outputWriter remembers a failure to write the decrypted data. age itself only
// reports a closed pipe.
type outputWriter struct {
	w   io.Writer
	err error
}

func (o *outputWriter) Write(p []byte) (int, error) {
	n, err := o.w.Write(p)
	if err != nil {
		o.err = err
	}
	return n, err
}

// drainWriter discards data once its destination stops accepting it.
type drainWriter struct {
	w      io.Writer
	closed bool
}

func (d *drainWriter) Write(p []byte) (int, error) {
	if !d.closed {
		if _, err := d.w.Write(p); err != nil {
			d.closed = true
		}
	}
	return len(p), nil
}

func (s decryptSource) Export(ctx context.Context, w io.Writer) error {
	backend, key, err := archiveLocation(s.m.Path)
	if err != nil {
		return err
	}
	fetchCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	reader, err := backend.Get(fetchCtx, key)
	if err != nil {
		return fmt.Errorf("download failed: %w", err)
	}
	defer reader.Close()
	input, feed, err := os.Pipe()
	if err != nil {
		return err
	}
	defer input.Close()
	defer feed.Close()
	h := sha256.New()
	c := &counter{w: h}
	decrypt := exec.CommandContext(ctx, "age", "--decrypt", "--identity", s.identity)
	decrypt.Stdin = input
	output := &outputWriter{w: w}
	decrypt.Stdout = output
	if err := decrypt.Start(); err != nil {
		return err
	}
	_ = input.Close()
	done := make(chan error, 1)
	go func() {
		var target io.Writer = feed
		if s.drain {
			target = &drainWriter{w: feed}
		}
		// One byte past the signed size is enough to detect a longer object.
		_, err := io.Copy(target, io.TeeReader(io.LimitReader(reader, s.m.Bytes+1), c))
		_ = feed.Close()
		done <- err
	}()
	de := decrypt.Wait()
	if de != nil && (!s.drain || output.err != nil) {
		cancel()
	}
	fe := <-done
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if output.err != nil {
		return fmt.Errorf("write recovered archive: %w", output.err)
	}
	// A finished download that differs from the manifest is an integrity
	// failure, even when age also rejected the ciphertext.
	if fe == nil && (c.n != s.m.Bytes || hex.EncodeToString(h.Sum(nil)) != s.m.SHA256) {
		return ErrDownloadIntegrity
	}
	// Without draining, a failed download may only be the result of age exiting.
	if de != nil && (fe == nil || !s.drain) {
		return ErrDecryption
	}
	if fe != nil {
		return fmt.Errorf("download failed: %w", fe)
	}
	return nil
}

var (
	// ErrDecryption reports that age could not decrypt the archive, for
	// example with the wrong identity.
	ErrDecryption = errors.New("decryption failed")
	// ErrDownloadIntegrity reports ciphertext that differs from its manifest.
	ErrDownloadIntegrity = errors.New("download integrity mismatch")
	// ErrArchiveTooLarge reports an archive above the caller's size limit.
	ErrArchiveTooLarge = errors.New("archive exceeds size limit")
)

// recoverTo writes the archive in the format the engine's restore tool reads.
// The compression record comes from the authenticated manifest.
func recoverTo(ctx context.Context, m Manifest, identity, dest string) (backup.Result, error) {
	return backup.Run(ctx, recoverySource(m, identity, false), dest)
}

func recoverySource(m Manifest, identity string, drain bool) backup.Source {
	var src backup.Source = decryptSource{m: m, identity: identity, drain: drain}
	if compression.NeedsUnwrap(m.Compression) {
		src = unwrapSource{src}
	}
	return src
}

type unwrapSource struct{ source backup.Source }

func (s unwrapSource) Export(ctx context.Context, w io.Writer) error {
	reader, writer := io.Pipe()
	done := make(chan error, 1)
	go func() {
		err := s.source.Export(ctx, writer)
		_ = writer.CloseWithError(err)
		done <- err
	}()
	unwrapErr := compression.Unwrap(w, reader)
	_ = reader.CloseWithError(unwrapErr)
	sourceErr := <-done
	if unwrapErr != nil {
		return unwrapErr
	}
	return sourceErr
}

// RestoreArchive recovers a local dump without touching any database.
func RestoreArchive(ctx context.Context, m Manifest, identity, dest string) (backup.Result, error) {
	if identity == "" || dest == "" {
		return backup.Result{}, errors.New("identity and output required")
	}
	if err := Verify(ctx, m); err != nil {
		return backup.Result{}, err
	}
	return recoverTo(ctx, m, identity, dest)
}
