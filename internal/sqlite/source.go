package sqlite

import (
	"context"
	"errors"
	"fmt"
	"github.com/lelianto/dbraft/internal/compression"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"

	"github.com/lelianto/dbraft/internal/config"
)

// Source backs up a SQLite database with the online backup API.
type Source struct{}

func databasePath() (string, error) {
	raw := config.Env("SQLITE_PATH")
	if raw == "" {
		return "", errors.New("DBRAFT_SQLITE_PATH required")
	}
	path, err := filepath.Abs(raw)
	if err != nil {
		return "", err
	}
	info, err := os.Stat(path)
	if err != nil {
		return "", err
	}
	if !info.Mode().IsRegular() {
		return "", errors.New("SQLite database must be a regular file")
	}
	return path, nil
}

func (Source) Compression() (compression.Resolved, error) { return compression.ForEngine("sqlite") }

func (Source) Export(ctx context.Context, w io.Writer) (err error) {
	resolved, err := compression.ForEngine("sqlite")
	if err != nil {
		return err
	}
	wrapped, err := compression.Wrap(w, resolved)
	if err != nil {
		return err
	}
	w = wrapped
	defer func() {
		if cerr := wrapped.Close(); err == nil {
			err = cerr
		}
	}()
	if err := ctx.Err(); err != nil {
		return err
	}
	path, err := databasePath()
	if err != nil {
		return err
	}
	dir, err := os.MkdirTemp("", "dbraft-sqlite-*")
	if err != nil {
		return err
	}
	defer os.RemoveAll(dir)
	const snapshot = "snapshot.db"
	// .backup uses the SQLite online backup API and produces a consistent
	// snapshot while other connections continue to write.
	cmd := exec.CommandContext(ctx, "sqlite3", "-batch", "-bail", "-readonly",
		"-cmd", ".timeout 15000", path, ".backup "+snapshot)
	cmd.Dir = dir
	cmd.Stderr = io.Discard
	if err := cmd.Run(); err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return fmt.Errorf("sqlite3 backup failed: %w", err)
	}
	check := exec.CommandContext(ctx, "sqlite3", "-batch", "-bail", "-readonly", snapshot, "PRAGMA integrity_check;")
	check.Dir = dir
	check.Stderr = io.Discard
	output, err := check.Output()
	if err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return fmt.Errorf("SQLite backup integrity check failed: %w", err)
	}
	if strings.TrimSpace(string(output)) != "ok" {
		return errors.New("SQLite backup integrity check failed")
	}
	file, err := os.Open(filepath.Join(dir, snapshot))
	if err != nil {
		return err
	}
	defer file.Close()
	buf := make([]byte, 64*1024)
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		n, err := file.Read(buf)
		if n > 0 {
			if _, writeErr := w.Write(buf[:n]); writeErr != nil {
				return writeErr
			}
		}
		if err == io.EOF {
			return nil
		}
		if err != nil {
			return err
		}
	}
}
