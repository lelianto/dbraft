package cli

import (
	"archive/zip"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/lelianto/dbraft/internal/remote"
)

func TestRunRecoveryKitCreatesVerifiedOfflineBundleAndFailsClosed(t *testing.T) {
	dir := t.TempDir()
	keyPath := filepath.Join(dir, "manifest.key")
	keyBytes := []byte("0123456789abcdef0123456789abcdef")
	if err := os.WriteFile(keyPath, keyBytes, 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("DBRAFT_MANIFEST_KEY_FILE", keyPath)

	m := remote.Manifest{
		Version:    1,
		Path:       "s3backup:prod/backup-20261218.age",
		Bytes:      4096,
		SHA256:     strings.Repeat("a", 64),
		VerifiedAt: time.Date(2026, 12, 18, 8, 0, 0, 0, time.UTC),
	}
	if err := remote.SignManifest(&m, keyBytes); err != nil {
		t.Fatal(err)
	}
	manifestPath := filepath.Join(dir, "backup-20261218.age.json")
	raw, err := json.Marshal(m)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(manifestPath, raw, 0o600); err != nil {
		t.Fatal(err)
	}

	kitPath := filepath.Join(dir, "recovery-kit.zip")
	if err := runRecoveryKit([]string{"-manifest", manifestPath, "-output", kitPath, "-engine", "postgres", "-verify-signature"}); err != nil {
		t.Fatalf("runRecoveryKit failed: %v", err)
	}

	// Refuse to overwrite an existing recovery kit file.
	if err := runRecoveryKit([]string{"-manifest", manifestPath, "-output", kitPath}); err == nil {
		t.Fatal("expected error when output file already exists")
	}

	// Inspect ZIP contents and verify SHA256SUMS.txt matches every bundled file.
	zr, err := zip.OpenReader(kitPath)
	if err != nil {
		t.Fatalf("open recovery kit zip: %v", err)
	}
	defer zr.Close()

	files := map[string][]byte{}
	for _, f := range zr.File {
		rc, err := f.Open()
		if err != nil {
			t.Fatal(err)
		}
		b, err := io.ReadAll(rc)
		_ = rc.Close()
		if err != nil {
			t.Fatal(err)
		}
		if strings.Contains(string(b), "AGE-SECRET-KEY-") {
			t.Fatalf("kit file %s leaked private key marker", f.Name)
		}
		files[f.Name] = b
	}

	for _, required := range []string{"README-RECOVERY.md", "manifest.age.json", "recovery-metadata.json", "Restore-DBRaft.ps1", "SHA256SUMS.txt"} {
		if len(files[required]) == 0 {
			t.Fatalf("missing required recovery kit entry %s", required)
		}
	}
	checked := make(map[string]bool)
	for _, line := range strings.Split(strings.TrimSpace(string(files["SHA256SUMS.txt"])), "\n") {
		parts := strings.SplitN(line, "  ", 2)
		if len(parts) != 2 {
			t.Fatalf("invalid checksum line: %q", line)
		}
		sum := sha256.Sum256(files[parts[1]])
		if hex.EncodeToString(sum[:]) != parts[0] {
			t.Fatalf("checksum mismatch for %s", parts[1])
		}
		checked[parts[1]] = true
	}
	for name := range files {
		if name != "SHA256SUMS.txt" && !checked[name] {
			t.Fatalf("missing checksum for %s", name)
		}
	}
	if !strings.Contains(string(files["README-RECOVERY.md"]), "pg_restore") {
		t.Fatalf("expected postgres restore guidance in README-RECOVERY.md")
	}

	var meta recoveryKitMetadata
	if err := json.Unmarshal(files["recovery-metadata.json"], &meta); err != nil {
		t.Fatal(err)
	}
	if meta.PrivateKeysIncluded || meta.BackupID != "backup-20261218" || meta.Engine != "postgres" {
		t.Fatalf("unexpected recovery kit metadata: %+v", meta)
	}

	// Tampered manifest signature must fail closed.
	m.Bytes++
	tamperedRaw, _ := json.Marshal(m)
	tamperedPath := filepath.Join(dir, "tampered.age.json")
	if err := os.WriteFile(tamperedPath, tamperedRaw, 0o600); err != nil {
		t.Fatal(err)
	}
	tamperedKit := filepath.Join(dir, "tampered-kit.zip")
	if err := runRecoveryKit([]string{"-manifest", tamperedPath, "-output", tamperedKit, "-verify-signature"}); err == nil {
		t.Fatal("expected tampered manifest to fail signature verification")
	}
	if _, err := os.Stat(tamperedKit); !os.IsNotExist(err) {
		t.Fatal("failed recovery kit must not leave an output file behind")
	}
}

func TestRecoveryKitRestoresTheFileItDecrypts(t *testing.T) {
	for engine, file := range map[string]string{"postgres": "recovered.dump", "mongo": "recovered.archive",
		"mysql": "recovered.sql", "mariadb": "recovered.sql", "sqlite": "recovered.sqlite"} {
		readme := renderRecoveryKitReadme(recoveryKitMetadata{BackupID: "b", Engine: engine}, nil)
		if strings.Contains(readme, "%!") || strings.Count(readme, "output "+file) != 2 || strings.Count(readme, file) < 3 {
			t.Fatalf("%s instructions do not use one file name:\n%s", engine, readme)
		}
	}
}
