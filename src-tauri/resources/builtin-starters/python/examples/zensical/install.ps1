$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot

function Invoke-Tool($Executable, [string[]]$Arguments) {
    & $Executable @Arguments
    if ($LASTEXITCODE -ne 0) {
        throw "$([IO.Path]::GetFileName($Executable)) exited with code $LASTEXITCODE."
    }
}

$env:PYTHONHOME = $null
$env:PYTHONPATH = $null
$env:PIP_CONFIG_FILE = 'NUL'
$environment = $env:OSP_EXAMPLE_ENVIRONMENT
Invoke-Tool 'python.exe' @('-I', '-m', 'venv', $environment)
$python = Join-Path $environment 'Scripts/python.exe'
$zensical = Join-Path $environment 'Scripts/zensical.exe'
$requirement = 'zensical>=0.1.7,<0.2'
Invoke-Tool $python @('-I', '-m', 'pip', '--isolated', '--require-virtualenv', 'install', $requirement)
Invoke-Tool $zensical @('new', $env:OSP_EXAMPLE_DIRECTORY)
Set-Location -LiteralPath $env:OSP_EXAMPLE_DIRECTORY
Set-Content -LiteralPath 'requirements.txt' -Encoding ASCII -Value $requirement
Invoke-Tool $zensical @('build')
