#Requires -Version 5.1
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$helper = Join-Path $PSScriptRoot '../internal/cli/recovery_ps/Restore-DBRaft.ps1'
$tree = [Management.Automation.Language.Parser]::ParseFile($helper, [ref]$null, [ref]$null)
$restore = $tree.Find({
    param($node)
    $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Restore-MySQL'
}, $false)
. ([scriptblock]::Create($restore.Extent.Text))

function Get-LocalPath([string]$Path, [bool]$MustExist) { return $Path }
function Get-PrivateDirectory([string]$Directory) { return $Directory }
function Open-Input([string]$Path) { return (New-Object IO.MemoryStream) }

$calls = New-Object 'Collections.Generic.List[object]'
$rejectCreate = $false
function Invoke-Tool([string]$Name, [string[]]$Arguments, [string]$InputPath, [hashtable]$Environment,
    [string]$ClearPrefix, [string]$InputPrefix) {
    $calls.Add(@{Name = $Name; Arguments = $Arguments; InputPath = $InputPath; Prefix = $InputPrefix})
    if ($rejectCreate) { throw 'Fixture server refused schema creation.' }
    return 'empty'
}

foreach ($client in 'mysql', 'mariadb') {
    $calls.Clear()
    $target = Restore-MySQL 'C:/fixture/backup.sql' 'recovery' $client 'C:/fixture/client.cnf' 'C:/fixture/ca.pem'
    $required = @('--protocol=TCP', '--ssl-ca=C:/fixture/ca.pem', '--skip-force', '--skip-reconnect')
    $required += if ($client -eq 'mysql') { '--ssl-mode=VERIFY_IDENTITY' } else { @('--ssl', '--ssl-verify-server-cert') }
    foreach ($option in $required) {
        if ($calls[0].Arguments -notcontains $option) { throw "$client did not enforce $option." }
    }
    if ($calls.Count -ne 1 -or $calls[0].InputPath -cne 'C:/fixture/backup.sql' -or
        $target -notmatch '^recovery_[0-9a-f]{32}$' -or
        $calls[0].Prefix -cne ('CREATE DATABASE {0}{1}{0};{2}USE {0}{1}{0};{2}' -f [char]96, $target, "`n")) {
        throw 'Restore must atomically claim a fresh staging schema in the same client session as the import.'
    }
}

$calls.Clear()
try {
    $null = Restore-MySQL 'C:/fixture/backup.sql' 'recovery' 'mysql' 'C:/fixture/client.cnf' ''
    throw 'Expected recovery to require a trusted CA.'
} catch {
    if ($_.Exception.Message -notlike '*CA certificate*') { throw }
}
if ($calls.Count -ne 0) { throw 'A client started without an explicit CA.' }

$rejectCreate = $true
try {
    $null = Restore-MySQL 'C:/fixture/backup.sql' 'recovery' 'mysql' 'C:/fixture/client.cnf' 'C:/fixture/ca.pem'
    throw 'Expected recovery to stop when schema creation fails.'
} catch {
    if ($_.Exception.Message -notlike '*staging database*') { throw }
}
if ($calls.Count -ne 1) { throw 'Recovery attempted another connection after a failed schema creation.' }
Write-Output 'Windows MySQL and MariaDB recovery safeguards passed.'
