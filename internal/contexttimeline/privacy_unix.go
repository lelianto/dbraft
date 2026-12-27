//go:build !windows

package contexttimeline

import (
	"errors"
	"os"
)

func restrictDirectory(string) error { return nil }

func originalDirectoryPath(path, resolved string) bool { return samePath(path, resolved) }

func checkDirectoryAccess(_ string, info os.FileInfo) error {
	if info.Mode().Perm()&0077 != 0 {
		return errors.New("context directory must have owner-only permissions")
	}
	return nil
}
