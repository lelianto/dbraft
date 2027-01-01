package remote

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/lelianto/dbraft/internal/compression"
)

// The RS tests map to the restore correctness scenarios in docs/validation.md.
// Database-level scenarios run in tests/restore-drill.sh.

type recoveryFixture struct {
	t                 *testing.T
	dir, dest, store  string
	identity, pub     string
	catalog           Catalog
	manifestKey       []byte
	manifest, archive string
}

func newRecoveryFixture(t *testing.T) recoveryFixture {
	t.Helper()
	for _, bin := range []string{"age", "age-keygen", "rclone", "sh"} {
		if _, err := exec.LookPath(bin); err != nil {
			t.Skip("missing " + bin)
		}
	}
	dir := t.TempDir()
	key := []byte(strings.Repeat("k", 32))
	if err := os.WriteFile(filepath.Join(dir, "manifest-key"), key, 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("DBRAFT_MANIFEST_KEYRING_FILE", "")
	t.Setenv("DBRAFT_MANIFEST_KEY_FILE", filepath.Join(dir, "manifest-key"))
	t.Setenv("DBRAFT_COMPRESSION", "")
	t.Setenv("DBRAFT_COMPRESSION_LEVEL", "")
	identity := filepath.Join(dir, "identity")
	if err := exec.Command("age-keygen", "-o", identity).Run(); err != nil {
		t.Fatal(err)
	}
	pub, err := exec.Command("age-keygen", "-y", identity).Output()
	if err != nil {
		t.Fatal(err)
	}
	store := filepath.Join(dir, "store")
	if err := os.Mkdir(store, 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("RCLONE_CONFIG_FIXTURE_TYPE", "local")
	t.Setenv("RCLONE_CONFIG", filepath.Join(dir, "rclone.conf"))
	f := recoveryFixture{t: t, dir: dir, dest: "fixture:" + store, store: store, identity: identity,
		pub: strings.TrimSpace(string(pub)), manifestKey: key}
	f.catalog = Catalog{Destination: f.dest}
	if _, err := Run(context.Background(), fixture{}, f.pub, f.dest, "good.age"); err != nil {
		t.Fatal(err)
	}
	f.archive, f.manifest = filepath.Join(store, "good.age"), filepath.Join(store, "good.age.json")
	return f
}

func (f recoveryFixture) read(path string) []byte {
	f.t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		f.t.Fatal(err)
	}
	return data
}

func (f recoveryFixture) signed() Manifest {
	f.t.Helper()
	m, err := LoadManifest(f.manifest)
	if err != nil {
		f.t.Fatal(err)
	}
	return m
}

func (f recoveryFixture) writeManifest(m Manifest, sign bool) {
	f.t.Helper()
	if sign {
		if err := SignManifest(&m, f.manifestKey); err != nil {
			f.t.Fatal(err)
		}
	}
	data, err := json.Marshal(m)
	if err != nil {
		f.t.Fatal(err)
	}
	if err := os.WriteFile(f.manifest, data, 0600); err != nil {
		f.t.Fatal(err)
	}
}

// expectRefused checks that every restore path fails and publishes no output.
func (f recoveryFixture) expectRefused(identity string, m Manifest, want error) {
	f.t.Helper()
	ctx := context.Background()
	out := filepath.Join(f.t.TempDir(), "restored")
	_, byID := f.catalog.Restore(ctx, "good", identity, out)
	_, bounded := f.catalog.RestoreBounded(ctx, "good", identity, out, 1<<20)
	_, byManifest := RestoreArchive(ctx, m, identity, out)
	for name, err := range map[string]error{"by ID": byID, "bounded": bounded, "by manifest": byManifest} {
		if err == nil || (want != nil && !errors.Is(err, want)) {
			f.t.Errorf("%s restore: got %v, want %v", name, err, want)
		}
	}
	if _, err := os.Stat(out); !os.IsNotExist(err) {
		f.t.Fatalf("a refused restore published output: %v", err)
	}
}

func TestRS03WrongKeyIsRejected(t *testing.T) {
	f := newRecoveryFixture(t)
	other := filepath.Join(t.TempDir(), "other-identity")
	if err := exec.Command("age-keygen", "-o", other).Run(); err != nil {
		t.Fatal(err)
	}
	f.expectRefused(other, f.signed(), nil)
	out := filepath.Join(t.TempDir(), "restored")
	if _, err := f.catalog.RestoreBounded(context.Background(), "good", other, out, 1<<20); !errors.Is(err, ErrDecryption) {
		t.Fatalf("wrong key reported as %v, want ErrDecryption", err)
	}
	// A wrong manifest key is rejected before any download.
	wrong := filepath.Join(t.TempDir(), "wrong-key")
	if err := os.WriteFile(wrong, []byte(strings.Repeat("x", 32)), 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("DBRAFT_MANIFEST_KEY_FILE", wrong)
	f.expectRefused(f.identity, f.signed(), nil)
	if _, err := f.catalog.Verify(context.Background(), "good"); !errors.Is(err, ErrUnverified) {
		t.Fatalf("manifest signed with another key verified: %v", err)
	}
}

func TestRS04CorruptedArchiveIsRejected(t *testing.T) {
	f := newRecoveryFixture(t)
	original := f.read(f.archive)
	for name, corrupt := range map[string][]byte{
		"flipped byte": func() []byte { c := bytes.Clone(original); c[len(c)-1] ^= 0xff; return c }(),
		"truncated":    original[:len(original)-1],
		"extended":     append(bytes.Clone(original), 0),
		"empty":        {},
	} {
		t.Run(name, func(t *testing.T) {
			if err := os.WriteFile(f.archive, corrupt, 0600); err != nil {
				t.Fatal(err)
			}
			f.expectRefused(f.identity, f.signed(), nil)
			if _, err := f.catalog.Verify(context.Background(), "good"); !errors.Is(err, ErrUnverified) {
				t.Fatalf("corrupted archive verified: %v", err)
			}
		})
	}
	if err := os.WriteFile(f.archive, original, 0600); err != nil {
		t.Fatal(err)
	}
	f.expectRestores()
}

func TestRS05ModifiedManifestIsRejected(t *testing.T) {
	f := newRecoveryFixture(t)
	original := f.read(f.manifest)
	for name, change := range map[string]func(*Manifest){
		"size":        func(m *Manifest) { m.Bytes++ },
		"digest":      func(m *Manifest) { m.SHA256 = strings.Repeat("0", 64) },
		"path":        func(m *Manifest) { m.Path = strings.Replace(m.Path, "good.age", "other.age", 1) },
		"time":        func(m *Manifest) { m.VerifiedAt = m.VerifiedAt.Add(-time.Hour) },
		"signature":   func(m *Manifest) { m.Signature = strings.Repeat("0", 64) },
		"unsigned":    func(m *Manifest) { m.Signature = "" },
		"key id":      func(m *Manifest) { m.KeyID = "other" },
		"compression": func(m *Manifest) { m.Compression = &compression.Resolved{Algorithm: "gzip", Outer: true} },
	} {
		t.Run(name, func(t *testing.T) {
			m := f.signed()
			change(&m)
			f.writeManifest(m, false)
			f.expectRefused(f.identity, m, nil)
		})
	}
	// A manifest with unknown fields is refused when loaded from disk.
	extended := append(bytes.Clone(bytes.TrimSuffix(bytes.TrimSpace(original), []byte("}"))), []byte(`,"Extra":1}`)...)
	if err := os.WriteFile(f.manifest, extended, 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := LoadManifest(f.manifest); err == nil {
		t.Fatal("a manifest with unknown fields loaded")
	}
	if err := os.WriteFile(f.manifest, original, 0600); err != nil {
		t.Fatal(err)
	}
	f.expectRestores()
}

func TestRS06DefaultManifestFormatStillRestores(t *testing.T) {
	f := newRecoveryFixture(t)
	var raw map[string]any
	if err := json.Unmarshal(f.read(f.manifest), &raw); err != nil {
		t.Fatal(err)
	}
	// Default archives keep the version 1 shape that older releases wrote and read.
	if raw["Version"] != float64(1) || raw["KeyID"] != nil || raw["Compression"] != nil {
		t.Fatalf("default manifest changed shape: %v", raw)
	}
	f.expectRestores()
}

func TestRS11InterruptedRestoreLeavesNoOutput(t *testing.T) {
	f := newRecoveryFixture(t)
	real, _ := exec.LookPath("rclone")
	bin := filepath.Join(f.dir, "bin")
	if err := os.Mkdir(bin, 0700); err != nil {
		t.Fatal(err)
	}
	// Archive downloads stall, after the manifest is read, so the restore is cancelled in the middle.
	marker := filepath.Join(f.dir, "downloading")
	script := "#!/bin/sh\nif [ \"$1\" = cat ]; then case \"$3\" in *.age) : > '" + marker + "'; exec sleep 30;; esac; fi\nexec '" + real + "' \"$@\"\n"
	if err := os.WriteFile(filepath.Join(bin, "rclone"), []byte(script), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))
	outDir := t.TempDir()
	out := filepath.Join(outDir, "restored")
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() {
		for ctx.Err() == nil {
			if _, err := os.Stat(marker); err == nil {
				cancel()
				return
			}
			time.Sleep(20 * time.Millisecond)
		}
	}()
	started := time.Now()
	if _, err := f.catalog.Restore(ctx, "good", f.identity, out); !errors.Is(err, context.Canceled) {
		t.Fatalf("interrupted restore returned %v", err)
	}
	if time.Since(started) > 20*time.Second {
		t.Fatal("restore ignored cancellation")
	}
	if entries, _ := os.ReadDir(outDir); len(entries) != 0 {
		t.Fatalf("interrupted restore left %d files", len(entries))
	}
}

func TestRS12IncompatibleManifestVersionIsRejected(t *testing.T) {
	f := newRecoveryFixture(t)
	for _, version := range []int{0, 3, 99} {
		m := f.signed()
		m.Version = version
		f.writeManifest(m, true)
		f.expectRefused(f.identity, m, nil)
	}
}

func TestRS13RestoreRespectsSizeLimit(t *testing.T) {
	f := newRecoveryFixture(t)
	m := f.signed()
	out := filepath.Join(t.TempDir(), "restored")
	if _, err := f.catalog.RestoreBounded(context.Background(), "good", f.identity, out, m.Bytes-1); !errors.Is(err, ErrArchiveTooLarge) {
		t.Fatalf("oversized archive: %v", err)
	}
	if _, err := os.Stat(out); !os.IsNotExist(err) {
		t.Fatal("oversized restore published output")
	}
	if _, err := f.catalog.RestoreBounded(context.Background(), "good", f.identity, out, m.Bytes); err != nil {
		t.Fatalf("archive at the limit: %v", err)
	}
}

func TestRS15ConcurrentRestoresDoNotInterfere(t *testing.T) {
	f := newRecoveryFixture(t)
	dir := t.TempDir()
	var wg sync.WaitGroup
	errs := make([]error, 4)
	for i := range errs {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, errs[i] = f.catalog.Restore(context.Background(), "good", f.identity, filepath.Join(dir, "copy-"+string(rune('a'+i))))
		}()
	}
	wg.Wait()
	for i, err := range errs {
		if err != nil {
			t.Fatalf("restore %d: %v", i, err)
		}
		if got := f.read(filepath.Join(dir, "copy-"+string(rune('a'+i)))); string(got) != "synthetic secret" {
			t.Fatalf("restore %d returned %q", i, got)
		}
	}

	// Two restores to the same output: one wins, the other must not replace it.
	shared := filepath.Join(dir, "shared")
	results := make(chan error, 2)
	for range 2 {
		go func() {
			_, err := f.catalog.Restore(context.Background(), "good", f.identity, shared)
			results <- err
		}()
	}
	first, second := <-results, <-results
	if (first == nil) == (second == nil) {
		t.Fatalf("expected exactly one success: %v, %v", first, second)
	}
	if got := f.read(shared); string(got) != "synthetic secret" {
		t.Fatalf("shared output %q", got)
	}
}

func (f recoveryFixture) expectRestores() {
	f.t.Helper()
	out := filepath.Join(f.t.TempDir(), "restored")
	if _, err := f.catalog.Restore(context.Background(), "good", f.identity, out); err != nil {
		f.t.Fatalf("control restore failed: %v", err)
	}
	if got := f.read(out); string(got) != "synthetic secret" {
		f.t.Fatalf("control restore returned %q", got)
	}
}
