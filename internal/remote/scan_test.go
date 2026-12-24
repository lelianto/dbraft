package remote

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

func TestScanReportsIntegrityIssues(t *testing.T) {
	for _, bin := range []string{"age", "age-keygen", "rclone"} {
		if _, err := exec.LookPath(bin); err != nil {
			t.Skip("missing " + bin)
		}
	}
	dir := t.TempDir()
	key := filepath.Join(dir, "manifest-key")
	if err := os.WriteFile(key, []byte(strings.Repeat("k", 32)), 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("DBRAFT_MANIFEST_KEYRING_FILE", "")
	t.Setenv("DBRAFT_MANIFEST_KEY_FILE", key)
	identity := filepath.Join(dir, "identity")
	if err := exec.Command("age-keygen", "-o", identity).Run(); err != nil {
		t.Fatal(err)
	}
	pub, err := exec.Command("age-keygen", "-y", identity).Output()
	if err != nil {
		t.Fatal(err)
	}
	recipient := strings.TrimSpace(string(pub))
	t.Setenv("RCLONE_CONFIG_FIXTURE_TYPE", "local")
	t.Setenv("RCLONE_CONFIG", filepath.Join(dir, "rclone.conf"))
	dest := "fixture:" + dir
	ctx := context.Background()

	create := func(name string) {
		t.Helper()
		if _, err := Run(ctx, fixture{}, recipient, dest, name); err != nil {
			t.Fatal(err)
		}
	}
	create("healthy.age")
	create("tampered.age")
	if err := os.WriteFile(filepath.Join(dir, "tampered.age"), []byte("modified ciphertext"), 0600); err != nil {
		t.Fatal(err)
	}
	create("missing-manifest.age")
	if err := os.Remove(filepath.Join(dir, "missing-manifest.age.json")); err != nil {
		t.Fatal(err)
	}
	create("missing-archive.age")
	if err := os.Remove(filepath.Join(dir, "missing-archive.age")); err != nil {
		t.Fatal(err)
	}
	create("bad-signature.age")
	raw, err := os.ReadFile(filepath.Join(dir, "bad-signature.age.json"))
	if err != nil {
		t.Fatal(err)
	}
	var signed Manifest
	if err := json.Unmarshal(raw, &signed); err != nil {
		t.Fatal(err)
	}
	signed.Signature = strings.Repeat("0", 64)
	tamperedManifest, err := json.Marshal(signed)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "bad-signature.age.json"), tamperedManifest, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "invalid.age"), []byte("not a real archive"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "invalid.age.json"), []byte("{}"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "notes.txt"), []byte("unexpected object"), 0600); err != nil {
		t.Fatal(err)
	}

	catalog := Catalog{Destination: dest}
	report, err := catalog.Scan(ctx, ScanOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if report.OK() || !slices.Equal(report.Healthy, []string{"healthy"}) {
		t.Fatalf("unexpected health result: %+v", report)
	}
	if len(report.OrphanArchives) != 1 || report.OrphanArchives[0] != "missing-manifest" ||
		len(report.OrphanManifests) != 1 || report.OrphanManifests[0] != "missing-archive" {
		t.Fatalf("orphans not reported: %+v", report)
	}
	issues := make(map[string]string)
	for _, issue := range report.Issues {
		key := issue.BackupID
		if key == "" {
			key = issue.Object
		}
		issues[key] = issue.Kind
	}
	want := map[string]string{
		"tampered":         "checksum-mismatch",
		"missing-manifest": "missing-manifest",
		"missing-archive":  "missing-archive",
		"bad-signature":    "signature-invalid",
		"invalid":          "invalid-manifest",
		"notes.txt":        "unexpected-object",
	}
	for key, kind := range want {
		if issues[key] != kind {
			t.Fatalf("issue for %s = %q, want %q (all: %+v)", key, issues[key], kind, report.Issues)
		}
	}

	limited, err := catalog.Scan(ctx, ScanOptions{Limit: 1})
	if err != nil {
		t.Fatal(err)
	}
	if limited.Scanned != 1 || !limited.Truncated {
		t.Fatalf("limit was not enforced: %+v", limited)
	}
	cancelled, cancel := context.WithCancel(ctx)
	cancel()
	if _, err := catalog.Scan(cancelled, ScanOptions{}); err == nil {
		t.Fatal("cancelled scan did not fail")
	}

	cleanDir := t.TempDir()
	cleanDest := "fixture:" + cleanDir
	if _, err := Run(ctx, fixture{}, recipient, cleanDest, "only.age"); err != nil {
		t.Fatal(err)
	}
	clean, err := (Catalog{Destination: cleanDest}).Scan(ctx, ScanOptions{})
	if err != nil || !clean.OK() || !slices.Equal(clean.Healthy, []string{"only"}) || len(clean.Issues) != 0 {
		t.Fatalf("clean scan reported issues: %+v, %v", clean, err)
	}
}

func TestInterruptedScanIsNotReportedAsCorruption(t *testing.T) {
	bin, dir := t.TempDir(), t.TempDir()
	script := "#!/bin/sh\ncase \"$1\" in lsf) printf 'only.age\\nonly.age.json\\n';; *) exec sleep 30;; esac\n"
	if err := os.WriteFile(filepath.Join(bin, "rclone"), []byte(script), 0700); err != nil {
		t.Fatal(err)
	}
	key := filepath.Join(dir, "key")
	if err := os.WriteFile(key, []byte(strings.Repeat("k", 32)), 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin+":"+os.Getenv("PATH"))
	t.Setenv("DBRAFT_MANIFEST_KEYRING_FILE", "")
	t.Setenv("DBRAFT_MANIFEST_KEY_FILE", key)
	ctx, cancel := context.WithTimeout(context.Background(), 500*time.Millisecond)
	defer cancel()
	if report, err := (Catalog{Destination: "fixture:x"}).Scan(ctx, ScanOptions{}); err == nil {
		t.Fatalf("interrupted scan returned a report: %+v", report)
	}
}
