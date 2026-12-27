package contexttimeline

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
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
$acl = Get-Acl -LiteralPath $env:DBRAFT_ACL_PATH
if ($env:DBRAFT_ACL_ACTION -eq 'restrict') {
  $acl.SetAccessRuleProtection($true, $false)
  foreach ($rule in @($acl.Access)) { $acl.RemoveAccessRuleAll($rule) }
  $rule = New-Object Security.AccessControl.FileSystemAccessRule($sid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')
  $acl.SetAccessRule($rule)
  Set-Acl -LiteralPath $env:DBRAFT_ACL_PATH -AclObject $acl
} else {
  $allowed = @($sid.Value, 'S-1-5-18', 'S-1-5-32-544')
  foreach ($rule in $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
    if ($rule.AccessControlType -eq 'Allow' -and $rule.IdentityReference.Value -notin $allowed) { exit 1 }
  }
}`
	cmd := exec.Command("powershell.exe", "-NoProfile", "-NonInteractive", "-Command", script)
	cmd.Env = append(os.Environ(), "DBRAFT_ACL_PATH="+path, "DBRAFT_ACL_ACTION="+operation)
	if err := cmd.Run(); err != nil {
		return errors.New("context data requires a private Windows directory ACL")
	}
	return nil
}

func restrictDirectory(path string) error { return directoryACL(path, "restrict") }

func checkDirectoryAccess(path string, _ os.FileInfo) error { return directoryACL(path, "check") }
