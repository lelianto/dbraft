package remote

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/lelianto/dbraft/internal/storage"
)

type fixture struct{ fail bool }
type emptyFixture struct{}

func (emptyFixture) Export(context.Context, io.Writer) error { return nil }

func (s fixture) Export(_ context.Context, w io.Writer) error {
	_, e := io.WriteString(w, "synthetic secret")
	if s.fail {
		return errors.New("export failed")
	}
	return e
}
func TestPipeline(t *testing.T) {
	for _, bin := range []string{"age", "age-keygen", "rclone"} {
		if _, e := exec.LookPath(bin); e != nil {
			t.Skip("missing " + bin)
		}
	}
	dir := t.TempDir()
	key := filepath.Join(dir, "manifest-key")
	if e := os.WriteFile(key, []byte(strings.Repeat("k", 32)), 0600); e != nil {
		t.Fatal(e)
	}
	t.Setenv("DBRAFT_MANIFEST_KEYRING_FILE", "")
	t.Setenv("DBRAFT_MANIFEST_KEY_FILE", key)
	identity := filepath.Join(dir, "identity")
	if e := exec.Command("age-keygen", "-o", identity).Run(); e != nil {
		t.Fatal(e)
	}
	pub, e := exec.Command("age-keygen", "-y", identity).Output()
	if e != nil {
		t.Fatal(e)
	}
	t.Setenv("RCLONE_CONFIG_FIXTURE_TYPE", "local")
	t.Setenv("RCLONE_CONFIG", filepath.Join(dir, "rclone.conf"))
	dest := "fixture:" + dir
	ctx := context.Background()
	if err := CheckConfig(ctx, strings.TrimSpace(string(pub)), dest); err != nil {
		t.Fatal(err)
	}
	if err := CheckConfig(ctx, strings.TrimSpace(string(pub)), "FIXTURE:"+dir); err != nil {
		t.Fatalf("uppercase name for environment-defined remote was rejected: %v", err)
	}
	if err := CheckConfig(ctx, "age1invalid", dest); err == nil || !strings.Contains(err.Error(), "age could not encrypt") {
		t.Fatalf("invalid age recipient was not rejected by age: %v", err)
	}
	t.Run("short manifest key", func(t *testing.T) {
		shortKey := filepath.Join(t.TempDir(), "manifest-key")
		if err := os.WriteFile(shortKey, []byte("short"), 0600); err != nil {
			t.Fatal(err)
		}
		t.Setenv("DBRAFT_MANIFEST_KEY_FILE", shortKey)
		if err := CheckConfig(ctx, strings.TrimSpace(string(pub)), dest); err == nil || !strings.Contains(err.Error(), "manifest key too short") {
			t.Fatalf("short manifest key was not rejected: %v", err)
		}
	})
	r, e := Run(ctx, fixture{}, strings.TrimSpace(string(pub)), dest, "good.age")
	if e != nil {
		t.Fatal(e)
	}
	raw, e := os.ReadFile(filepath.Join(dir, "good.age"))
	if e != nil {
		t.Fatal(e)
	}
	if strings.Contains(string(raw), "synthetic secret") {
		t.Fatal("plaintext leaked")
	}
	m, e := LoadManifest(filepath.Join(dir, "good.age.json"))
	if e != nil {
		t.Fatal(e)
	}
	if m.SHA256 != r.SHA256 {
		t.Fatal("manifest mismatch")
	}
	catalog := Catalog{Destination: dest}
	if ids, err := catalog.List(ctx); err != nil || !slices.Equal(ids, []string{"good"}) {
		t.Fatalf("unexpected catalog: %v, %v", ids, err)
	}
	if verified, err := catalog.Verify(ctx, "good"); err != nil || verified.Signature != m.Signature {
		t.Fatalf("catalog verification failed: %v", err)
	}
	if digest, err := catalog.Reconcile(ctx, "good"); err != nil || digest != m.SHA256 {
		t.Fatalf("completed artifact not recovered: %v %v", digest, err)
	}
	if digest, err := catalog.Reconcile(ctx, "missing"); err != nil || digest != "" {
		t.Fatalf("absent artifact not retryable: %v %v", digest, err)
	}
	if e = os.WriteFile(filepath.Join(dir, "orphan.age"), []byte("incomplete"), 0600); e != nil {
		t.Fatal(e)
	}
	if _, err := catalog.Reconcile(ctx, "orphan"); err == nil {
		t.Fatal("partial upload reported safe to retry")
	}
	manifest, err := os.ReadFile(filepath.Join(dir, "good.age.json"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := Run(ctx, fixture{}, strings.TrimSpace(string(pub)), dest, "good.age"); !errors.Is(err, storage.ErrAlreadyExists) {
		t.Fatalf("duplicate backup name did not fail closed: %v", err)
	}
	for name, expected := range map[string][]byte{"good.age": raw, "good.age.json": manifest} {
		actual, err := os.ReadFile(filepath.Join(dir, name))
		if err != nil || !bytes.Equal(actual, expected) {
			t.Fatalf("duplicate backup modified %s: %v", name, err)
		}
	}
	if e = os.WriteFile(filepath.Join(dir, "copied.age.json"), manifest, 0600); e != nil {
		t.Fatal(e)
	}
	if _, err := catalog.Verify(ctx, "copied"); !errors.Is(err, ErrUnverified) {
		t.Fatalf("manifest accepted for a different path: %v", err)
	}
	if err := catalog.Delete(ctx, "orphan"); !errors.Is(err, ErrUnverified) {
		t.Fatalf("unverified archive was eligible for deletion: %v", err)
	}
	if _, err := os.Stat(filepath.Join(dir, "orphan.age")); err != nil {
		t.Fatalf("unverified archive was removed: %v", err)
	}
	if _, err := Run(ctx, fixture{}, strings.TrimSpace(string(pub)), dest, "retired.age"); err != nil {
		t.Fatal(err)
	}
	if err := catalog.Delete(ctx, "retired"); err != nil {
		t.Fatal(err)
	}
	for _, file := range []string{"retired.age", "retired.age.json"} {
		if _, err := os.Stat(filepath.Join(dir, file)); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("expected deleted artifact %s to be absent: %v", file, err)
		}
	}

	out := filepath.Join(dir, "restored")
	if _, e = RestoreArchive(ctx, m, identity, out); e != nil {
		t.Fatal(e)
	}
	plain, e := os.ReadFile(out)
	if e != nil || string(plain) != "synthetic secret" {
		t.Fatal("round trip failed")
	}
	byID := filepath.Join(dir, "restored-by-id")
	if _, err := catalog.Restore(ctx, "good", identity, byID); err != nil {
		t.Fatal(err)
	}
	fromRemote, err := os.ReadFile(byID)
	if err != nil || string(fromRemote) != string(plain) {
		t.Fatalf("restore by ID returned different data: %v", err)
	}
	if _, err := catalog.Restore(ctx, "good", identity, byID); !errors.Is(err, os.ErrExist) {
		t.Fatalf("restore by ID allowed overwrite: %v", err)
	}
	failedRestore := filepath.Join(dir, "failed-restore")
	for _, id := range []string{"../good", "copied", "missing"} {
		if _, err := catalog.Restore(ctx, id, identity, failedRestore); !errors.Is(err, ErrUnverified) {
			t.Fatalf("restore accepted an invalid or unmatched ID %q: %v", id, err)
		}
	}
	if _, e = Run(ctx, fixture{true}, strings.TrimSpace(string(pub)), dest, "bad.age"); e == nil {
		t.Fatal("expected failure")
	}
	if _, e = os.Stat(filepath.Join(dir, "bad.age")); !os.IsNotExist(e) {
		t.Fatal("failed export uploaded")
	}
	if _, err := Run(ctx, emptyFixture{}, strings.TrimSpace(string(pub)), dest, "empty.age"); err == nil {
		t.Fatal("expected empty export to fail")
	}
	for _, name := range []string{"empty.age", "empty.age.json"} {
		if _, err := os.Stat(filepath.Join(dir, name)); !os.IsNotExist(err) {
			t.Fatalf("empty export published %s: %v", name, err)
		}
	}
	blocked := errors.New("upload boundary not persisted")
	if _, err := RunWithUploadCheck(ctx, fixture{}, strings.TrimSpace(string(pub)), dest, "blocked.age",
		func() error { return blocked }); !errors.Is(err, blocked) {
		t.Fatalf("upload boundary error lost: %v", err)
	}
	if _, err := os.Stat(filepath.Join(dir, "blocked.age")); !os.IsNotExist(err) {
		t.Fatalf("backup uploaded after failed upload boundary: %v", err)
	}
	if e = os.WriteFile(filepath.Join(dir, "good.age"), []byte("corrupt"), 0600); e != nil {
		t.Fatal(e)
	}
	if e = Verify(ctx, m); e == nil {
		t.Fatal("corruption accepted")
	}
	if _, err := catalog.Verify(ctx, "good"); !errors.Is(err, ErrUnverified) {
		t.Fatalf("catalog accepted corrupt backup: %v", err)
	}
	if _, err := catalog.Restore(ctx, "good", identity, failedRestore); err == nil {
		t.Fatal("restore accepted corrupted ciphertext")
	}
	if e = os.WriteFile(filepath.Join(dir, "good.age"), raw, 0600); e != nil {
		t.Fatal(e)
	}
	// A valid age archive still needs to match the digest in the authenticated manifest.
	m.SHA256 = strings.Repeat("0", 64)
	if err := SignManifest(&m, []byte(strings.Repeat("k", 32))); err != nil {
		t.Fatal(err)
	}
	manifest, err = json.Marshal(m)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "good.age.json"), manifest, 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := catalog.Restore(ctx, "good", identity, failedRestore); err == nil || !strings.Contains(err.Error(), "download integrity mismatch") {
		t.Fatalf("restore accepted a ciphertext digest mismatch: %v", err)
	}
	if _, err := os.Stat(failedRestore); !os.IsNotExist(err) {
		t.Fatalf("failed restore published a dump: %v", err)
	}
}

