package contexttimeline

import (
	"os"
	"syscall"
	"unsafe"
)

var lockFileEx = syscall.NewLazyDLL("kernel32.dll").NewProc("LockFileEx")

func tryLock(file *os.File) error {
	const exclusiveFailImmediately = 3
	var offset syscall.Overlapped
	result, _, err := lockFileEx.Call(file.Fd(), exclusiveFailImmediately, 0, 1, 0, uintptr(unsafe.Pointer(&offset)))
	if result == 0 {
		return err
	}
	return nil
}
