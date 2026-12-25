#Requires -Version 5.1
$ErrorActionPreference = 'Stop'

$helper = Join-Path $PSScriptRoot '../internal/cli/recovery_ps/Restore-DBRaft.ps1'
if (-not (Test-Path -LiteralPath $helper -PathType Leaf)) { throw 'Windows recovery helper is missing.' }
$age = (Get-Command age -CommandType Application -ErrorAction Stop).Source
$keygen = (Get-Command age-keygen -CommandType Application -ErrorAction Stop).Source
$sqlite = (Get-Command sqlite3 -CommandType Application -ErrorAction Stop).Source
$fixture = Join-Path ([IO.Path]::GetTempPath()) ('dbraft windows fixture ' + [Guid]::NewGuid().ToString('N'))
$security = New-Object Security.AccessControl.DirectorySecurity
$security.SetAccessRuleProtection($true, $false)
$userSid = [Security.Principal.WindowsIdentity]::GetCurrent().User
$rule = New-Object Security.AccessControl.FileSystemAccessRule($userSid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')
$security.AddAccessRule($rule)
$null = [IO.Directory]::CreateDirectory($fixture, $security)

function Assert-Failure($parameters, $message) {
    try {
        & $helper @parameters | Out-Null
    } catch {
        if ($_.Exception.Message -notlike "*$message*") { throw }
        return
    }
    throw "Expected failure matching: $message"
}

try {
    $identity = Join-Path $fixture 'identity.txt'
    function New-Identity([string]$IdentityPath) {
        $ErrorActionPreference = 'Continue'
        & $keygen -o $IdentityPath 2>&1 | Out-Null
        if ($LASTEXITCODE -ne 0) { throw 'Could not create synthetic age identity.' }
    }
    New-Identity $identity
    $recipient = (& $keygen -y $identity).Trim()
    if ($LASTEXITCODE -ne 0) { throw 'Could not read synthetic age recipient.' }
    $source = Join-Path $fixture 'source.sqlite'
    & $sqlite $source "CREATE TABLE fixture (value TEXT); INSERT INTO fixture VALUES ('windows-recovery');"
    if ($LASTEXITCODE -ne 0) { throw 'Could not create synthetic SQLite fixture.' }
    $archive = Join-Path $fixture 'fixture.age'
    & $age -r $recipient -o $archive $source
    if ($LASTEXITCODE -ne 0) { throw 'Could not encrypt fixture.' }
    $manifest = Join-Path $fixture 'manifest.age.json'
    @{
        Version = 2; KeyID = 'fixture'; Signature = ('0' * 64)
        Path = 'offline:fixture.age'; Bytes = (Get-Item -LiteralPath $archive).Length
        SHA256 = (Get-FileHash -LiteralPath $archive).Hash
        VerifiedAt = '2026-12-25T00:00:00Z'
    } | ConvertTo-Json | Set-Content -LiteralPath $manifest -Encoding ASCII
    $target = Join-Path $fixture 'target with spaces.sqlite'
    $parameters = @{
        Engine = 'sqlite'; Archive = $archive; Manifest = $manifest
        ManifestSHA256 = (Get-FileHash -LiteralPath $manifest).Hash
        Identity = $identity; Target = $target; WorkDirectory = $fixture
    }

    & $helper @parameters
    if ((& $sqlite $target 'SELECT value FROM fixture;') -cne 'windows-recovery') { throw 'Restored row differs.' }
    $original = (Get-FileHash -LiteralPath $target).Hash
    Assert-Failure $parameters 'already exists'
    if ((Get-FileHash -LiteralPath $target).Hash -cne $original) { throw 'Existing target changed.' }
    $parameters.Target = Join-Path $fixture 'rejected.sqlite'

    [IO.File]::WriteAllText($parameters.Target + '-wal', 'fixture')
    Assert-Failure $parameters 'existing journal or sidecar'
    Remove-Item -LiteralPath ($parameters.Target + '-wal')
    $wrongIdentity = Join-Path $fixture 'wrong-identity.txt'
    New-Identity $wrongIdentity
    $parameters.Identity = $wrongIdentity
    Assert-Failure $parameters 'age failed'
    $parameters.Identity = $identity

    $gzipPath = Join-Path $fixture 'source.sqlite.gz'
    $gzipFile = [IO.File]::Open($gzipPath, 'CreateNew', 'Write', 'None')
    try {
        $compressor = New-Object IO.Compression.GZipStream($gzipFile, [IO.Compression.CompressionMode]::Compress)
        try {
            $bytes = [IO.File]::ReadAllBytes($source)
            $compressor.Write($bytes, 0, $bytes.Length)
        } finally { $compressor.Dispose() }
    } finally { $gzipFile.Dispose() }
    $gzipArchive = Join-Path $fixture 'gzip.age'
    & $age -r $recipient -o $gzipArchive $gzipPath
    if ($LASTEXITCODE -ne 0) { throw 'Could not encrypt compressed fixture.' }
    $gzipManifest = Join-Path $fixture 'gzip.age.json'
    $metadata = Get-Content -LiteralPath $manifest -Raw | ConvertFrom-Json
    $metadata.Path = 'offline:gzip.age'
    $metadata.Bytes = (Get-Item -LiteralPath $gzipArchive).Length
    $metadata.SHA256 = (Get-FileHash -LiteralPath $gzipArchive).Hash
    $metadata | Add-Member -NotePropertyName Compression -NotePropertyValue @{method = 'gzip'; level = 6}
    $metadata | ConvertTo-Json | Set-Content -LiteralPath $gzipManifest -Encoding ASCII
    $gzipParameters = $parameters.Clone()
    $gzipParameters.Archive = $gzipArchive
    $gzipParameters.Manifest = $gzipManifest
    $gzipParameters.ManifestSHA256 = (Get-FileHash -LiteralPath $gzipManifest).Hash
    $gzipParameters.Target = Join-Path $fixture 'restored from gzip.sqlite'
    & $helper @gzipParameters
    if ((& $sqlite $gzipParameters.Target 'SELECT value FROM fixture;') -cne 'windows-recovery') { throw 'GZIP restore differs.' }
    $gzipParameters.Engine = 'archive'
    $gzipParameters.Target = Join-Path $fixture 'decrypted.sqlite.gz'
    & $helper @gzipParameters
    if ((Get-FileHash -LiteralPath $gzipParameters.Target).Hash -cne (Get-FileHash -LiteralPath $gzipPath).Hash) {
        throw 'Plaintext archive export did not retain the original format.'
    }
    $gzipParameters.Engine = 'sqlite'
    $gzipParameters.Target = Join-Path $fixture 'restored from main gzip.sqlite'
    $metadata.Compression = @{algorithm = 'gzip'; level = 9; outer = $true}
    $metadata | ConvertTo-Json | Set-Content -LiteralPath $gzipManifest -Encoding ASCII
    $gzipParameters.ManifestSHA256 = (Get-FileHash -LiteralPath $gzipManifest).Hash
    & $helper @gzipParameters
    if ((& $sqlite $gzipParameters.Target 'SELECT value FROM fixture;') -cne 'windows-recovery') { throw 'Main GZIP restore differs.' }
    $gzipParameters.Archive = $archive
    $gzipParameters.Target = Join-Path $fixture 'restored from main default.sqlite'
    $metadata.Path = 'offline:fixture.age'
    $metadata.Bytes = (Get-Item -LiteralPath $archive).Length
    $metadata.SHA256 = (Get-FileHash -LiteralPath $archive).Hash
    $metadata.Compression = @{algorithm = 'none'}
    $metadata | ConvertTo-Json | Set-Content -LiteralPath $gzipManifest -Encoding ASCII
    $gzipParameters.ManifestSHA256 = (Get-FileHash -LiteralPath $gzipManifest).Hash
    & $helper @gzipParameters
    if ((& $sqlite $gzipParameters.Target 'SELECT value FROM fixture;') -cne 'windows-recovery') { throw 'Main default restore differs.' }

    # Exercise the provider wrapper and native tool arguments with fake MongoDB clients.
    $providerSource = Get-Content -LiteralPath $helper -Raw
    $tree = [Management.Automation.Language.Parser]::ParseInput($providerSource, [ref]$null, [ref]$null)
    $nativeInvocation = $tree.Find({
        param($node)
        $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Invoke-Tool'
    }, $false)
    $mock = @'
function Invoke-Tool([string]$Name, [string[]]$Arguments) {
    if ($Name -eq 'age') {
        & $age @Arguments
        if ($LASTEXITCODE -ne 0) { throw 'Age fixture decryption failed.' }
        return
    }
    if ($Name -eq 'mongosh') {
        if (Test-Path -LiteralPath $mongoMarker) { return '1' }
        return '0'
    }
    if ($Name -ne 'mongorestore' -or $Arguments -contains '--gzip' -or
        $Arguments -notcontains '--nsInclude=fixture.*' -or $Arguments -notcontains '--nsTo=recovered.*') {
        throw 'Unexpected MongoDB command arguments.'
    }
    $path = ($Arguments | Where-Object { $_.StartsWith('--archive=') }).Substring(10)
    if ([BitConverter]::ToString([IO.File]::ReadAllBytes($path)) -cne '6D-E2-99-81') {
        throw 'MongoDB archive was not extracted from the provider wrapper.'
    }
    [IO.File]::WriteAllText($mongoMarker, 'ok')
}
'@
    $withFakeMongo = [scriptblock]::Create($providerSource.Replace($nativeInvocation.Extent.Text, $mock))
    $mongoMarker = Join-Path $fixture 'mongo-restored.txt'
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $providerPath = Join-Path $fixture 'mongo-provider.zip'
    $zip = [IO.Compression.ZipFile]::Open($providerPath, 'Create')
    try {
        $entry = $zip.CreateEntry('database.archive').Open()
        try { $entry.Write([byte[]]@(0x6d, 0xe2, 0x99, 0x81), 0, 4) } finally { $entry.Dispose() }
        $null = $zip.CreateEntry('provider-metadata.json')
    } finally { $zip.Dispose() }
    $mongoArchive = Join-Path $fixture 'mongo.age'
    & $age -r $recipient -o $mongoArchive $providerPath
    if ($LASTEXITCODE -ne 0) { throw 'Could not encrypt MongoDB fixture.' }
    $mongoManifest = Join-Path $fixture 'mongo.age.json'
    $metadata.Path = 'offline:mongo.age'
    $metadata.Bytes = (Get-Item -LiteralPath $mongoArchive).Length
    $metadata.SHA256 = (Get-FileHash -LiteralPath $mongoArchive).Hash
    $metadata.Compression = @{method = 'none'}
    $metadata | ConvertTo-Json | Set-Content -LiteralPath $mongoManifest -Encoding ASCII
    $mongoParameters = $parameters.Clone()
    $mongoParameters.Archive = $mongoArchive
    $mongoParameters.Manifest = $mongoManifest
    $mongoParameters.ManifestSHA256 = (Get-FileHash -LiteralPath $mongoManifest).Hash
    $mongoParameters.Engine = 'mongo'
    $mongoParameters.SourceDatabase = 'fixture'
    $mongoParameters.Target = 'recovered'
    & $withFakeMongo @mongoParameters
    if (-not (Test-Path -LiteralPath $mongoMarker)) { throw 'MongoDB restore tool was not invoked.' }
    & {
        $helper = $withFakeMongo
        Assert-Failure $mongoParameters 'MongoDB target is not empty'
    }

    Add-Content -LiteralPath $manifest -Value ' ' -Encoding ASCII
    Assert-Failure $parameters 'Manifest SHA-256 mismatch'
    $parameters.ManifestSHA256 = (Get-FileHash -LiteralPath $manifest).Hash
    $ciphertext = [IO.File]::ReadAllBytes($archive)
    $ciphertext[0] = $ciphertext[0] -bxor 1
    [IO.File]::WriteAllBytes($archive, $ciphertext)
    Assert-Failure $parameters 'Archive SHA-256 mismatch'
    if (Test-Path -LiteralPath $parameters.Target) { throw 'Failed restore left a target.' }
    if (Get-ChildItem -LiteralPath $fixture -Directory -Filter 'dbraft-restore-*') { throw 'Failed restore left a work directory.' }
    Write-Output 'Windows recovery fixture passed.'
} finally {
    $expectedRoot = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\') + '\'
    $resolved = [IO.Path]::GetFullPath($fixture)
    if (-not $resolved.StartsWith($expectedRoot + 'dbraft windows fixture ', [StringComparison]::OrdinalIgnoreCase)) {
        throw 'Unexpected fixture path.'
    }
    Remove-Item -LiteralPath $fixture -Recurse -Force
}