func TestPipelineKeyringRotation(t *testing.T) {
	for _, bin := range []string{"age", "age-keygen", "rclone"} {
		if _, e := exec.LookPath(bin); e != nil {
			t.Skip("missing " + bin)
		}
	}
	dir := t.TempDir()
	key1 := filepath.Join(dir, "k1.key")
	key2 := filepath.Join(dir, "k2.key")
	if err := os.WriteFile(key1, []byte(strings.Repeat("1", 32)), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(key2, []byte(strings.Repeat("2", 32)), 0600); err != nil {
		t.Fatal(err)
	}
	ring := filepath.Join(dir, "keyring.json")
	writeRing := func(active string) {
		data, err := json.Marshal(map[string]any{
			"active": active,
			"keys":   map[string]string{"k1": "k1.key", "k2": "k2.key"},
		})
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(ring, data, 0600); err != nil {
			t.Fatal(err)
		}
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
	t.Setenv("RCLONE_CONFIG_FIXTURE_TYPE", "local")
	t.Setenv("RCLONE_CONFIG", filepath.Join(dir, "rclone.conf"))
	t.Setenv("DBRAFT_MANIFEST_KEY_FILE", "")
	t.Setenv("DBRAFT_MANIFEST_KEYRING_FILE", ring)
	dest := "fixture:" + dir
	ctx := context.Background()

	writeRing("k1")
	if _, err := Run(ctx, fixture{}, recipient, dest, "before-rotation.age"); err != nil {
		t.Fatal(err)
	}
	m1, err := LoadManifest(filepath.Join(dir, "before-rotation.age.json"))
	if err != nil {
		t.Fatal(err)
	}
	if m1.Version != 2 || m1.KeyID != "k1" {
		t.Fatalf("unexpected pre-rotation manifest: %+v", m1)
	}

	writeRing("k2")
	if _, err := Run(ctx, fixture{}, recipient, dest, "after-rotation.age"); err != nil {
		t.Fatal(err)
	}
	m2, err := LoadManifest(filepath.Join(dir, "after-rotation.age.json"))
	if err != nil {
		t.Fatal(err)
	}
	if m2.Version != 2 || m2.KeyID != "k2" {
		t.Fatalf("unexpected post-rotation manifest: %+v", m2)
	}

	catalog := Catalog{Destination: dest}
	for _, id := range []string{"before-rotation", "after-rotation"} {
		if _, err := catalog.Verify(ctx, id); err != nil {
			t.Fatalf("verify %s after rotation failed: %v", id, err)
		}
		out := filepath.Join(dir, "restored-"+id)
		if _, err := catalog.Restore(ctx, id, identity, out); err != nil {
			t.Fatalf("restore %s after rotation failed: %v", id, err)
		}
		plain, err := os.ReadFile(out)
		if err != nil || string(plain) != "synthetic secret" {
			t.Fatalf("restored %s mismatch: %q %v", id, plain, err)
		}
	}
}
