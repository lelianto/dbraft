package cli

import (
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
	"testing"
	"time"
)

// A terminated export must not leave a partial plaintext dump behind.
func TestLocalExportRemovesPartialDumpOnSIGTERM(t *testing.T) {
	if os.Getenv("DBRAFT_TEST_RUN_CLI") == "1" {
		os.Args = append([]string{"dbraft"}, "postgres", "-output", os.Getenv("DBRAFT_TEST_OUTPUT"))
		Main()
		os.Exit(0)
	}
	bin, out := t.TempDir(), t.TempDir()
	if err := os.WriteFile(filepath.Join(bin, "pg_dump"), []byte("#!/bin/sh\nprintf partial\nexec sleep 30\n"), 0700); err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(os.Args[0], "-test.run=^TestLocalExportRemovesPartialDumpOnSIGTERM$")
	cmd.Env = append(os.Environ(), "DBRAFT_TEST_RUN_CLI=1", "DBRAFT_TEST_OUTPUT="+filepath.Join(out, "db.dump"),
		"PATH="+bin+":"+os.Getenv("PATH"), "PGHOST=localhost", "PGUSER=u", "PGDATABASE=d", "PGPASSFILE=/dev/null",
		"PGSSLROOTCERT=/dev/null", "PGPASSWORD=", "PGSERVICE=")
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer cmd.Process.Kill()
	for deadline := time.Now().Add(10 * time.Second); ; time.Sleep(10 * time.Millisecond) {
		files, _ := filepath.Glob(filepath.Join(out, ".backup-*"))
		if len(files) == 1 {
			if info, err := os.Stat(files[0]); err == nil && info.Size() > 0 {
				break
			}
		}
		if time.Now().After(deadline) {
			t.Fatal("export did not start")
		}
	}
	if err := cmd.Process.Signal(syscall.SIGTERM); err != nil {
		t.Fatal(err)
	}
	if err := cmd.Wait(); err == nil {
		t.Fatal("interrupted export reported success")
	}
	if entries, err := os.ReadDir(out); err != nil || len(entries) != 0 {
		t.Fatalf("files left behind: %v (%v)", entries, err)
	}
}
