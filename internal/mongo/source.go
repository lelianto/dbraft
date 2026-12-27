package mongo

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"

	"github.com/lelianto/dbraft/internal/config"
)

type Source struct {
	Uncompressed bool
}

const ArchiveMagic = "\x6d\xe2\x99\x81"
const GzipMagic = "\x1f\x8b\x08"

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
func (s Source) Export(ctx context.Context, w io.Writer) error {
	p, e := configFile()
	if e != nil {
		return e
	}
	args := []string{"--config", p, "--archive"}
	if !s.Uncompressed {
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
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	var header [4]byte
	_, err = io.ReadFull(f, header[:])
	_ = f.Close()
	if err != nil {
		return err
	}
	args := []string{"--config", p, "--archive=" + path, "--dryRun"}
	if string(header[:3]) == GzipMagic {
		args = append(args, "--gzip")
	} else if string(header[:]) != ArchiveMagic {
		return errors.New("invalid MongoDB archive")
	}
	cmd := exec.CommandContext(ctx, "mongorestore", args...)
	cmd.Stderr = io.Discard
	if e := cmd.Run(); e != nil {
		return fmt.Errorf("archive validation failed: %w", e)
	}
	return nil
}
