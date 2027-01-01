package remote

import (
	"context"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/lelianto/dbraft/internal/storage"
)

type sourceFunc func()

func (f sourceFunc) Export(_ context.Context, w io.Writer) error {
	f()
	_, err := io.WriteString(w, "synthetic")
	return err
}

func TestValidateDestinations(t *testing.T) {
	for _, tc := range []struct {
		primary  string
		replicas []string
		ok       bool
	}{
		{"primary:backups", nil, true},
		{"primary:backups", []string{"mirror:copy", "vault:"}, true},
		{"primary:backups", []string{"primary:other"}, false}, // Same remote means the same credentials.
		{"primary:backups", []string{"PRIMARY:other"}, false},
		{"primary:backups", []string{"mirror:a", "mirror:b"}, false},
		{"primary:backups", []string{""}, false},
		{"primary:backups", []string{"../etc"}, false},
		{"primary:backups", []string{"mirror:a;rm"}, false},
		{"primary:backups", []string{"a:", "b:", "c:", "d:", "e:"}, false},
		{"", []string{"mirror:a"}, false},
	} {
		err := ValidateDestinations(tc.primary, tc.replicas)
		if (err == nil) != tc.ok {
			t.Errorf("%q %q: got %v", tc.primary, tc.replicas, err)
		}
	}
}

type replicaFixture struct {
	t         *testing.T
	recipient string
	root      string
}

func newReplicaFixture(t *testing.T) replicaFixture {
	t.Helper()
	for _, bin := range []string{"age", "age-keygen", "rclone", "sh"} {
		if _, err := exec.LookPath(bin); err != nil {
			t.Skip("missing " + bin)
		}
	}
	real, _ := exec.LookPath("rclone")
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
	t.Setenv("RCLONE_CONFIG", filepath.Join(dir, "rclone.conf"))
	for _, name := range []string{"primary", "mirror", "vault"} {
		t.Setenv("RCLONE_CONFIG_"+strings.ToUpper(name)+"_TYPE", "local")
		if err := os.Mkdir(filepath.Join(dir, name), 0700); err != nil {
			t.Fatal(err)
		}
	}
	// The wrapper fails uploads into $FAIL_DIR until $FAIL_TIMES failures are recorded in $FAIL_COUNT.
	bin := filepath.Join(dir, "bin")
	if err := os.Mkdir(bin, 0700); err != nil {
		t.Fatal(err)
	}
	script := `#!/bin/sh
if [ "$1" = cat ] && [ -n "$FAIL_MANIFEST" ] && [ "$3" = "$FAIL_MANIFEST" ] && [ ! -e "$FAIL_COUNT" ]; then
  echo 1 > "$FAIL_COUNT"
  exit "$FAIL_MANIFEST_EXIT"
fi
if [ "$1" = copyto ] && [ -n "$FAIL_DIR" ]; then
  for arg in "$@"; do
    case "$arg" in *"$FAIL_DIR"*)
      count=$(cat "$FAIL_COUNT" 2>/dev/null || echo 0)
      if [ "$count" -lt "$FAIL_TIMES" ]; then echo $((count + 1)) > "$FAIL_COUNT"; echo 'simulated outage' >&2; exit 1; fi;;
    esac
  done
fi
exec '` + real + `' "$@"
`
	if err := os.WriteFile(filepath.Join(bin, "rclone"), []byte(script), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))
	t.Setenv("FAIL_DIR", "")
	t.Setenv("FAIL_MANIFEST", "")
	t.Setenv("FAIL_MANIFEST_EXIT", "1")
	t.Setenv("FAIL_COUNT", filepath.Join(dir, "fail-count"))
	t.Setenv("FAIL_TIMES", "0")
	old := replicaBackoff
	replicaBackoff = 0
	t.Cleanup(func() { replicaBackoff = old })
	return replicaFixture{t, strings.TrimSpace(string(pub)), dir}
}

func (f replicaFixture) dest(name string) string { return name + ":" + filepath.Join(f.root, name) }

func (f replicaFixture) failUploads(name, times string) {
	f.t.Setenv("FAIL_DIR", filepath.Join(f.root, name)+"/")
	f.t.Setenv("FAIL_TIMES", times)
}

func (f replicaFixture) exists(name, object string) bool {
	_, err := os.Stat(filepath.Join(f.root, name, object))
	return err == nil
}

func statuses(results []DestinationResult) string {
	var parts []string
	for _, r := range results {
		parts = append(parts, r.Role+"="+r.Status)
	}
	return strings.Join(parts, ",")
}

func TestRunWithReplicasVerifiesEveryDestination(t *testing.T) {
	f := newReplicaFixture(t)
	ctx := context.Background()
	result, results, err := RunWithReplicas(ctx, fixture{}, f.recipient, f.dest("primary"), []string{f.dest("mirror"), f.dest("vault")}, "all.age", nil)
	if err != nil {
		t.Fatalf("replicated backup failed: %v %+v", err, results)
	}
	if statuses(results) != "primary=verified,replica=verified,replica=verified" {
		t.Fatalf("results %+v", results)
	}
	for _, name := range []string{"primary", "mirror", "vault"} {
		manifest, err := (Catalog{Destination: f.dest(name)}).Verify(ctx, "all")
		if err != nil || manifest.SHA256 != result.SHA256 {
			t.Fatalf("%s copy not verifiable: %v", name, err)
		}
		raw, err := os.ReadFile(filepath.Join(f.root, name, "all.age"))
		if err != nil || !strings.HasPrefix(string(raw), "age-encryption.org/v1") || strings.Contains(string(raw), "synthetic secret") {
			t.Fatalf("%s holds an unencrypted or missing archive: %v", name, err)
		}
	}
	for _, r := range results {
		if r.Attempts != 1 || r.Error != "" {
			t.Fatalf("unexpected attempts or error: %+v", r)
		}
	}
}

