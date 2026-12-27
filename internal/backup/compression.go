package backup

import (
	"compress/gzip"
	"context"
	"errors"
	"io"
)

// Compression describes the applied option in a signed backup manifest. The
// PostgreSQL and MongoDB formats retain compression in their native archives.
type Compression struct {
	Method string `json:"method"`
	Level  int    `json:"level,omitempty"`
}

func (c Compression) Valid() bool {
	switch c.Method {
	case "none":
		return c.Level == 0
	case "gzip", "postgres-custom", "mongo-gzip":
		return c.Level >= 1 && c.Level <= 9
	default:
		return false
	}
}

// GzipSource streams an export through GZIP without writing a plaintext copy.
type GzipSource struct {
	Source Source
	Level  int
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
