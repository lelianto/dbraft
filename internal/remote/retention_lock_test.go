package remote

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// RT-09: a provider that refuses deletion, such as an S3 bucket with an
// active Object Lock, must leave the backup whole and verifiable.
func TestRT09LockedArchiveDeletionKeepsBackupVerifiable(t *testing.T) {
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
	store := filepath.Join(dir, "store")
	if err := os.Mkdir(store, 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("RCLONE_CONFIG_FIXTURE_TYPE", "local")
	t.Setenv("RCLONE_CONFIG", filepath.Join(dir, "rclone.conf"))
	dest := "fixture:" + store
	ctx := context.Background()
	for _, name := range []string{"locked-archive.age", "locked-manifest.age"} {
		if _, err := Run(ctx, fixture{}, strings.TrimSpace(string(pub)), dest, name); err != nil {
			t.Fatal(err)
		}
	}

	// The wrapper refuses to delete the objects named in LOCKED and passes everything else to rclone.
	bin := filepath.Join(dir, "bin")
	if err := os.Mkdir(bin, 0700); err != nil {
		t.Fatal(err)
	}
	script := "#!/bin/sh\nif [ \"$1\" = deletefile ]; then for object in \"$@\"; do case \" $LOCKED \" in *\" ${object##*/} \"*) " +
		"echo 'AccessDenied: object is WORM protected' >&2; exit 1;; esac; done; fi\nexec '" + real + "' \"$@\"\n"
	if err := os.WriteFile(filepath.Join(bin, "rclone"), []byte(script), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))
	t.Setenv("LOCKED", "locked-archive.age locked-manifest.age.json")
	catalog := Catalog{Destination: dest}

	if err := catalog.Delete(ctx, "locked-archive"); err == nil {
		t.Fatal("deletion of a locked archive reported success")
	}
	if _, err := catalog.Verify(ctx, "locked-archive"); err != nil {
		t.Fatalf("a refused deletion damaged the backup: %v", err)
	}

	// When only the manifest is locked the archive is gone, so the backup must
	// stop being reported as verified rather than look recoverable.
	if err := catalog.Delete(ctx, "locked-manifest"); err == nil {
		t.Fatal("deletion with a locked manifest reported success")
	}
	if _, err := os.Stat(filepath.Join(store, "locked-manifest.age.json")); err != nil {
		t.Fatalf("locked manifest removed: %v", err)
	}
	if _, err := catalog.Verify(ctx, "locked-manifest"); !errors.Is(err, ErrUnverified) {
		t.Fatalf("a manifest without its archive still verifies: %v", err)
	}
}
