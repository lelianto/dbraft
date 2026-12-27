package cli

import (
	"bytes"
	"compress/gzip"
	"context"
	"io"
	"slices"
	"strings"
	"testing"

	"github.com/lelianto/dbraft/internal/backup"
	"github.com/lelianto/dbraft/internal/mongo"
	"github.com/lelianto/dbraft/internal/postgres"
)

type exportText string

func (s exportText) Export(_ context.Context, out io.Writer) error {
	_, err := io.WriteString(out, string(s))
	return err
}

func TestBackupCompressionOptions(t *testing.T) {
	for _, tc := range []struct {
		mode, level string
		want        backup.Compression
	}{
		{"", "", backup.Compression{}},
		{"default", "", backup.Compression{}},
		{"none", "", backup.Compression{Method: "none"}},
		{"gzip", "", backup.Compression{Method: "gzip", Level: 6}},
		{"gzip", "1", backup.Compression{Method: "gzip", Level: 1}},
		{"gzip", "9", backup.Compression{Method: "gzip", Level: 9}},
	} {
		if got, err := parseCompression(tc.mode, tc.level); err != nil || got != tc.want {
			t.Errorf("%q %q: got %+v, %v; want %+v", tc.mode, tc.level, got, err, tc.want)
		}
	}
	for _, pair := range [][2]string{{"brotli", ""}, {"", "2"}, {"default", "2"}, {"none", "2"}, {"gzip", "0"}, {"gzip", "10"}, {"gzip", "-1"}, {"gzip", " 1"}} {
		if _, err := parseCompression(pair[0], pair[1]); err == nil {
			t.Errorf("accepted invalid compression %q %q", pair[0], pair[1])
		}
	}
}

func TestBackupCompressionPreservesNativeLayouts(t *testing.T) {
	pg := postgres.Source{Supabase: true, DumpOptions: postgres.DumpOptions{Schemas: []string{"public"}}}
	got, metadata := compressSource(pg, backup.Compression{})
	if got.(postgres.Source).DumpOptions.CompressionLevel != nil || metadata != nil {
		t.Fatalf("default changed: %+v, %+v", got, metadata)
	}
	for _, mode := range []backup.Compression{{Method: "none"}, {Method: "gzip", Level: 9}} {
		src, metadata := compressSource(pg, mode)
		args, err := postgres.BuildDumpArgs(src.(postgres.Source).DumpOptions)
		want := "0"
		method := "none"
		if mode.Method == "gzip" {
			want = "9"
			method = "postgres-custom"
		}
		if err != nil || !slices.Contains(args, "--compress="+want) || !slices.Contains(args, "--format=custom") ||
			metadata.Method != method || !src.(postgres.Source).Supabase || !slices.Contains(args, `--schema="public"`) {
			t.Fatalf("unexpected pg_dump settings for %+v: %v, %+v, %v", mode, args, metadata, err)
		}
	}
	defaultMongo, metadata := compressSource(mongo.Source{}, backup.Compression{})
	if defaultMongo.(mongo.Source).Uncompressed || metadata != nil {
		t.Fatal("default MongoDB compression changed")
	}
	rawMongo, metadata := compressSource(mongo.Source{}, backup.Compression{Method: "none"})
	if !rawMongo.(mongo.Source).Uncompressed || metadata.Method != "none" {
		t.Fatal("explicit none did not disable MongoDB compression")
	}
}

func TestBackupCompressionGzipRoundTripAndEmptySource(t *testing.T) {
	ctx := context.Background()
	payload := strings.Repeat("row content\n", 200)
	source, compression := compressSource(exportText(payload), backup.Compression{Method: "gzip", Level: 1})
	if compression.Method != "gzip" || compression.Level != 1 {
		t.Fatalf("unexpected GZIP metadata: %+v", compression)
	}
	var output bytes.Buffer
	if err := source.Export(ctx, &output); err != nil {
		t.Fatal(err)
	}
	z, err := gzip.NewReader(&output)
	if err != nil {
		t.Fatal(err)
	}
	defer z.Close()
	if got, err := io.ReadAll(z); err != nil || string(got) != payload {
		t.Fatalf("invalid round trip: %d bytes, %v", len(got), err)
	}
	source, _ = compressSource(exportText(""), backup.Compression{Method: "gzip", Level: 9})
	if err := source.Export(ctx, io.Discard); err == nil {
		t.Fatal("empty export was accepted")
	}
	cancelled, cancel := context.WithCancel(ctx)
	cancel()
	source, _ = compressSource(exportText(payload), backup.Compression{Method: "gzip", Level: 1})
	if err := source.Export(cancelled, io.Discard); err != context.Canceled {
		t.Fatalf("cancelled export error = %v", err)
	}
}
