package contexttimeline

import (
	"path/filepath"
	"testing"
)

func TestPrivateWindowsDirectory(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "state with spaces")
	if err := privateDir(dir); err != nil {
		t.Fatal(err)
	}
	if err := checkPrivateDir(dir); err != nil {
		t.Fatal(err)
	}
	if err := privateDir(filepath.Join(dir, "project")); err != nil {
		t.Fatal(err)
	}
}
