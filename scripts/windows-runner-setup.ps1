# Turn this Windows PC into a GitHub Actions runner for lei-q/Loop, so the Windows jobs of CI and
# Release run here instead of on GitHub's hosted runners (which cost Actions minutes / get refused
# while the account's billing is blocked).
#
# Run once, in an ADMINISTRATOR PowerShell on the Windows PC (e.g. over Remote Desktop):
#
#   Set-ExecutionPolicy -Scope Process Bypass -Force
#   .\windows-runner-setup.ps1 -Token <registration token>
#
# The token comes from the Mac (valid for 1 hour, single use):
#
#   gh api -X POST repos/lei-q/Loop/actions/runners/registration-token --jq .token
#
# What it does (each step is skipped when already done, so it is safe to run again):
#   1. installs Git, Visual Studio Build Tools (C++ x64 + ARM64) and Rust (rustup) with winget
#   2. adds the two Windows Rust targets
#   3. downloads the GitHub runner into C:\actions-runner and registers it with the labels
#      "loop-win" (+ the automatic self-hosted, Windows, X64) as a Windows service that runs as the
#      current user (Rust lives in that user's profile; the service account must be able to see it)
#
# Afterwards, on the Mac:   gh variable set LOOP_RUNNERS -R lei-q/Loop --body "mac,win"
# (or "win" alone to keep the Mac jobs on GitHub's hosted runners).

[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$Token,
  [string]$Repo = 'lei-q/Loop',
  [string]$Name = 'loop-win',
  [string]$Dir = 'C:\actions-runner',
  # Account the service runs as. Default: whoever runs this script. Asked for its password.
  [string]$LogonAccount = "$env:USERDOMAIN\$env:USERNAME"
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'   # Invoke-WebRequest is much faster without the progress bar

function Step($msg) { Write-Host "`n== $msg" -ForegroundColor Cyan }

if (-not ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole(
    [Security.Principal.WindowsBuiltInRole]::Administrator)) {
  throw 'Run this in an elevated (Administrator) PowerShell.'
}

# ---- 1. build tools ---------------------------------------------------------------------------
Step 'Build tools'
if (-not (Get-Command winget -ErrorAction SilentlyContinue)) {
  throw 'winget is missing. Install "App Installer" from the Microsoft Store (or update Windows), then run this again.'
}
function Install-Winget($id, $extra = @()) {
  $installed = winget list --id $id --exact --accept-source-agreements 2>$null | Select-String -SimpleMatch $id
  if ($installed) { Write-Host "$id already installed"; return }
  winget install --id $id --exact --silent --accept-package-agreements --accept-source-agreements @extra
  # 0 = ok; -1978335189 = no applicable update / already installed
  if ($LASTEXITCODE -ne 0 -and $LASTEXITCODE -ne -1978335189) { throw "winget install $id failed ($LASTEXITCODE)" }
}
Install-Winget 'Git.Git'
Install-Winget 'Rustlang.Rustup'
# C++ toolchain for x86_64 and aarch64 (the Windows arm64 installer is cross-compiled) + Windows SDK.
$vsOverride = '--quiet --wait --norestart --nocache ' +
  '--add Microsoft.VisualStudio.Workload.VCTools --includeRecommended ' +
  '--add Microsoft.VisualStudio.Component.VC.Tools.ARM64'
Install-Winget 'Microsoft.VisualStudio.2022.BuildTools' @('--override', $vsOverride)
# clang for the ARM64 build: ring (rustls) has no MSVC ARM64 assembler path and its build script
# looks for clang, so the arm64 installer fails with "failed to find tool clang: program not found".
Install-Winget 'LLVM.LLVM'

# winget changed PATH for new processes only: pick the changes up here.
$env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')

# ---- 2. rust targets --------------------------------------------------------------------------
Step 'Rust targets'
$cargoBin = Join-Path $env:USERPROFILE '.cargo\bin'
if (Test-Path $cargoBin) { $env:Path += ";$cargoBin" }
if (-not (Get-Command rustup -ErrorAction SilentlyContinue)) { throw 'rustup not found after install: open a new PowerShell and run this again.' }
rustup default stable
rustup target add x86_64-pc-windows-msvc aarch64-pc-windows-msvc

# ---- 3. the runner ----------------------------------------------------------------------------
Step "GitHub runner in $Dir"
$arch = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { 'arm64' } else { 'x64' }
if (-not (Test-Path (Join-Path $Dir 'config.cmd'))) {
  $rel = Invoke-RestMethod 'https://api.github.com/repos/actions/runner/releases/latest' -Headers @{ 'User-Agent' = 'loop-setup' }
  $asset = $rel.assets | Where-Object { $_.name -like "actions-runner-win-$arch-*.zip" } | Select-Object -First 1
  if (-not $asset) { throw "no runner package for win-$arch in release $($rel.tag_name)" }
  New-Item -ItemType Directory -Force $Dir | Out-Null
  $zip = Join-Path $env:TEMP $asset.name
  Write-Host "downloading $($asset.name)"
  Invoke-WebRequest $asset.browser_download_url -OutFile $zip
  Expand-Archive $zip -DestinationPath $Dir -Force
  Remove-Item $zip
}

Set-Location $Dir
if (Test-Path (Join-Path $Dir '.runner')) {
  Write-Host 'already registered (delete C:\actions-runner or run "config.cmd remove" to register again)'
} else {
  $pw = Read-Host -AsSecureString "Windows password of $LogonAccount (the runner service logs on as this account)"
  $plain = [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($pw))
  .\config.cmd --unattended --url "https://github.com/$Repo" --token $Token --name $Name `
    --labels 'loop-win' --replace --runasservice `
    --windowslogonaccount $LogonAccount --windowslogonpassword $plain
  if ($LASTEXITCODE -ne 0) { throw "config.cmd failed ($LASTEXITCODE)" }
}

# System32\bash.exe (WSL launcher) must not shadow Git's bash for `shell: bash` steps. The runner takes
# its PATH from .path (written by config.cmd): put Git's bin first, then restart the service.
$gitBin = Join-Path (Split-Path (Split-Path (Get-Command git).Source -Parent) -Parent) 'bin'
$pathFile = Join-Path $Dir '.path'
if ((Test-Path $pathFile) -and (Test-Path $gitBin)) {
  $cur = (Get-Content $pathFile -Raw).Trim()
  if (-not $cur.StartsWith($gitBin, [StringComparison]::OrdinalIgnoreCase)) {
    Set-Content -Path $pathFile -Value "$gitBin;$cur" -NoNewline -Encoding ASCII
    Get-Service 'actions.runner.*' | Restart-Service
  }
}

Step 'Service'
Get-Service 'actions.runner.*' | Format-Table Name, Status -AutoSize
Write-Host "`nDone. On the Mac check that it shows as online:"
Write-Host ("  gh api repos/$Repo/actions/runners --jq '.runners[] | [.name, .status] | @tsv'")
