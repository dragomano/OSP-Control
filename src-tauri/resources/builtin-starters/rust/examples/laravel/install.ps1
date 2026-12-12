$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot

function Invoke-Tool($Executable, [string[]]$Arguments) {
    & $Executable @Arguments
    if ($LASTEXITCODE -ne 0) {
        throw "$([IO.Path]::GetFileName($Executable)) exited with code $LASTEXITCODE."
    }
}

function Set-DotEnv($Path, $Values) {
    $content = [IO.File]::ReadAllText((Join-Path $PWD $Path)).TrimEnd()
    foreach ($entry in $Values.GetEnumerator()) {
        $pattern = '(?m)^' + [regex]::Escape($entry.Key) + '=[^\r\n]*'
        $line = "$($entry.Key)=$($entry.Value)"
        if ([regex]::IsMatch($content, $pattern)) {
            $content = [regex]::Replace($content, $pattern, { param($match) $line })
        } else {
            $content += "`r`n$line"
        }
    }
    [IO.File]::WriteAllText((Join-Path $PWD $Path), "$content`r`n", [Text.UTF8Encoding]::new($false))
}

$laravel = $env:OSP_EXAMPLE_TOOL_BINARY
if (!$laravel) { $laravel = Join-Path $env:USERPROFILE '.laravel\bin\laravel.exe' }
if (!(Test-Path -LiteralPath $laravel -PathType Leaf)) {
    $command = Get-Command laravel.exe -CommandType Application -ErrorAction SilentlyContinue
    if (!$command) { throw 'Install Laravel CLI for Windows from laravel.com and retry.' }
    $laravel = $command.Source
}
$version = & $laravel --version
if ($LASTEXITCODE -ne 0 -or $version -notmatch '^Laravel CLI\b') {
    throw 'Install Laravel CLI for Windows from laravel.com and retry.'
}
Write-Output $version

# Only package driver aliases may be used in source substitutions.
$engine = $env:OSP_EXAMPLE_DB_ENGINE
$dbName = $env:OSP_EXAMPLE_DB_NAME
$password = [string]$env:OSP_EXAMPLE_DB_PASSWORD
$user = [string]$env:OSP_EXAMPLE_DB_USER
$dbHost = $env:OSP_EXAMPLE_DB_HOST
$dbPort = $env:OSP_EXAMPLE_DB_PORT
Remove-Item Env:OSP_EXAMPLE_DB_PASSWORD -ErrorAction SilentlyContinue
if (!$engine) {
    $engine = 'sqlite'
    $dbName = 'database'
}
if ($dbName -notmatch '^[a-zA-Z_][a-zA-Z0-9_]{0,62}$') {
    throw 'Invalid database name.'
}

function Invoke-Migrations($DatabaseUrl) {
    # Native stderr is an ErrorRecord in Windows PowerShell when it is piped.
    $ErrorActionPreference = 'Continue'
    $encoded = [Uri]::EscapeDataString($password)
    & $laravel migrate 2>&1 | ForEach-Object {
        $line = $_.ToString().Replace($DatabaseUrl, '[database URL]')
        if ($password) { $line = $line.Replace($encoded, '***').Replace($password, '***') }
        Write-Output $line
    }
    if ($LASTEXITCODE -ne 0) { throw 'Laravel database migrations failed.' }
}

Invoke-Tool $laravel @('new', $env:OSP_EXAMPLE_DIRECTORY, '--rust')
Set-Location -LiteralPath $env:OSP_EXAMPLE_DIRECTORY

$scheme = switch -Exact ($engine) {
    'sqlite' { 'sqlite' }
    'postgresql' { 'postgres' }
    'mysql' { 'mysql' }
    'mariadb' { 'mariadb' }
    default { throw 'Unsupported database engine.' }
}
$driver = if ($scheme -eq 'mariadb') { 'mysql' } else { $scheme }

if ($scheme -eq 'sqlite') {
    New-Item -ItemType Directory -Force -Path 'storage/app' | Out-Null
    $databaseUrl = "sqlite://storage/app/${dbName}.sqlite?mode=rwc"
    $exampleUrl = $databaseUrl
} else {
    $hostPart = if ($dbHost.Contains(':')) { "[$dbHost]" } else { $dbHost }
    $endpoint = "${hostPart}:${dbPort}/$dbName"
    $auth = '{0}:{1}' -f [Uri]::EscapeDataString($user), [Uri]::EscapeDataString($password)
    $databaseUrl = "${scheme}://${auth}@$endpoint"
    $exampleUrl = "${scheme}://user:password@$endpoint"
}
$manifest = Join-Path $PWD 'Cargo.toml'
$cargo = [IO.File]::ReadAllText($manifest)
if (!$cargo.Contains('database-postgres')) { throw 'The generated Cargo.toml has no database-postgres feature.' }
[IO.File]::WriteAllText($manifest, $cargo.Replace('database-postgres', "database-$driver"))
$env:CARGO_TARGET_DIR = Join-Path $PSScriptRoot 'target'

$settings = [ordered]@{
    APP_URL = $env:OSP_EXAMPLE_URL
    SERVER_HOST = '127.0.0.1'
    SERVER_PORT = $env:OSP_EXAMPLE_PORT
    DB_CONNECTION = $scheme
    DATABASE_URL = $databaseUrl
}
Set-DotEnv '.env' $settings
$settings.DATABASE_URL = $exampleUrl
Set-DotEnv '.env.example' $settings

Invoke-Migrations $databaseUrl
Invoke-Tool npm.cmd @('run', 'build')
Invoke-Tool cargo.exe @('build', '--bin', $env:OSP_EXAMPLE_DIRECTORY)
$binary = Join-Path $env:CARGO_TARGET_DIR "debug/$($env:OSP_EXAMPLE_DIRECTORY).exe"
Copy-Item -LiteralPath $binary -Destination $env:OSP_EXAMPLE_BINARY
