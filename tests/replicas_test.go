package tests

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// The CLI backs up to DBRAFT_REMOTE and every DBRAFT_REPLICA_REMOTES entry, and
// refuses replicas that share a remote before exporting anything.
func TestBackupWritesEveryReplica(t *testing.T) {
	for _, bin := range []string{"age", "age-keygen", "rclone", "sqlite3"} {
		if _, err := exec.LookPath(bin); err != nil {
			t.Skip("missing " + bin)
		}
	}
	dir := t.TempDir()
	binary := filepath.Join(dir, "dbraft.exe")
	command(t, "..", nil, "go", "build", "-o", binary, "./cmd/dbraft")
	db := filepath.Join(dir, "source.db")
	command(t, dir, nil, "sqlite3", db, "CREATE TABLE item(id INTEGER PRIMARY KEY, name TEXT); INSERT INTO item(name) VALUES ('synthetic');")
	identity := filepath.Join(dir, "identity")
	command(t, dir, nil, "age-keygen", "-o", identity)
	recipient := strings.TrimSpace(command(t, dir, nil, "age-keygen", "-y", identity))
	write(t, filepath.Join(dir, "manifest-key"), strings.Repeat("k", 32))
	if err := os.Chmod(filepath.Join(dir, "manifest-key"), 0600); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"primary", "mirror"} {
		if err := os.Mkdir(filepath.Join(dir, name), 0700); err != nil {
			t.Fatal(err)
		}
	}
	env := []string{
		"DBRAFT_SQLITE_PATH=" + db, "DBRAFT_AGE_RECIPIENT=" + recipient,
		"DBRAFT_MANIFEST_KEY_FILE=" + filepath.Join(dir, "manifest-key"), "DBRAFT_MANIFEST_KEYRING_FILE=",
		"RCLONE_CONFIG=" + filepath.Join(dir, "rclone.conf"),
		"RCLONE_CONFIG_PRIMARY_TYPE=local", "RCLONE_CONFIG_MIRROR_TYPE=local",
		"DBRAFT_REMOTE=primary:" + filepath.Join(dir, "primary"),
		"DBRAFT_REPLICA_REMOTES=mirror:" + filepath.Join(dir, "mirror"),
	}
	command(t, dir, env, binary, "check-config", "-source", "sqlite")
	var out struct {
		ID           string
		Destinations []struct{ Role, Status string }
	}
	if err := json.Unmarshal([]byte(command(t, dir, env, binary, "backup", "-source", "sqlite")), &out); err != nil {
		t.Fatal(err)
	}
	if len(out.Destinations) != 2 || out.Destinations[0].Status != "verified" || out.Destinations[1].Status != "verified" {
		t.Fatalf("destinations %+v", out.Destinations)
	}
	for _, name := range []string{"primary", "mirror"} {
		for _, object := range []string{out.ID + ".age", out.ID + ".age.json"} {
			if _, err := os.Stat(filepath.Join(dir, name, object)); err != nil {
				t.Fatalf("%s is missing %s: %v", name, object, err)
			}
		}
	}

	shared := append(env[:len(env):len(env)], "DBRAFT_REPLICA_REMOTES=primary:"+filepath.Join(dir, "mirror"))
	failure(t, dir, shared, "own rclone remote", binary, "check-config", "-source", "sqlite")
	failure(t, dir, shared, "own rclone remote", binary, "backup", "-source", "sqlite")
	if entries, _ := os.ReadDir(filepath.Join(dir, "primary")); len(entries) != 2 {
		t.Fatalf("a rejected configuration still wrote to the primary: %d objects", len(entries))
	}
}
