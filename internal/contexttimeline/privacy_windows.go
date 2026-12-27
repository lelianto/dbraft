package contexttimeline

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
)

func originalDirectoryPath(path, resolved string) bool {
	if samePath(path, resolved) {
		return true
	}
	// EvalSymlinks also expands DOS short names. Accept aliases with no
	// reparse points in the path, and reject links and junctions.
	for {
		info, err := os.Lstat(path)
		if err != nil || !info.IsDir() {
			return false
		}
		data, ok := info.Sys().(*syscall.Win32FileAttributeData)
		if !ok || data.FileAttributes&syscall.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
			return false
		}
		parent := filepath.Dir(path)
		if parent == path {
			return true
		}
		path = parent
	}
}

func directoryACL(path, operation string) error {
	const script = `$ErrorActionPreference = 'Stop'
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
if ($env:DBRAFT_ACL_ACTION -eq 'restrict') {
  $acl = New-Object Security.AccessControl.DirectorySecurity
  $acl.SetAccessRuleProtection($true, $false)
  $rule = New-Object Security.AccessControl.FileSystemAccessRule($sid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')
  $acl.AddAccessRule($rule)
  [System.IO.Directory]::SetAccessControl($env:DBRAFT_ACL_PATH, $acl)
} else {
  $acl = [System.IO.Directory]::GetAccessControl($env:DBRAFT_ACL_PATH, [Security.AccessControl.AccessControlSections]::Access)
  $allowed = @($sid.Value, 'S-1-5-18', 'S-1-5-32-544')
  foreach ($rule in $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
    if ($rule.AccessControlType -eq 'Allow' -and $rule.IdentityReference.Value -notin $allowed) { throw 'Directory grants access to another account' }
  }
}`
	cmd := exec.Command("powershell.exe", "-NoProfile", "-NonInteractive", "-Command", script)
	cmd.Env = append(os.Environ(), "DBRAFT_ACL_PATH="+path, "DBRAFT_ACL_ACTION="+operation)
	if output, err := cmd.CombinedOutput(); err != nil {
		return fmt.Errorf("context data requires a private Windows directory ACL (%s): %w: %s", operation, err, strings.TrimSpace(string(output)))
	}
	return nil
}

func restrictDirectory(path string) error { return directoryACL(path, "restrict") }

func checkDirectoryAccess(path string, _ os.FileInfo) error { return directoryACL(path, "check") }
