$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$architecture = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
$platform = switch ($architecture) {
    'AMD64' { 'x86_64-pc-windows-msvc' }
    'ARM64' { 'aarch64-pc-windows-msvc' }
    default { throw 'Laravel CLI requires Windows x64 or ARM64.' }
}
$repo = 'https://github.com/laravel/cli-releases/releases'
$latest = Invoke-WebRequest -UseBasicParsing -Uri "$repo/latest" -Method Head -TimeoutSec 30
if ($latest.BaseResponse.ResponseUri.AbsoluteUri -notmatch ('^' + [regex]::Escape($repo) + '/tag/(v\d+\.\d+\.\d+)$')) {
    throw 'The Laravel CLI release URL is invalid.'
}
$tag = $Matches[1]
$file = "laravel-cli-$platform.zip"
$url = "$repo/download/$tag/$file"
$checksum = Join-Path $PSScriptRoot 'download.sha256'
Invoke-WebRequest -UseBasicParsing -Uri "$url.sha256" -OutFile $checksum -TimeoutSec 30
$checksumText = [IO.File]::ReadAllText($checksum).Trim()
if ($checksumText -notmatch ('^([a-f0-9]{64})(?:\s+\*?' + [regex]::Escape($file) + ')?$')) {
    throw 'The Laravel release has no valid Windows archive checksum.'
}
$expectedHash = $Matches[1]
Write-Output "Downloading Laravel CLI $tag."
$archive = Join-Path $PSScriptRoot 'download.zip'
Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $archive -TimeoutSec 120
if ((Get-Item -LiteralPath $archive).Length -gt 67108864 -or
    (Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ine $expectedHash) {
    throw 'The Laravel CLI archive checksum does not match the release.'
}

$homeDir = Join-Path $env:USERPROFILE '.laravel'
$bin = Join-Path $homeDir 'bin'
$destination = Join-Path $bin 'laravel.exe'
foreach ($path in $homeDir, $bin, $destination) {
    $item = Get-Item -LiteralPath $path -Force -ErrorAction SilentlyContinue
    if ($item -and ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw 'The Laravel CLI installation path contains a symbolic link or junction.'
    }
}
New-Item -ItemType Directory -Path $bin -Force | Out-Null
$pending = Join-Path $bin ("laravel-" + [Guid]::NewGuid().ToString('N') + '.exe')
$backup = "$pending.previous"
Add-Type -AssemblyName System.IO.Compression.FileSystem
try {
    $zip = [IO.Compression.ZipFile]::OpenRead($archive)
    try {
        $entries = @($zip.Entries | Where-Object Name -ceq 'laravel.exe')
        if ($entries.Count -ne 1 -or $entries[0].Length -le 0 -or $entries[0].Length -gt 134217728) {
            throw 'The Laravel CLI archive has an unexpected executable.'
        }
        [IO.Compression.ZipFileExtensions]::ExtractToFile($entries[0], $pending)
    } finally {
        $zip.Dispose()
    }
    $version = & $pending --version
    if ($LASTEXITCODE -ne 0 -or $version -ne "Laravel CLI $($tag.Substring(1))") {
        throw 'The downloaded executable did not report the expected Laravel CLI version.'
    }
    if ([IO.File]::Exists($destination)) {
        [IO.File]::Replace($pending, $destination, $backup)
    } else {
        [IO.File]::Move($pending, $destination)
    }
    Write-Output $version
} finally {
    if ([IO.File]::Exists($pending)) { [IO.File]::Delete($pending) }
    if ([IO.File]::Exists($destination) -and [IO.File]::Exists($backup)) { [IO.File]::Delete($backup) }
}
