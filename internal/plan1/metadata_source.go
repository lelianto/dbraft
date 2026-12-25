package plan1

import (
	"archive/zip"
	"context"
	"encoding/json"
	"errors"
	"io"

	"github.com/lelianto/dbraft/internal/backup"
	"github.com/lelianto/dbraft/internal/compression"
)

// MetadataSource streams a ZIP containing a native dump and provider inventory.
// The remote pipeline encrypts the stream before it reaches local disk or storage.
type MetadataSource struct {
	Source   backup.Source
	DumpName string
	Collect  func(context.Context) (ProviderBundle, error)
}

// Compression reports the format of the database dump inside the ZIP.
func (s MetadataSource) Compression() (compression.Resolved, error) {
	if r, ok := s.Source.(backup.CompressionReporter); ok {
		return r.Compression()
	}
	return compression.Resolved{Algorithm: "none"}, nil
}

func (s MetadataSource) Export(ctx context.Context, w io.Writer) error {
	bundle, err := s.Collect(ctx)
	if err != nil {
		return err
	}
	archive := zip.NewWriter(w)
	metadataHeader := &zip.FileHeader{Name: "provider-metadata.json", Method: zip.Store}
	metadataHeader.SetMode(0600)
	metadata, err := archive.CreateHeader(metadataHeader)
	if err != nil {
		return err
	}
	if err := json.NewEncoder(metadata).Encode(bundle); err != nil {
		return err
	}
	dumpHeader := &zip.FileHeader{Name: s.DumpName, Method: zip.Store}
	dumpHeader.SetMode(0600)
	dump, err := archive.CreateHeader(dumpHeader)
	if err != nil {
		return err
	}
	counter := &dumpCounter{writer: dump}
	if err := s.Source.Export(ctx, counter); err != nil {
		return err
	}
	if !counter.wrote {
		return errors.New("database export was empty")
	}
	return archive.Close()
}

type dumpCounter struct {
	writer io.Writer
	wrote  bool
}

func (w *dumpCounter) Write(p []byte) (int, error) {
	n, err := w.writer.Write(p)
	w.wrote = w.wrote || n > 0
	return n, err
}
