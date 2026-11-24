param(
    [ValidateSet('none', 'codex', 'pi', 'both')]
    [string]$Agents = 'none',
    [string]$Distribution,
    [switch]$InstallDeps
)

$ErrorActionPreference = 'Stop'
$wsl = Get-Command wsl.exe -ErrorAction SilentlyContinue
if (-not $wsl) {
    throw 'Install WSL and a Linux distribution first. See https://learn.microsoft.com/windows/wsl/install.'
}

$wslArguments = @()
if ($Distribution) {
    $wslArguments += @('--distribution', $Distribution)
}
$wslArguments += @('--cd', $PSScriptRoot, '--exec', 'bash', './install.sh', '--agents', $Agents)
if ($InstallDeps) {
    $wslArguments += '--install-deps'
}
& $wsl.Source @wslArguments
if ($LASTEXITCODE -ne 0) {
    exit $LASTEXITCODE
}
