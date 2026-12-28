package cli

import (
	"context"
	"crypto/rand"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/lelianto/dbraft/internal/remote"
)

func TestSQLiteRestoreDrill(t *testing.T) {
	for _, bin := range []string{"sqlite3", "age", "age-keygen", "rclone"} {
		if _, err := exec.LookPath(bin); err != nil {
			t.Skip("missing " + bin)
		}
	}
	dir := t.TempDir()
	identity := filepath.Join(dir, "identity")
	if err := exec.Command("age-keygen", "-o", identity).Run(); err != nil {
		t.Fatal(err)
	}
	pub, err := exec.Command("age-keygen", "-y", identity).Output()
	if err != nil {
		t.Fatal(err)
	}
	var key [32]byte
	if _, err := rand.Read(key[:]); err != nil {
		t.Fatal(err)
	}
	keyPath := filepath.Join(dir, "manifest.key")
	if err := os.WriteFile(keyPath, key[:], 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("DBRAFT_MANIFEST_KEY_FILE", keyPath)
	t.Setenv("DBRAFT_MANIFEST_KEYRING_FILE", "")
	t.Setenv("RCLONE_CONFIG", filepath.Join(dir, "rclone.conf"))
	t.Setenv("RCLONE_CONFIG_DRILLTEST_TYPE", "local")
	t.Setenv("DBRAFT_RESTORE_DRILL_IDENTITY", identity)
	t.Setenv("DBRAFT_RESTORE_DRILL_CRON", "")
	t.Setenv("DBRAFT_RESTORE_DRILL_TIMEZONE", "")
	t.Setenv("DBRAFT_RESTORE_DRILL_INTERVAL", "10m")
	t.Setenv("DBRAFT_MANAGEMENT_TOKEN", strings.Repeat("m", 32))
	t.Setenv("DBRAFT_SUPERVISED", "")
	db := filepath.Join(dir, "fixture.sqlite")
	t.Setenv("DBRAFT_SQLITE_PATH", db)
	if err := exec.Command("sqlite3", db, "CREATE TABLE items (id INTEGER); INSERT INTO items VALUES (42)").Run(); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	defer cancel()
	catalog := remote.Catalog{Destination: "drilltest:" + filepath.Join(dir, "remote")}
	if _, err := remote.Run(ctx, databaseSource("sqlite"), strings.TrimSpace(string(pub)), catalog.Destination, "snapshot.age"); err != nil {
		t.Fatal(err)
	}
	// Change the source after capture to prove the check reads the archive.
	if err := exec.Command("sqlite3", db, "DELETE FROM items").Run(); err != nil {
		t.Fatal(err)
	}
	for _, check := range []struct {
		sql  string
		pass bool
	}{
		{"SELECT count(*) = 1 AND max(id) = 42 FROM items", true},
		{"SELECT count(*) = 0 FROM items", false},
		{"SELECT id FROM items", false},
		{"SELECT id = 42 FROM items UNION ALL SELECT 1", false},
	} {
		t.Setenv("DBRAFT_RESTORE_DRILL_CHECK", check.sql)
		drill, err := configureRestoreDrill("sqlite", catalog)
		if err != nil {
			t.Fatal(err)
		}
		if err := drill.run(ctx, "snapshot"); (err == nil) != check.pass {
			t.Fatalf("check %q, want pass %t, got %v", check.sql, check.pass, err)
		}
	}
}
