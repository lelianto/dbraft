package remote

import (
	"bytes"
	"context"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/lelianto/dbraft/internal/compression"
)

type compressionFixture struct {
	text string
	raw  bool
}

func (s compressionFixture) Compression() (compression.Resolved, error) {
	return compression.ForEngine("files")
}

func (s compressionFixture) Export(_ context.Context, out io.Writer) error {
	if s.raw {
		_, err := io.WriteString(out, s.text)
		return err
	}
	profile, err := s.Compression()
	if err != nil {
		return err
	}
	wrapped, err := compression.Wrap(out, profile)
	if err != nil {
		return err
	}
	if _, err := io.WriteString(wrapped, s.text); err != nil {
		return err
	}
	return wrapped.Close()
}

func TestCompressionEncryptedReadBackAndRestore(t *testing.T) {
	for _, bin := range []string{"age", "age-keygen", "rclone"} {
		if _, err := exec.LookPath(bin); err != nil {
			t.Skip("missing " + bin)
		}
	}
	dir := t.TempDir()
	manifestKey := filepath.Join(dir, "manifest-key")
	if err := os.WriteFile(manifestKey, bytes.Repeat([]byte{'s'}, 32), 0600); err != nil {
		t.Fatal(err)
	}
	identity := filepath.Join(dir, "identity")
	if err := exec.Command("age-keygen", "-o", identity).Run(); err != nil {
		t.Fatal(err)
	}
	pub, err := exec.Command("age-keygen", "-y", identity).Output()
	if err != nil {
		t.Fatal(err)
	}
	recipient := strings.TrimSpace(string(pub))
	t.Setenv("DBRAFT_MANIFEST_KEY_FILE", manifestKey)
	t.Setenv("DBRAFT_MANIFEST_KEYRING_FILE", "")
	t.Setenv("RCLONE_CONFIG_FIXTURE_TYPE", "local")
	t.Setenv("RCLONE_CONFIG", filepath.Join(dir, "rclone.conf"))
	catalog := Catalog{Destination: "fixture:" + dir}
	plain := compressionFixture{text: strings.Repeat("synthetic table row\n", 8192)}
	var uncompressedBytes int64
	for _, tc := range []struct{ id, mode, level string }{
		{"default", "default", ""},
		{"none", "none", ""},
		{"level-one", "gzip", "1"},
		{"level-six", "gzip", "6"},
		{"level-nine", "gzip", "9"},
	} {
		t.Run(tc.id, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
			defer cancel()
			t.Setenv("DBRAFT_COMPRESSION", tc.mode)
			t.Setenv("DBRAFT_COMPRESSION_LEVEL", tc.level)
			result, err := Run(ctx, plain, recipient, catalog.Destination, tc.id+".age")
			if err != nil {
				t.Fatal(err)
			}
			if tc.mode != "gzip" {
				uncompressedBytes = result.Bytes
			} else if result.Bytes >= uncompressedBytes {
				t.Fatalf("repetitive data did not compress: %d >= %d", result.Bytes, uncompressedBytes)
			}
			ciphertext, err := os.ReadFile(filepath.Join(dir, tc.id+".age"))
			if err != nil || !bytes.HasPrefix(ciphertext, []byte("age-encryption.org/v1")) ||
				bytes.Contains(ciphertext, []byte("synthetic table row")) {
				t.Fatalf("object was not encrypted: %v", err)
			}
			m, err := catalog.Verify(ctx, tc.id)
			if err != nil || m.SHA256 != result.SHA256 {
				t.Fatalf("incorrect verified manifest: %+v, %v", m, err)
			}
			if tc.mode == "default" {
				if m.Compression != nil {
					t.Fatal("default backups wrote compression metadata that older recovery hosts reject")
				}
			} else {
				expected, err := plain.Compression()
				if err != nil || m.Compression == nil || m.Compression.Algorithm != expected.Algorithm ||
					m.Compression.Native != expected.Native || m.Compression.Outer != expected.Outer ||
					(expected.Level != nil && (m.Compression.Level == nil || *m.Compression.Level != *expected.Level)) {
					t.Fatalf("incorrect compression metadata: %+v, %v", m.Compression, err)
				}
				m.Compression = nil
				if err := Verify(ctx, m); err == nil {
					t.Fatal("unsigned compression change accepted")
				}
			}
			out := filepath.Join(dir, "out-"+tc.id)
			if _, err := catalog.Restore(ctx, tc.id, identity, out); err != nil {
				t.Fatal(err)
			}
			got, err := os.ReadFile(out)
			if err != nil || string(got) != plain.text {
				t.Fatalf("restore mismatch: %d bytes, %v", len(got), err)
			}
		})
	}
	t.Run("decoded size limit", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
		defer cancel()
		out := filepath.Join(dir, "bounded-out")
		limit := int64(len(plain.text) / 2)
		if _, err := catalog.RestoreBounded(ctx, "level-six", identity, out, limit); !errors.Is(err, ErrArchiveTooLarge) {
			t.Fatalf("oversized decoded archive: %v", err)
		}
		if _, err := os.Stat(out); !os.IsNotExist(err) {
			t.Fatalf("oversized archive published output: %v", err)
		}
	})
	t.Run("failed GZIP publishes no recovered output", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
		defer cancel()
		t.Setenv("DBRAFT_COMPRESSION", "gzip")
		t.Setenv("DBRAFT_COMPRESSION_LEVEL", "6")
		if _, err := Run(ctx, compressionFixture{text: "invalid gzip", raw: true}, recipient, catalog.Destination, "invalid.age"); err != nil {
			t.Fatal(err)
		}
		out := filepath.Join(dir, "invalid-out")
		if _, err := catalog.Restore(ctx, "invalid", identity, out); err == nil {
			t.Fatal("invalid GZIP was recovered")
		}
		if _, err := os.Stat(out); !os.IsNotExist(err) {
			t.Fatalf("invalid GZIP published output: %v", err)
		}
	})
}
