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
		return errors.New("remote integrity mismatch")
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
	decrypt.Stdout = w
	if err := decrypt.Start(); err != nil {
		return err
	}
	_ = input.Close()
	done := make(chan error, 1)
	go func() {
		_, err := io.Copy(feed, io.TeeReader(reader, c))
		_ = feed.Close()
		done <- err
	}()
	de := decrypt.Wait()
	if de != nil {
		cancel()
	}
	fe := <-done
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if de != nil {
		return errors.New("decryption failed")
	}
	if fe != nil {
		return fmt.Errorf("download failed: %w", fe)
	}
	if c.n != s.m.Bytes || hex.EncodeToString(h.Sum(nil)) != s.m.SHA256 {
		return errors.New("download integrity mismatch")
	}
	return nil
}

// recoverTo writes the archive in the format the engine's restore tool reads.
// The compression record comes from the authenticated manifest.
func recoverTo(ctx context.Context, m Manifest, identity, dest string) (backup.Result, error) {
	return backup.Run(ctx, recoverySource(m, identity), dest)
}

func recoverySource(m Manifest, identity string) backup.Source {
	var src backup.Source = decryptSource{m, identity}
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
