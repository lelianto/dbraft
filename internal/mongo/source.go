package mongo

import (
	"context"
	"errors"
	"fmt"
	"github.com/lelianto/dbraft/internal/compression"
	"io"
	"os"
	"os/exec"

	"github.com/lelianto/dbraft/internal/config"
)

type Source struct{}

func configFile() (string, error) {
	p := config.Env("MONGO_CONFIG")
	if p == "" {
		return "", errors.New("DBRAFT_MONGO_CONFIG required")
	}
	info, e := os.Stat(p)
	if e != nil {
		return "", e
	}
	if !info.Mode().IsRegular() || info.Mode().Perm()&0077 != 0 {
		return "", errors.New("MongoDB config must be a private regular file")
	}
	return p, nil
}
func (Source) Compression() (compression.Resolved, error) { return compression.ForEngine("mongo") }

func (Source) Export(ctx context.Context, w io.Writer) (err error) {
	resolved, err := compression.ForEngine("mongo")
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
	p, e := configFile()
	if e != nil {
		return e
	}
	args := []string{"--config", p, "--archive"}
	if resolved.Native && !resolved.Outer {
		args = append(args, "--gzip")
	}
	cmd := exec.CommandContext(ctx, "mongodump", args...)
	cmd.Stdout = w
	cmd.Stderr = io.Discard
	if e = cmd.Run(); e != nil {
		return fmt.Errorf("mongodump failed: %w", e)
	}
	return ctx.Err()
}

// ValidateArchive uses mongorestore dry-run against an explicitly configured
// disposable MongoDB instance. Never pass a production target.
func ValidateArchive(ctx context.Context, path string) error {
	p := config.Env("MONGO_TEST_RESTORE_CONFIG")
	if p == "" || path == "" {
		return errors.New("disposable restore config and archive required")
	}
	gz, err := compression.IsGzipFile(path)
	if err != nil {
		return err
	}
	args := []string{"--config", p, "--archive=" + path}
	if gz {
		args = append(args, "--gzip")
	}
	args = append(args, "--dryRun")
	cmd := exec.CommandContext(ctx, "mongorestore", args...)
	cmd.Stderr = io.Discard
	if e := cmd.Run(); e != nil {
		return fmt.Errorf("archive validation failed: %w", e)
	}
	return nil
}
