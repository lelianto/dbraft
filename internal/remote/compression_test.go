package remote

import (
	"bytes"
	"context"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/lelianto/dbraft/internal/backup"
)

type compressionFixture string

func (s compressionFixture) Export(_ context.Context, out io.Writer) error {
	_, err := io.WriteString(out, string(s))
	return err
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
	plain := compressionFixture(strings.Repeat("synthetic table row\n", 8192))
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	var uncompressedBytes int64
	for _, tc := range []struct {
		id      string
		profile backup.Compression
	}{
		{"none", backup.Compression{Method: "none"}},
		{"level-one", backup.Compression{Method: "gzip", Level: 1}},
		{"level-six", backup.Compression{Method: "gzip", Level: 6}},
		{"level-nine", backup.Compression{Method: "gzip", Level: 9}},
	} {
		t.Run(tc.id, func(t *testing.T) {
			var source backup.Source = plain
			if tc.profile.Method == "gzip" {
				source = backup.GzipSource{Source: source, Level: tc.profile.Level}
			}
			result, err := RunWithOptions(ctx, source, recipient, catalog.Destination, tc.id+".age", RunOptions{Compression: &tc.profile})
			if err != nil {
				t.Fatal(err)
			}
			if tc.profile.Method == "none" {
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
			if err != nil || m.Compression == nil || *m.Compression != tc.profile || m.SHA256 != result.SHA256 {
				t.Fatalf("incorrect verified manifest: %+v %v", m, err)
			}
			m.Compression = nil
			if err := Verify(ctx, m); err == nil {
				t.Fatal("unsigned compression change accepted")
			}
			out := filepath.Join(dir, "out-"+tc.id)
			if _, err := catalog.Restore(ctx, tc.id, identity, out); err != nil {
				t.Fatal(err)
			}
			got, err := os.ReadFile(out)
			if err != nil || string(got) != string(plain) {
				t.Fatalf("restore mismatch: %d bytes, %v", len(got), err)
			}
		})
	}
	t.Run("failed GZIP publishes no recovered output", func(t *testing.T) {
		profile := backup.Compression{Method: "gzip", Level: 6}
		if _, err := RunWithOptions(ctx, compressionFixture("invalid gzip"), recipient, catalog.Destination, "invalid.age", RunOptions{Compression: &profile}); err != nil {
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
