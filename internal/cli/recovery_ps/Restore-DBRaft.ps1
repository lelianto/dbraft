#Requires -Version 5.1
[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidateSet('archive', 'sqlite', 'postgres', 'mysql', 'mariadb', 'mongo')][string]$Engine,
    [Parameter(Mandatory)][string]$Archive,
    [Parameter(Mandatory)][string]$Manifest,
    [Parameter(Mandatory)][ValidatePattern('\A[0-9a-fA-F]{64}\z')][string]$ManifestSHA256,
    [Parameter(Mandatory)][string]$Identity,
    [Parameter(Mandatory)][string]$Target,
    [Parameter(Mandatory)][string]$WorkDirectory,
    [string]$ClientConfig,
    [string]$MySQLCAFile,
    [string]$SourceDatabase,
    [ValidateRange(1, 65535)][int]$MongoPort = 27017,
    [ValidateRange(1, 86400)][int]$TimeoutSeconds = 1800
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Get-LocalPath([string]$Path, [bool]$MustExist) {
    # Exclude device paths, UNC paths and alternate data streams.
    if ($Path -notmatch '\A[A-Za-z]:[\\/]' -or $Path.Substring(2).Contains(':') -or $Path -match '[\x00-\x1f]') {
        throw 'Use an absolute path on a local drive.'
    }
    $full = [IO.Path]::GetFullPath($Path)
    if ($MustExist -and -not (Test-Path -LiteralPath $full)) { throw 'A required recovery path is missing.' }
    $item = $full
    while ($item) {
        if ((Test-Path -LiteralPath $item) -and
            ((Get-Item -LiteralPath $item -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw 'Recovery paths must not use symbolic links or junctions.'
        }
        $item = [IO.Path]::GetDirectoryName($item)
    }
    return $full
}

function Open-Input([string]$Path) {
    return [IO.File]::Open((Get-LocalPath $Path $true), 'Open', 'Read', 'Read')
}

function Get-StreamHash($Stream) {
    $digest = Get-FileHash -InputStream $Stream -Algorithm SHA256
    $Stream.Position = 0
    return $digest.Hash
}

function Get-VerifiedManifest($Stream, [string]$Expected) {
    if ($Stream.Length -lt 1 -or $Stream.Length -gt 65536) { throw 'Manifest size is invalid.' }
    if ((Get-StreamHash $Stream) -ine $Expected) { throw 'Manifest SHA-256 mismatch.' }
    $reader = New-Object IO.StreamReader($Stream, [Text.Encoding]::UTF8, $true, 4096, $true)
    try {
        $data = $reader.ReadToEnd() | ConvertFrom-Json
    } finally {
        $reader.Dispose()
    }
    if ($null -eq $data -or $data -is [Array] -or $data.Version -notin 1, 2 -or
        $data.Path -notmatch '\.age\z' -or $data.Signature -notmatch '\A[0-9a-fA-F]{64}\z' -or
        $data.SHA256 -notmatch '\A[0-9a-fA-F]{64}\z' -or
        ($data.Bytes -isnot [int] -and $data.Bytes -isnot [long]) -or $data.Bytes -le 0) {
        throw 'Manifest fields are invalid.'
    }
    $key = $data.PSObject.Properties['KeyID']
    if (($data.Version -eq 2 -and ($null -eq $key -or $key.Value -notmatch '\A[A-Za-z0-9][A-Za-z0-9._-]{0,63}\z')) -or
        ($data.Version -eq 1 -and $null -ne $key -and $key.Value)) {
        throw 'Manifest key ID is invalid.'
    }
    return $data
}

function Quote-NativeArgument([string]$Argument) {
    # ProcessStartInfo.Arguments uses the Windows command-line quoting convention.
    return '"' + (($Argument -replace '(\\*)"', '$1$1\"') -replace '(\\+)\z', '$1$1') + '"'
}

function Invoke-Tool([string]$Name, [string[]]$Arguments, [string]$InputPath, [hashtable]$Environment,
    [string]$ClearPrefix, [string]$InputPrefix) {
    $program = Get-Command "$Name.exe" -CommandType Application -ErrorAction SilentlyContinue
    if (-not $program) { throw "Install $Name and add it to PATH." }
    $start = New-Object Diagnostics.ProcessStartInfo
    $start.FileName = @($program)[0].Source
    $start.Arguments = ($Arguments | ForEach-Object { Quote-NativeArgument $_ }) -join ' '
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    $start.RedirectStandardInput = $true
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    if ($ClearPrefix) {
        foreach ($nameToClear in @($start.EnvironmentVariables.Keys)) {
            if ($nameToClear -match $ClearPrefix) { $start.EnvironmentVariables.Remove($nameToClear) }
        }
    }
    if ($Environment) {
        foreach ($entry in $Environment.GetEnumerator()) { $start.EnvironmentVariables[$entry.Key] = $entry.Value }
    }
    $process = [Diagnostics.Process]::Start($start)
    $inputFile = $null
    try {
        # Drain stderr privately; never display database errors or credentials.
        $stderr = $process.StandardError.BaseStream.CopyToAsync([IO.Stream]::Null)
        $stdout = $process.StandardOutput.ReadToEndAsync()
        if ($InputPath) {
            $inputFile = Open-Input $InputPath
            $stdin = $process.StandardInput.BaseStream
            if ($InputPrefix) {
                $prefix = [Text.Encoding]::ASCII.GetBytes($InputPrefix)
                if (-not $stdin.WriteAsync($prefix, 0, $prefix.Length).Wait($TimeoutSeconds * 1000)) {
                    throw "$Name timed out."
                }
            }
            $copy = $inputFile.CopyToAsync($stdin)
            if (-not $copy.Wait($TimeoutSeconds * 1000)) { throw "$Name timed out." }
        }
        $process.StandardInput.Close()
        if (-not $process.WaitForExit($TimeoutSeconds * 1000)) { throw "$Name timed out." }
        if ($process.ExitCode -ne 0) { throw "$Name failed. Check the archive, tool version, and target configuration." }
        $null = $stderr.GetAwaiter().GetResult()
        return $stdout.GetAwaiter().GetResult().Trim()
    } finally {
        if (-not $process.HasExited) { $process.Kill(); $process.WaitForExit() }
        if ($inputFile) { $inputFile.Dispose() }
        $process.Dispose()
    }
}

function Get-PrivateDirectory([string]$Directory) {
    $full = Get-LocalPath $Directory $true
    if (-not [IO.Directory]::Exists($full)) { throw 'Recovery work path must be an existing private directory.' }
    $owner = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $allowed = @($owner, 'S-1-5-18', 'S-1-5-32-544')
    $acl = Get-Acl -LiteralPath $full
    foreach ($rule in $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
        if ($rule.AccessControlType -eq 'Allow' -and $rule.IdentityReference.Value -notin $allowed) {
            throw 'Recovery directory must allow access only to the current user, SYSTEM, and Administrators.'
        }
    }
    return $full
}

function Expand-Gzip([string]$InputPath, [string]$OutputPath) {
    $inputStream = Open-Input $InputPath
    try {
        $gzip = New-Object IO.Compression.GZipStream($inputStream, [IO.Compression.CompressionMode]::Decompress)
        try {
            $output = [IO.File]::Open($OutputPath, 'CreateNew', 'Write', 'None')
            try { $gzip.CopyTo($output) } finally { $output.Dispose() }
        } finally { $gzip.Dispose() }
    } finally { $inputStream.Dispose() }
}

function Get-RecoveryCompression($Data) {
    $entry = $Data.PSObject.Properties['Compression']
    if (-not $entry) { return @{Unwrap = $false; MongoGzip = $true} }
    if ($null -eq $entry.Value) { throw 'Unsupported archive compression.' }
    $properties = $entry.Value.PSObject.Properties
    $method = $properties['method']
    $algorithm = $properties['algorithm']
    if ($method -and -not $algorithm) {
        if ($method.Value -notin 'gzip', 'postgres-custom', 'mongo-gzip', 'none') {
            throw 'Unsupported archive compression.'
        }
        return @{Unwrap = ($method.Value -eq 'gzip'); MongoGzip = ($method.Value -eq 'mongo-gzip')}
    }
    if ($method -or -not $algorithm -or $algorithm.Value -notin 'gzip', 'postgres-custom', 'none') {
        throw 'Unsupported archive compression.'
    }
    $native = $properties['native']
    $outer = $properties['outer']
    if (($native -and $native.Value -isnot [bool]) -or ($outer -and $outer.Value -isnot [bool])) {
        throw 'Unsupported archive compression.'
    }
    $nativeGzip = $native -and $native.Value
    $outerGzip = $outer -and $outer.Value
    if (($algorithm.Value -eq 'gzip' -and -not ($nativeGzip -or $outerGzip)) -or
        ($algorithm.Value -ne 'gzip' -and $outerGzip)) {
        throw 'Unsupported archive compression.'
    }
    return @{Unwrap = ($outerGzip -and -not $nativeGzip); MongoGzip = ($algorithm.Value -eq 'gzip' -and $nativeGzip)}
}

function Test-Prefix([string]$InputPath, [byte[]]$Bytes) {
    $stream = Open-Input $InputPath
    try {
        foreach ($byte in $Bytes) {
            if ($stream.ReadByte() -ne $byte) { return $false }
        }
        return $true
    } finally { $stream.Dispose() }
}

function Get-NativeArchive([string]$InputPath, [string]$EntryName, [byte[]]$Magic, [string]$OutputPath) {
    if (Test-Prefix $InputPath $Magic) { return $InputPath }
    if (-not (Test-Prefix $InputPath @(0x50, 0x4b, 0x03, 0x04))) { throw 'Archive does not contain the expected native dump.' }
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $zip = [IO.Compression.ZipFile]::OpenRead($InputPath)
    try {
        $entries = @($zip.Entries | Where-Object { $_.FullName -ceq $EntryName })
        if ($zip.Entries.Count -ne 2 -or $entries.Count -ne 1 -or
            -not ($zip.Entries | Where-Object { $_.FullName -ceq 'provider-metadata.json' })) {
            throw 'Provider archive does not contain the expected native dump and metadata.'
        }
        $inputStream = $entries[0].Open()
        try {
            $outputStream = [IO.File]::Open($OutputPath, 'CreateNew', 'Write', 'None')
            try { $inputStream.CopyTo($outputStream) } finally { $outputStream.Dispose() }
        } finally { $inputStream.Dispose() }
    } finally { $zip.Dispose() }
    if (-not (Test-Prefix $OutputPath $Magic)) { throw 'Archive does not contain the expected native dump.' }
    return $OutputPath
}

function Restore-Postgres([string]$InputPath, [string]$Database, [string]$WorkingPath) {
    if ($Database -in 'postgres', 'template0', 'template1') { throw 'Choose a separate PostgreSQL restore database.' }
    if (-not $env:PGHOST -or $env:PGHOST -notmatch '\A[A-Za-z0-9.:_-]+\z' -or -not $env:PGUSER -or
        -not $env:PGPASSFILE -or -not $env:PGSSLROOTCERT -or $env:PGPASSWORD -or $env:PGSERVICE) {
        throw 'Set PGHOST, PGUSER, PGPASSFILE, and PGSSLROOTCERT for a single TLS target.'
    }
    $credentials = Get-LocalPath $env:PGPASSFILE $true
    $null = Get-PrivateDirectory ([IO.Path]::GetDirectoryName($credentials))
    $environment = @{
        PGHOST = $env:PGHOST; PGUSER = $env:PGUSER; PGPASSFILE = $credentials
        PGSSLROOTCERT = Get-LocalPath $env:PGSSLROOTCERT $true
        PGSSLMODE = 'verify-full'; PGDATABASE = $Database; PGCONNECT_TIMEOUT = '15'; PGGSSENCMODE = 'disable'
    }
    if ($env:PGPORT) {
        if ($env:PGPORT -notmatch '\A[0-9]{1,5}\z' -or [int]$env:PGPORT -lt 1 -or [int]$env:PGPORT -gt 65535) {
            throw 'Invalid PostgreSQL port.'
        }
        $environment.PGPORT = $env:PGPORT
    }
    $dump = Get-NativeArchive $InputPath 'database.dump' ([Text.Encoding]::ASCII.GetBytes('PGDMP')) (Join-Path $WorkingPath 'native.dump')
    $restoreSQL = Join-Path $WorkingPath 'restore.sql'
    $guardSQL = Join-Path $WorkingPath 'guarded.sql'
    $null = Invoke-Tool 'pg_restore' @('--format=custom', '--no-owner', '--no-privileges', '--exit-on-error', "--file=$restoreSQL", $dump)
    $guard = @'
SELECT pg_catalog.pg_advisory_xact_lock(1463890273, 1146241364);
DO $guard$
BEGIN
    IF EXISTS (SELECT FROM pg_catalog.pg_namespace WHERE nspname NOT IN ('public', 'pg_catalog', 'information_schema', 'pg_toast')
               AND nspname !~ '^pg_(toast_)?temp_[0-9]+$')
       OR EXISTS (SELECT FROM pg_catalog.pg_depend d JOIN pg_catalog.pg_namespace n
                  ON d.refclassid = 'pg_catalog.pg_namespace'::regclass AND d.refobjid = n.oid WHERE n.nspname = 'public')
       OR EXISTS (SELECT FROM pg_catalog.pg_extension WHERE extname <> 'plpgsql')
       OR EXISTS (SELECT FROM pg_catalog.pg_largeobject_metadata)
       OR EXISTS (SELECT FROM pg_catalog.pg_event_trigger)
       OR EXISTS (SELECT FROM pg_catalog.pg_publication)
       OR EXISTS (SELECT FROM pg_catalog.pg_foreign_server)
       OR EXISTS (SELECT FROM pg_catalog.pg_foreign_data_wrapper)
       OR EXISTS (SELECT FROM pg_catalog.pg_cast WHERE oid >= 16384)
       OR EXISTS (SELECT FROM pg_catalog.pg_transform)
       OR EXISTS (SELECT FROM pg_catalog.pg_shdepend WHERE classid = 'pg_catalog.pg_subscription'::regclass
                  AND dbid = (SELECT oid FROM pg_catalog.pg_database WHERE datname = pg_catalog.current_database()))
    THEN
        RAISE EXCEPTION 'DBRaft target is not empty';
    END IF;
END $guard$;
'@
    [IO.File]::WriteAllText($guardSQL, $guard, [Text.Encoding]::ASCII)
    $null = Invoke-Tool 'psql' @('-X', '-q', '--no-password', '--single-transaction',
        '--set=ON_ERROR_STOP=1', "--file=$guardSQL", "--file=$restoreSQL") '' $environment '\APG'
}

function Restore-MySQL([string]$InputPath, [string]$Database, [string]$Client, [string]$Config, [string]$CAFile) {
    if ($Database -in 'mysql', 'sys', 'information_schema', 'performance_schema') { throw 'Choose a separate MySQL restore database.' }
    if (-not $Config) { throw 'Supply a private ClientConfig file for the disposable MySQL or MariaDB target.' }
    if (-not $CAFile) { throw 'Supply a trusted CA certificate with -MySQLCAFile.' }
    $configPath = Get-LocalPath $Config $true
    $caPath = Get-LocalPath $CAFile $true
    $null = Get-PrivateDirectory ([IO.Path]::GetDirectoryName($configPath))
    $configLock = $null
    $caLock = $null
    try {
        $configLock = Open-Input $configPath
        $caLock = Open-Input $caPath
        $options = @("--defaults-file=$configPath", '--batch', '--skip-column-names', '--binary-mode',
            '--local-infile=0', '--skip-force', '--skip-reconnect', '--protocol=TCP', "--ssl-ca=$caPath")
        if ($Client -eq 'mysql') {
            $options += @('--no-login-paths', '--ssl-mode=VERIFY_IDENTITY')
        } else {
            $options += @('--ssl', '--ssl-verify-server-cert')
        }
        # Claim an unpredictable schema in the import session. An existing schema fails before any dump SQL runs.
        $staging = $Database.Substring(0, [Math]::Min($Database.Length, 30)) + '_' + [Guid]::NewGuid().ToString('N')
        $prefix = 'CREATE DATABASE {0}{1}{0};{2}USE {0}{1}{0};{2}' -f [char]96, $staging, "`n"
        try {
            $null = Invoke-Tool $Client $options $InputPath @{} '\A(?:MYSQL|MARIADB)_' $prefix
        } catch {
            throw "Restore failed. Inspect staging database '$staging' if it was created."
        }
        return $staging
    } finally {
        if ($caLock) { $caLock.Dispose() }
        if ($configLock) { $configLock.Dispose() }
    }
}

function Restore-Mongo([string]$InputPath, [string]$Database, [string]$Source, [int]$Port, [bool]$Gzip, [string]$WorkingPath) {
    if ($Source -notmatch '\A[A-Za-z_][A-Za-z0-9_]{0,62}\z' -or $Source -in 'admin', 'local', 'config' -or
        $Database -in 'admin', 'local', 'config') {
        throw 'Choose explicit MongoDB source and target database names outside the system databases.'
    }
    $name = if ($gzip) { 'database.archive.gz' } else { 'database.archive' }
    $magic = if ($gzip) { @(0x1f, 0x8b, 0x08) } else { @(0x6d, 0xe2, 0x99, 0x81) }
    $archivePath = Get-NativeArchive $InputPath $name $magic (Join-Path $WorkingPath 'native.dump')
    $connection = @('--host=127.0.0.1', "--port=$Port")
    $query = "print(db.getSiblingDB('$Database').getCollectionInfos().length)"
    $shell = $connection + @('--quiet', '--norc', '--eval', $query)
    if ((Invoke-Tool 'mongosh' $shell) -cne '0') { throw 'MongoDB target is not empty.' }
    $restore = $connection + @("--archive=$archivePath", "--nsInclude=$Source.*", "--nsFrom=$Source.*",
        "--nsTo=$Database.*", "--nsExclude=$Source.system.profile", "--nsExclude=$Source.system.users",
        "--nsExclude=$Source.system.roles", '--stopOnError')
    if ($gzip) { $restore += '--gzip' }
    $null = Invoke-Tool 'mongorestore' $restore
    $count = Invoke-Tool 'mongosh' $shell
    if ($count -notmatch '\A[1-9][0-9]*\z') { throw 'No MongoDB collections were restored for the requested source database.' }
}

$workRoot = Get-PrivateDirectory $WorkDirectory
if ($Engine -in 'archive', 'sqlite') {
    $Target = Get-LocalPath $Target $false
    if (Test-Path -LiteralPath $Target) { throw 'Target already exists.' }
    $targetParent = Get-PrivateDirectory ([IO.Path]::GetDirectoryName($Target))
    $stageRoot = $targetParent
} else {
    if ($Target -notmatch '\A[A-Za-z_][A-Za-z0-9_]{0,62}\z') { throw 'Use a plain target database name.' }
    $stageRoot = $workRoot
}
$work = Join-Path $stageRoot ('dbraft-restore-' + [Guid]::NewGuid().ToString('N'))
$manifestStream = $null
$archiveStream = $null
$identityStream = $null
try {
    $manifestStream = Open-Input $Manifest
    $data = Get-VerifiedManifest $manifestStream $ManifestSHA256
    $archivePath = Get-LocalPath $Archive $true
    $archiveStream = Open-Input $archivePath
    if ($archiveStream.Length -ne $data.Bytes) { throw 'Archive size mismatch.' }
    if ((Get-StreamHash $archiveStream) -ine $data.SHA256) { throw 'Archive SHA-256 mismatch.' }
    $identityPath = Get-LocalPath $Identity $true
    $identityStream = Open-Input $identityPath

    $null = [IO.Directory]::CreateDirectory($work)
    $plaintext = Join-Path $work 'decrypted.archive'
    $null = Invoke-Tool 'age' @('--decrypt', '--identity', $identityPath, '--output', $plaintext, $archivePath)
    $compression = Get-RecoveryCompression $data
    $native = $plaintext
    if ($compression.Unwrap -and $Engine -ne 'archive') {
        $native = Join-Path $work 'native.dump'
        Expand-Gzip $plaintext $native
    }
    switch ($Engine) {
        'archive' { [IO.File]::Move($plaintext, $Target) }
        'sqlite' {
            foreach ($suffix in '-wal', '-shm', '-journal') {
                if (Test-Path -LiteralPath ($Target + $suffix)) { throw 'SQLite target has an existing journal or sidecar.' }
            }
            if ((Invoke-Tool 'sqlite3' @('-init', 'NUL', '-readonly', '-batch', '-bail', $native, 'PRAGMA integrity_check;')) -cne 'ok') {
                throw 'SQLite integrity check failed.'
            }
            [IO.File]::Move($native, $Target)
        }
        'postgres' { Restore-Postgres $native $Target $work }
        { $_ -in 'mysql', 'mariadb' } {
            $staging = Restore-MySQL $native $Target $Engine $ClientConfig $MySQLCAFile
            Write-Output "Recovered database: $staging"
        }
        'mongo' { Restore-Mongo $native $Target $SourceDatabase $MongoPort $compression.MongoGzip $work }
    }
    Write-Output 'Recovery completed.'
} finally {
    if ($manifestStream) { $manifestStream.Dispose() }
    if ($archiveStream) { $archiveStream.Dispose() }
    if ($identityStream) { $identityStream.Dispose() }
    if ([IO.Directory]::Exists($work)) {
        foreach ($name in 'decrypted.archive', 'native.dump', 'restore.sql', 'guarded.sql') {
            [IO.File]::Delete((Join-Path $work $name))
        }
        [IO.Directory]::Delete($work)
    }
}
