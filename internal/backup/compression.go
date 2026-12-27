package backup

import (
	"compress/gzip"
	"context"
	"errors"
	"io"

	"github.com/lelianto/dbraft/internal/compression"
)

// GzipSource streams an export through GZIP without writing a plaintext copy.
type GzipSource struct {
	Source Source
	Level  int
}

func (s GzipSource) Compression() (compression.Resolved, error) {
	return compression.Resolved{Algorithm: "gzip", Level: &s.Level, Outer: true}, nil
}

func (s GzipSource) Export(ctx context.Context, out io.Writer) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	z, err := gzip.NewWriterLevel(out, s.Level)
	if err != nil {
		return err
	}
	written := &gzipInput{writer: z}
	if err := s.Source.Export(ctx, written); err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if !written.nonEmpty {
		return errors.New("export was empty")
	}
	return z.Close()
}

type gzipInput struct {
	writer   io.Writer
	nonEmpty bool
}

func (w *gzipInput) Write(p []byte) (int, error) {
	n, err := w.writer.Write(p)
	w.nonEmpty = w.nonEmpty || n != 0
	return n, err
}
