package contexttimeline

import (
	"errors"
	"os"
	"path/filepath"
)

func privateDir(path string) error {
	if err := os.Mkdir(path, 0700); err != nil {
		if !errors.Is(err, os.ErrExist) {
			return err
		}
	} else if err := restrictDirectory(path); err != nil {
		_ = os.Remove(path)
		return err
	}
	return checkPrivateDir(path)
}

func checkPrivateDir(path string) error {
	info, err := os.Lstat(path)
	if err != nil {
		return err
	}
	resolved, err := filepath.EvalSymlinks(path)
	if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 || !originalDirectoryPath(path, resolved) {
		return errors.New("context data requires a real private directory")
	}
	return checkDirectoryAccess(path, info)
}