func TestRunWithReplicasRetriesATransientFailure(t *testing.T) {
	f := newReplicaFixture(t)
	f.failUploads("mirror", "1")
	_, results, err := RunWithReplicas(context.Background(), fixture{}, f.recipient, f.dest("primary"), []string{f.dest("mirror")}, "retry.age", nil)
	if err != nil || statuses(results) != "primary=verified,replica=verified" || results[1].Attempts != 2 {
		t.Fatalf("retry: %v %+v", err, results)
	}
}

func TestReplicaRetriesWhenReadingExistingManifestFails(t *testing.T) {
	f := newReplicaFixture(t)
	ctx := context.Background()
	primary, mirror := f.dest("primary"), f.dest("mirror")
	result, _, err := RunWithReplicas(ctx, fixture{}, f.recipient, primary, []string{mirror}, "existing.age", nil)
	if err != nil {
		t.Fatal(err)
	}
	manifest, err := (Catalog{Destination: primary}).Verify(ctx, "existing")
	if err != nil {
		t.Fatal(err)
	}
	keys, err := loadManifestKeys()
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("FAIL_MANIFEST", mirror+"/existing.age.json")
	spec := storage.ObjectSpec{Key: "existing.age", Bytes: result.Bytes, SHA256: result.SHA256, Encrypted: true, Encryption: "age"}
	for _, tc := range []struct{ name, exitCode string }{{"unavailable", "1"}, {"temporarily missing", "4"}} {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("FAIL_MANIFEST_EXIT", tc.exitCode)
			t.Setenv("FAIL_COUNT", filepath.Join(t.TempDir(), "attempt"))
			results := []DestinationResult{{Status: "verified"}, {Destination: mirror, Status: "skipped"}}
			ctx, cancel := context.WithTimeout(ctx, 2*time.Minute)
			defer cancel()
			if err := replicate(ctx, keys, filepath.Join(f.root, "primary", spec.Key), spec, manifest, []string{mirror}, results); err != nil || results[1].Attempts != 2 || results[1].Status != "verified" {
				t.Fatalf("retry after reading existing manifest: %+v, %v", results[1], err)
			}
		})
	}
}

func TestRunWithReplicasNeverReportsSuccessWhenADestinationFails(t *testing.T) {
	f := newReplicaFixture(t)
	f.failUploads("mirror", "100")
	_, results, err := RunWithReplicas(context.Background(), fixture{}, f.recipient, f.dest("primary"), []string{f.dest("mirror"), f.dest("vault")}, "partial.age", nil)
	var replication *ReplicationError
	if err == nil || !errors.As(err, &replication) {
		t.Fatalf("a failed replica was reported as success: %v", err)
	}
	if statuses(results) != "primary=verified,replica=failed,replica=verified" || statuses(replication.Results) != statuses(results) {
		t.Fatalf("results %+v", results)
	}
	if results[1].Attempts != replicaAttempts || results[1].Error == "" {
		t.Fatalf("failed replica was not retried to the limit: %+v", results[1])
	}
	if f.exists("mirror", "partial.age.json") {
		t.Fatal("a failed replica received a manifest")
	}
	if _, err := (Catalog{Destination: f.dest("mirror")}).Verify(context.Background(), "partial"); !errors.Is(err, ErrUnverified) {
		t.Fatalf("failed replica verifies: %v", err)
	}
}

func TestRunWithReplicasSkipsReplicasWhenPrimaryFails(t *testing.T) {
	f := newReplicaFixture(t)
	f.failUploads("primary", "100")
	_, results, err := RunWithReplicas(context.Background(), fixture{}, f.recipient, f.dest("primary"), []string{f.dest("mirror")}, "first.age", nil)
	if err == nil || statuses(results) != "primary=failed,replica=skipped" {
		t.Fatalf("primary failure: %v %+v", err, results)
	}
	if f.exists("mirror", "first.age") {
		t.Fatal("a replica was written after the primary failed")
	}
}

func TestRunWithReplicasDoesNotOverwriteAReplicaObject(t *testing.T) {
	f := newReplicaFixture(t)
	existing := filepath.Join(f.root, "mirror", "taken.age")
	if err := os.WriteFile(existing, []byte("someone else's object"), 0600); err != nil {
		t.Fatal(err)
	}
	_, results, err := RunWithReplicas(context.Background(), fixture{}, f.recipient, f.dest("primary"), []string{f.dest("mirror")}, "taken.age", nil)
	if err == nil || statuses(results) != "primary=verified,replica=failed" || results[1].Attempts != 1 {
		t.Fatalf("existing replica object: %v %+v", err, results)
	}
	if raw, _ := os.ReadFile(existing); string(raw) != "someone else's object" {
		t.Fatal("an existing replica object was overwritten")
	}
}

func TestRunWithReplicasRejectsSharedCredentialsBeforeExport(t *testing.T) {
	f := newReplicaFixture(t)
	exported := false
	src := sourceFunc(func() { exported = true })
	_, _, err := RunWithReplicas(context.Background(), src, f.recipient, f.dest("primary"), []string{"primary:" + filepath.Join(f.root, "mirror")}, "shared.age", nil)
	if !errors.Is(err, ErrSharedDestination) || exported {
		t.Fatalf("shared destination: %v exported=%v", err, exported)
	}
}
