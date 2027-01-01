package tests

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// The BK tests map to the backup correctness scenarios in docs/validation.md.

type backupEnv struct {
	dir, binary, remote, tmp string
	env                      []string
}

func newBackupEnv(t *testing.T) backupEnv {
	t.Helper()
	for _, bin := range []string{"age", "age-keygen", "rclone", "sqlite3", "sh"} {
		if _, err := exec.LookPath(bin); err != nil {
			t.Skip("missing " + bin)
		}
	}
	dir := t.TempDir()
	binary := filepath.Join(dir, "dbraft.exe")
	command(t, "..", nil, "go", "build", "-o", binary, "./cmd/dbraft")
	db := filepath.Join(dir, "source.db")
	// Enough rows that the export is far larger than the file size limit used below.
	command(t, dir, nil, "sqlite3", db, "CREATE TABLE item(id INTEGER PRIMARY KEY, body TEXT);"+
		"WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < 2000) INSERT INTO item(body) SELECT hex(randomblob(64)) FROM n;")
	identity := filepath.Join(dir, "identity")
	command(t, dir, nil, "age-keygen", "-o", identity)
	recipient := strings.TrimSpace(command(t, dir, nil, "age-keygen", "-y", identity))
	write(t, filepath.Join(dir, "manifest-key"), strings.Repeat("k", 32))
	if err := os.Chmod(filepath.Join(dir, "manifest-key"), 0600); err != nil {
		t.Fatal(err)
	}
	remote, tmp := filepath.Join(dir, "remote"), filepath.Join(dir, "tmp")
	for _, d := range []string{remote, tmp} {
		if err := os.Mkdir(d, 0700); err != nil {
			t.Fatal(err)
		}
	}
	return backupEnv{dir: dir, binary: binary, remote: remote, tmp: tmp, env: []string{
		"DBRAFT_SOURCE=sqlite", "DBRAFT_SQLITE_PATH=" + db, "DBRAFT_AGE_RECIPIENT=" + recipient,
		"DBRAFT_MANIFEST_KEY_FILE=" + filepath.Join(dir, "manifest-key"), "DBRAFT_MANIFEST_KEYRING_FILE=",
		"RCLONE_CONFIG=" + filepath.Join(dir, "rclone.conf"), "RCLONE_CONFIG_FIXTURE_TYPE=local",
		"DBRAFT_REMOTE=fixture:" + remote, "TMPDIR=" + tmp,
	}}
}

// untouched fails the test if a failed run left anything in the remote or in temporary storage.
func (b backupEnv) untouched(t *testing.T) {
	t.Helper()
	for _, dir := range []string{b.remote, b.tmp} {
		if entries, _ := os.ReadDir(dir); len(entries) != 0 {
			t.Fatalf("a failed backup left %d entries in %s", len(entries), dir)
		}
	}
}

func TestBK14FullDiskFailsClosed(t *testing.T) {
	b := newBackupEnv(t)
	// A 16-block file size limit makes the staged export fail the way a full disk does.
	for _, args := range [][]string{{"backup", "-source", "sqlite"}, {"remote-sqlite", "-name", "full.age"}} {
		cmd := exec.Command("sh", append([]string{"-c", `ulimit -f 16 && exec "$0" "$@"`, b.binary}, args...)...)
		cmd.Env = append(os.Environ(), b.env...)
		if output, err := cmd.CombinedOutput(); err == nil {
			t.Fatalf("%v succeeded with a full disk:\n%s", args, output)
		}
		b.untouched(t)
	}
	command(t, b.dir, b.env, b.binary, "backup", "-source", "sqlite")
}

func TestBK01EmptyDatabaseBacksUpAndRestores(t *testing.T) {
	b := newBackupEnv(t)
	for name, setup := range map[string]string{"no tables": "", "empty table": "CREATE TABLE item(id INTEGER PRIMARY KEY);"} {
		t.Run(name, func(t *testing.T) {
			db := filepath.Join(t.TempDir(), "empty.db")
			command(t, b.dir, nil, "sqlite3", db, setup+"PRAGMA user_version = 0;")
			env := append(b.env, "DBRAFT_SQLITE_PATH="+db)
			var out struct{ ID string }
			if err := json.Unmarshal([]byte(command(t, b.dir, env, b.binary, "backup", "-source", "sqlite")), &out); err != nil || out.ID == "" {
				t.Fatalf("backup output: %v", err)
			}
			restored := filepath.Join(t.TempDir(), "restored.db")
			command(t, b.dir, env, b.binary, "restore-archive", "-id", out.ID, "-identity", filepath.Join(b.dir, "identity"), "-output", restored)
			if got := strings.TrimSpace(command(t, b.dir, nil, "sqlite3", restored, "PRAGMA integrity_check;")); got != "ok" {
				t.Fatalf("restored database integrity: %s", got)
			}
		})
	}
}

func TestBK16MissingNativeToolIsReportedBeforeAnyWork(t *testing.T) {
	b := newBackupEnv(t)
	// A PATH with the encryption and storage tools but without sqlite3.
	bin := filepath.Join(b.dir, "bin")
	if err := os.Mkdir(bin, 0700); err != nil {
		t.Fatal(err)
	}
	for _, tool := range []string{"age", "rclone"} {
		path, _ := exec.LookPath(tool)
		if err := os.Symlink(path, filepath.Join(bin, tool)); err != nil {
			t.Fatal(err)
		}
	}
	env := append(b.env, "PATH="+bin, "DBRAFT_WORKER_TOKEN="+strings.Repeat("w", 32),
		"DBRAFT_STATE_DIR="+filepath.Join(b.dir, "state"), "DBRAFT_LISTEN_ADDR=127.0.0.1:0")
	for _, args := range [][]string{
		{"check-config", "-source", "sqlite"},
		{"backup", "-source", "sqlite"},
		{"remote-sqlite", "-name", "missing-tool.age"},
		{"serve"},
	} {
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		cmd := exec.CommandContext(ctx, b.binary, args...)
		cmd.Env = append(os.Environ(), env...)
		output, err := cmd.CombinedOutput()
		timedOut := ctx.Err() != nil
		cancel()
		if err == nil || timedOut || !strings.Contains(string(output), "requires sqlite3") {
			t.Fatalf("%v did not fail fast on the missing tool: %v\n%s", args, err, output)
		}
		b.untouched(t)
	}
}
