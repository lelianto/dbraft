package backup

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"github.com/lelianto/dbraft/internal/compression"
	"io"
	"os"
	"path/filepath"
)

type Source interface {
	Export(context.Context, io.Writer) error
}

type CompressionReporter interface {
	Compression() (compression.Resolved, error)
}

type Result struct {
	Path        string
	Bytes       int64
	SHA256      string
	Compression *compression.Resolved `json:",omitempty"`
}

// Run exports to a private temporary file and publishes without overwriting.
func Run(ctx context.Context, src Source, dest string) (Result, error) {
	if err := ctx.Err(); err != nil {
		return Result{}, err
	}
	var comp *compression.Resolved
	if r, ok := src.(CompressionReporter); ok {
		resolved, err := r.Compression()
		if err != nil {
			return Result{}, err
		}
		comp = &resolved
	}
	if dest == "" {
		return Result{}, errors.New("destination required")
	}
	f, err := os.CreateTemp(filepath.Dir(dest), ".backup-*")
	if err != nil {
		return Result{}, err
	}
	defer os.Remove(f.Name())
	defer f.Close()
	h := sha256.New()
	if err := src.Export(ctx, io.MultiWriter(f, h)); err != nil {
		return Result{}, err
	}
	if err := ctx.Err(); err != nil {
		return Result{}, err
	}
	info, err := f.Stat()
	if err != nil {
		return Result{}, err
	}
	if info.Size() == 0 {
		return Result{}, errors.New("empty backup")
	}
	if err := f.Sync(); err != nil {
		return Result{}, err
	}
	if err := f.Close(); err != nil {
		return Result{}, err
	}
	if err := os.Link(f.Name(), dest); err != nil {
		return Result{}, err
	}
	return Result{Path: dest, Bytes: info.Size(), SHA256: hex.EncodeToString(h.Sum(nil)), Compression: comp}, nil
}
