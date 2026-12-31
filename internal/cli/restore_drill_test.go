package cli

import (
	"context"
	"crypto/rand"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/lelianto/dbraft/internal/remote"
	"github.com/lelianto/dbraft/internal/worker"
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
	if err := exec.Command("sqlite3", db, "CREATE TABLE items (id INTEGER); INSERT INTO items VALUES (42); CREATE TABLE padding AS SELECT randomblob(2000000) AS data").Run(); err != nil {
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
		err = drill.run(ctx, "snapshot")
		if (err == nil) != check.pass {
			t.Fatalf("check %q, want pass %t, got %v", check.sql, check.pass, err)
		}
		if !check.pass && worker.RestoreDrillReason(err) != worker.ReasonValidationFailed {
			t.Fatalf("check %q: want validation reason, got %v", check.sql, err)
		}
	}

	t.Setenv("DBRAFT_RESTORE_DRILL_CHECK", "SELECT count(*) = 1 FROM items")
	reason := func(id string) string {
		t.Helper()
		drill, err := configureRestoreDrill("sqlite", catalog)
		if err != nil {
			t.Fatal(err)
		}
		err = drill.run(ctx, id)
		if err == nil {
			t.Fatalf("drill on %s passed", id)
		}
		return worker.RestoreDrillReason(err)
	}
	if got := reason("absent"); got != worker.ReasonArchiveUnverified {
		t.Fatalf("missing archive: %s", got)
	}
	wrong := filepath.Join(dir, "wrong-identity")
	if err := exec.Command("age-keygen", "-o", wrong).Run(); err != nil {
		t.Fatal(err)
	}
	t.Setenv("DBRAFT_RESTORE_DRILL_IDENTITY", wrong)
	if got := reason("snapshot"); got != worker.ReasonDecryptionFailed {
		t.Fatalf("wrong identity: %s", got)
	}
	t.Setenv("DBRAFT_RESTORE_DRILL_IDENTITY", identity)
	archive := filepath.Join(dir, "remote", "snapshot.age")
	raw, err := os.ReadFile(archive)
	if err != nil {
		t.Fatal(err)
	}
	// age stops at the first bad chunk, so damage near the start leaves most of
	// the archive unread by the decryptor.
	for _, offset := range []int{len(raw) - 1, len(raw) / 10} {
		tampered := append([]byte(nil), raw...)
		tampered[offset] ^= 0xff
		if err := os.WriteFile(archive, tampered, 0600); err != nil {
			t.Fatal(err)
		}
		if got := reason("snapshot"); got != worker.ReasonArchiveUnverified {
			t.Fatalf("archive tampered at %d: %s", offset, got)
		}
	}
	if err := os.WriteFile(archive, raw[:len(raw)/2], 0600); err != nil {
		t.Fatal(err)
	}
	if got := reason("snapshot"); got != worker.ReasonArchiveUnverified {
		t.Fatalf("truncated archive: %s", got)
	}
	if err := os.WriteFile(archive, raw, 0600); err != nil {
		t.Fatal(err)
	}
	catalog.Destination = "missingdrillremote:backups"
	if got := reason("snapshot"); got != worker.ReasonArchiveUnavailable {
		t.Fatalf("unreachable storage: %s", got)
	}
}

func setDrillPostgres(t *testing.T, host, port string) {
	t.Helper()
	dir := t.TempDir()
	for key, value := range map[string]string{
		"PGHOST": host, "PGPORT": port, "PGUSER": "dbraft_drill", "PGDATABASE": "postgres",
		"PGPASSFILE": filepath.Join(dir, "pgpass"), "PGSSLROOTCERT": filepath.Join(dir, "ca.pem"),
	} {
		t.Setenv(drillPGPrefix+key, value)
	}
	t.Setenv("DBRAFT_RESTORE_DRILL_IDENTITY", filepath.Join(dir, "identity"))
	t.Setenv("DBRAFT_RESTORE_DRILL_CHECK", "SELECT true")
	t.Setenv("DBRAFT_RESTORE_DRILL_CRON", "")
	t.Setenv("DBRAFT_RESTORE_DRILL_TIMEZONE", "")
	t.Setenv("DBRAFT_RESTORE_DRILL_INTERVAL", "1h")
	t.Setenv("DBRAFT_RESTORE_DRILL_RPO", "")
	t.Setenv("DBRAFT_RESTORE_DRILL_RTO", "")
	t.Setenv("DBRAFT_MANAGEMENT_TOKEN", strings.Repeat("m", 32))
	t.Setenv("DBRAFT_SUPERVISED", "")
}

func TestRestoreDrillRejectsSourceInstance(t *testing.T) {
	for _, test := range []struct {
		sourceHost, sourcePort, drillHost, drillPort string
		allowed                                      bool
	}{
		{"db.example.com", "5432", "db.example.com", "5432", false},
		{"DB.Example.com.", "", "db.example.com", "5432", false},
		{"10.0.0.5", "6543", "10.0.0.5", "6543", false},
		{"db.example.com", "5432", "db.example.com", "5433", true},
		{"db.example.com", "5432", "drill.example.com", "5432", true},
	} {
		setDrillPostgres(t, test.drillHost, test.drillPort)
		t.Setenv("PGHOST", test.sourceHost)
		t.Setenv("PGPORT", test.sourcePort)
		_, err := configureRestoreDrill("postgres", remote.Catalog{})
		if (err == nil) != test.allowed {
			t.Fatalf("%+v: allowed=%t, got %v", test, test.allowed, err)
		}
	}
}

func TestRestoreDrillObjectiveSettings(t *testing.T) {
	setDrillPostgres(t, "drill.example.com", "5432")
	t.Setenv("PGHOST", "db.example.com")
	t.Setenv("PGPORT", "5432")
	t.Setenv("DBRAFT_RESTORE_DRILL_RPO", "26h")
	t.Setenv("DBRAFT_RESTORE_DRILL_RTO", "15m")
	drill, err := configureRestoreDrill("postgres", remote.Catalog{})
	if err != nil {
		t.Fatal(err)
	}
	if drill.objectives != (worker.RestoreDrillObjectives{RecoveryPoint: 26 * time.Hour, Duration: 15 * time.Minute}) {
		t.Fatalf("objectives: %+v", drill.objectives)
	}
	for _, invalid := range []string{"soon", "0s", "-1m", "500ms"} {
		t.Setenv("DBRAFT_RESTORE_DRILL_RTO", invalid)
		if _, err := configureRestoreDrill("postgres", remote.Catalog{}); err == nil {
			t.Fatalf("accepted RTO %q", invalid)
		}
	}
}

func TestPostgresRestoreDrillUnreachableTarget(t *testing.T) {
	if _, err := exec.LookPath("psql"); err != nil {
		t.Skip("missing psql")
	}
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := strconv.Itoa(listener.Addr().(*net.TCPAddr).Port)
	listener.Close()
	setDrillPostgres(t, "127.0.0.1", port)
	t.Setenv("PGHOST", "db.example.com")
	drill, err := configureRestoreDrill("postgres", remote.Catalog{})
	if err != nil {
		t.Fatal(err)
	}
	archive := filepath.Join(t.TempDir(), "archive")
	if err := os.WriteFile(archive, []byte("PGDMP fixture"), 0600); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	err = drill.runPostgres(ctx, archive)
	if got := worker.RestoreDrillReason(err); got != worker.ReasonTargetUnavailable {
		t.Fatalf("want target-unavailable, got %q (%v)", got, err)
	}
}
