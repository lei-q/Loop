<#
.SYNOPSIS
  在 Windows 上构建 Loop 的安装包，发布到 GitHub（lei-q/loop-releases）和 Gitee（callfans/loop-releases）。

.DESCRIPTION
  用法（在源码根目录，已经 git pull 到要发的 tag）：
      scripts\release-windows.cmd -Tag v0.1.11
  不带 -Tag：取 HEAD 上的 tag，没有就取最新的 tag。

  做的事：检查环境 → 构建模型进程 → 构建并签名 Windows 安装包 → 上传 GitHub 发行版 → 合并
  latest.json（保留 macOS 条目）→ 同步到 Gitee。macOS 的安装包不受影响。
  建议先让 Mac 发完这个版本（CI 跑完、gitee-sync 跑完），再跑本脚本；反过来的话，Mac 那边之后
  发布时会重写 latest.json，需要再跑一次本脚本（加 -SkipBuild）把 Windows 条目补回去。

  需要的东西（详见 doc/RELEASE.md「在 Windows 上发版」）：
    · Git、Node 20+、Rust（msvc）、Visual Studio 生成工具（含「使用 C++ 的桌面开发」）
    · pnpm、bun 缺了会自动用 npm 装
    · 更新签名私钥：%USERPROFILE%\.loop-keys\updater.key（从 Mac 的 ~/.loop-keys 拷来，不要提交）
    · GitHub：gh auth login，或环境变量 GH_TOKEN（对 lei-q/loop-releases 有 Contents 写权限）
    · Gitee：环境变量 LOOP_GITEE_TOKEN（私人令牌，projects 权限）
    以上环境变量也可以写在源码根目录的 .env（不会提交）：LOOP_GITEE_TOKEN=…  GH_TOKEN=…

.PARAMETER Tag      要发的版本，如 v0.1.11
.PARAMETER Arch     x64（默认）、arm64，可以两个都要：-Arch x64,arm64（arm64 需要装 VS 的 ARM64 生成工具）
.PARAMETER KeyFile  更新签名私钥的路径，默认 %USERPROFILE%\.loop-keys\updater.key
.PARAMETER SkipBuild  不构建，直接用上次放在 %USERPROFILE%\loop-release\<tag> 的文件上传
.PARAMETER NoGitHub   不上传 GitHub
.PARAMETER NoGitee    不同步 Gitee
.PARAMETER Mirror     国内网络：npm 走 npmmirror，rustup 走 rsproxy
#>
[CmdletBinding()]
param(
  [string]$Tag,
  [ValidateSet('x64', 'arm64')][string[]]$Arch = @('x64'),
  [string]$KeyFile,
  [switch]$SkipBuild,
  [switch]$NoGitHub,
  [switch]$NoGitee,
  [switch]$Mirror
)

$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [Text.Encoding]::UTF8 } catch { }
$OutputEncoding = [Text.Encoding]::UTF8
try { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 } catch { }

$Root = Split-Path -Parent $PSScriptRoot
Set-Location $Root
$Repo = 'lei-q/loop-releases'
$Utf8 = New-Object Text.UTF8Encoding $false
$Clock = [Diagnostics.Stopwatch]::StartNew()

function Say([string]$m) { Write-Host ""; Write-Host "==> $m" -ForegroundColor Cyan }
function Ok([string]$m) { Write-Host "  [ok] $m" -ForegroundColor Green }
function Note([string]$m) { Write-Host "  [!]  $m" -ForegroundColor Yellow }
function Have([string]$n) { return [bool](Get-Command $n -ErrorAction SilentlyContinue) }

# 运行原生命令，失败就停（输出直接显示）。
function Exec {
  $f = $args[0]
  $rest = @($args | Select-Object -Skip 1)
  & $f @rest
  if ($LASTEXITCODE -ne 0) { throw "命令失败（退出码 $LASTEXITCODE）：$f $($rest -join ' ')" }
}

# 运行原生命令并取回输出；不因为 stderr 或非 0 退出码而报错，退出码放在 $script:Code。
function Cap {
  $f = $args[0]
  $rest = @($args | Select-Object -Skip 1)
  $old = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try { $o = & $f @rest 2>$null; $script:Code = $LASTEXITCODE } finally { $ErrorActionPreference = $old }
  if ($null -eq $o) { return '' }
  return (($o | ForEach-Object { [string]$_ }) -join "`n").Trim()
}

# 以子进程运行并显式设置环境变量。PowerShell 里把环境变量设成空串等于删除它，而 Tauri 签名要的
# TAURI_SIGNING_PRIVATE_KEY_PASSWORD 恰好是「存在但为空」，所以只能这样启动。
function Run-With-Env([string]$file, [string]$argLine, [hashtable]$envMap) {
  $psi = New-Object Diagnostics.ProcessStartInfo
  $psi.FileName = $file
  $psi.Arguments = $argLine
  $psi.WorkingDirectory = $Root
  $psi.UseShellExecute = $false
  foreach ($k in $envMap.Keys) { $psi.EnvironmentVariables[$k] = [string]$envMap[$k] }
  $p = [Diagnostics.Process]::Start($psi)
  $p.WaitForExit()
  return $p.ExitCode
}

function Retry([string]$what, [scriptblock]$sb) {
  for ($i = 1; $i -le 3; $i++) {
    & $sb
    if ($LASTEXITCODE -eq 0) { return }
    Note "$what 失败（第 $i 次），$($i * 10) 秒后重试"
    Start-Sleep -Seconds ($i * 10)
  }
  throw "$what 失败"
}

# 源码根目录的 .env：只读这几项，且不覆盖已有的环境变量。值不会被打印。
function Import-DotEnv {
  $p = Join-Path $Root '.env'
  if (-not (Test-Path -LiteralPath $p)) { return }
  foreach ($line in (Get-Content -LiteralPath $p -Encoding UTF8)) {
    if ($line -match '^\s*(LOOP_GITEE_TOKEN|GH_TOKEN|TAURI_SIGNING_PRIVATE_KEY|TAURI_SIGNING_PRIVATE_KEY_PASSWORD)\s*=\s*(.*?)\s*$') {
      $k = $Matches[1]
      $v = $Matches[2].Trim('"').Trim("'")
      if ($v -and -not [Environment]::GetEnvironmentVariable($k)) { [Environment]::SetEnvironmentVariable($k, $v, 'Process') }
    }
  }
}

# agent 编出的程序能不能回答一次 JSON-RPC（和 scripts/build-agent.sh 一样的检查）。
function Test-Agent([string]$exe) {
  $psi = New-Object Diagnostics.ProcessStartInfo
  $psi.FileName = (Resolve-Path $exe).Path
  $psi.UseShellExecute = $false
  $psi.RedirectStandardInput = $true
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $p = [Diagnostics.Process]::Start($psi)
  $p.StandardInput.WriteLine('{"jsonrpc":"2.0","id":1,"method":"smoke"}')
  $p.StandardInput.Close()
  if (-not $p.WaitForExit(30000)) { try { $p.Kill() } catch { } return $false }
  return ($p.StandardOutput.ReadToEnd() -match '"jsonrpc"')
}

# GitHub 上这个 tag 的发行版（公开仓库，不需要登录）；没有则返回 $null。
function Get-RemoteRelease([string]$tag) {
  try {
    return Invoke-RestMethod -UseBasicParsing -Uri "https://api.github.com/repos/$Repo/releases/tags/$tag" -Headers @{ 'User-Agent' = 'loop-release' }
  } catch {
    if ($_.Exception.Response -and [int]$_.Exception.Response.StatusCode -eq 404) { return $null }
    throw
  }
}

try {
  Import-DotEnv
  if ($Mirror) {
    $env:npm_config_registry = 'https://registry.npmmirror.com'
    $env:BUN_CONFIG_REGISTRY = 'https://registry.npmmirror.com'
    $env:RUSTUP_DIST_SERVER = 'https://rsproxy.cn'
    $env:RUSTUP_UPDATE_ROOT = 'https://rsproxy.cn/rustup'
  }

  # ---- 版本
  Say '确定版本'
  if (-not (Have git)) { throw '没有 git。装 Git for Windows：winget install Git.Git' }
  [void](Cap git fetch --tags --quiet)
  if (-not $Tag) {
    $Tag = (Cap git describe --tags --exact-match HEAD) -split "`n" | Select-Object -First 1
    if (-not $Tag) { $Tag = (Cap git tag --sort=-v:refname) -split "`n" | Select-Object -First 1 }
  }
  if (-not $Tag) { throw '找不到 tag。先 git fetch --tags，或用 -Tag v0.1.11 指定。' }
  if ($Tag -notmatch '^v\d+\.\d+\.\d+') { throw "tag 的格式应该是 v0.1.11，收到 $Tag" }
  $want = Cap git rev-parse "$Tag^{commit}"
  if ($script:Code -ne 0 -or -not $want) { throw "本地没有 tag $Tag。先 git fetch --tags。" }
  $head = Cap git rev-parse HEAD
  if ($head -ne $want) {
    if (Cap git status --porcelain --untracked-files=no) { throw "当前提交不是 $Tag，而且有未提交的改动。先处理掉，或 git checkout $Tag。" }
    Exec git checkout --quiet --detach $Tag
    Note "已切换到 $Tag"
  }
  $Ver = $Tag.Substring(1)
  $Out = Join-Path $env:USERPROFILE "loop-release\$Tag"
  New-Item -ItemType Directory -Force -Path $Out | Out-Null
  Ok "Loop $Ver（提交 $($want.Substring(0, 7))），文件放在 $Out"

  # ---- 环境
  Say '检查环境'
  $Triples = @{ x64 = 'x86_64-pc-windows-msvc'; arm64 = 'aarch64-pc-windows-msvc' }
  $Info = @{
    x64   = @{ Bun = 'bun-windows-x64';   Bundles = 'nsis,msi'; Upd = 'Loop_windows-x86_64-setup.exe';  Setup = "Loop_${Ver}_windows_x64-setup.exe";   Msi = "Loop_${Ver}_windows_x64.msi" }
    arm64 = @{ Bun = 'bun-windows-arm64'; Bundles = 'nsis';     Upd = 'Loop_windows-aarch64-setup.exe'; Setup = "Loop_${Ver}_windows_arm64-setup.exe"; Msi = $null }
  }
  $Arch = @($Arch | Select-Object -Unique)

  if (-not $SkipBuild) {
    if (-not (Have node)) { throw '没有 Node。装 Node 24：winget install OpenJS.NodeJS' }
    if ([int]((Cap node -v) -replace '^v(\d+)\..*$', '$1') -lt 20) { throw "Node 太旧（$(Cap node -v)），需要 20 以上。" }
    if (-not (Have pnpm)) { Note '没有 pnpm，用 npm 安装 10.12.4'; Exec npm install -g pnpm@10.12.4 }
    if (-not (Have pnpm)) { throw 'pnpm 装好了但找不到。关掉终端重新打开再试。' }
    if (-not (Have bun)) { Note '没有 bun，用 npm 安装 1.4.4'; Exec npm install -g bun@1.4.4 }
    if (-not (Have bun)) { throw 'bun 装好了但找不到。关掉终端重新打开再试。' }
    $bunVer = Cap bun --version
    if ($Arch -contains 'arm64' -and [version]($bunVer -replace '[^\d.].*$', '') -lt [version]'1.4.0') { throw "编 arm64 需要 bun 1.4 以上，当前 $bunVer。npm install -g bun@1.4.4" }
    if (-not (Have rustup) -or -not (Have cargo)) { throw '没有 Rust。装 rustup：winget install Rustlang.Rustup' }
    $hostTriple = ((Cap rustc -vV) -split "`n" | Where-Object { $_ -like 'host:*' }) -replace '^host:\s*', ''
    if ($hostTriple -notlike '*-pc-windows-msvc') { throw "Rust 的默认工具链是 $hostTriple，需要 msvc 版：rustup default stable-x86_64-pc-windows-msvc" }
    $vw = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
    $need = @{ x64 = 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64'; arm64 = 'Microsoft.VisualStudio.Component.VC.Tools.ARM64' }
    foreach ($a in $Arch) {
      $found = ''
      if (Test-Path $vw) { $found = Cap $vw -products '*' -latest -requires $need[$a] -property installationPath }
      if (-not $found) { throw "没有找到 Visual Studio 生成工具的 $a 组件（$($need[$a])）。装「Visual Studio 生成工具」，勾选「使用 C++ 的桌面开发」$(if ($a -eq 'arm64') { '，并在单个组件里加「MSVC ARM64 生成工具」' })。" }
      Exec rustup target add $Triples[$a]
    }
    Ok "node $(Cap node -v)，pnpm $(Cap pnpm -v)，bun $bunVer，$(Cap rustc -V)"

    # 更新签名私钥：环境变量里给的（路径或内容），否则 -KeyFile，否则默认位置。
    $Key = $env:TAURI_SIGNING_PRIVATE_KEY
    if (-not $Key) {
      if (-not $KeyFile) { $KeyFile = Join-Path $env:USERPROFILE '.loop-keys\updater.key' }
      if (-not (Test-Path -LiteralPath $KeyFile)) { throw "找不到更新签名私钥 $KeyFile。从 Mac 的 ~/.loop-keys/updater.key 拷过来（或用 -KeyFile 指定路径）。没有它构建不出能自动更新的安装包。" }
      $Key = (Get-Content -Raw -LiteralPath $KeyFile).Trim()
      $pub = "$KeyFile.pub"
      if (Test-Path -LiteralPath $pub) {
        $a1 = ((Get-Content -Raw -LiteralPath $pub) -replace '\s', '')
        $a2 = ((Get-Content -Raw -LiteralPath (Join-Path $Root 'src-tauri\updater.pub')) -replace '\s', '')
        if ($a1 -ne $a2) { throw "私钥 $KeyFile 和源码里的公钥（src-tauri\updater.pub）不是一对：用它签的更新包，已安装的 Loop 会拒绝。" }
      }
    }
    $KeyPassword = if ($null -ne $env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD) { $env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD } else { '' }
    Ok '更新签名私钥'
  }
  if (-not $NoGitHub) {
    if (-not (Have gh)) { throw '没有 GitHub CLI。装：winget install GitHub.cli，然后 gh auth login（或设置 GH_TOKEN）。' }
    if (-not $env:GH_TOKEN) {
      [void](Cap gh auth status)
      if ($script:Code -ne 0) { throw '还没登录 GitHub。运行 gh auth login，或设置环境变量 GH_TOKEN。' }
    }
    Ok 'GitHub 已登录'
  }
  if (-not $NoGitee) {
    if (-not $env:LOOP_GITEE_TOKEN) { throw '没有 LOOP_GITEE_TOKEN。设置环境变量，或写进源码根目录的 .env。' }
    if (-not (Have node)) { throw '同步 Gitee 需要 Node。' }
    Ok 'Gitee 令牌'
  }

  # ---- 构建
  if ($SkipBuild) {
    Say '跳过构建，使用已有的文件'
  } else {
    Say '安装前端依赖'
    Exec pnpm install --frozen-lockfile

    Say '构建模型进程（loop-agent）'
    New-Item -ItemType Directory -Force -Path (Join-Path $Root 'src-tauri\binaries') | Out-Null
    foreach ($a in $Arch) {
      $triple = $Triples[$a]
      $agentExe = "src-tauri\binaries\loop-agent-$triple.exe"
      Push-Location (Join-Path $Root 'agent')
      try {
        Exec bun install --frozen-lockfile
        Exec bun build src/main.ts --compile "--target=$($Info[$a].Bun)" --outfile "..\$agentExe"
      } finally { Pop-Location }
      if ($triple -eq $hostTriple) {
        if (-not (Test-Agent $agentExe)) { throw "$agentExe 能启动但不回答 JSON-RPC，不能打进安装包。" }
        Ok "$agentExe 能回答 JSON-RPC"
      } else {
        Note "$agentExe 是交叉编译的，这台机器上跑不了，跳过自检"
      }
    }

    Say '构建并签名安装包（第一次要编译 Rust，可能要 20–40 分钟）'
    $cfg = Join-Path $env:TEMP "loop-tauri-$Ver.json"
    [IO.File]::WriteAllText($cfg, ('{"version":"' + $Ver + '"}'), $Utf8)
    $tauriJs = Join-Path $Root 'node_modules\@tauri-apps\cli\tauri.js'
    if (-not (Test-Path $tauriJs)) { throw "找不到 $tauriJs（pnpm install 没装好？）" }
    $nodeExe = (Get-Command node).Source
    foreach ($a in $Arch) {
      $triple = $Triples[$a]
      $t = $Info[$a]
      Remove-Item -Recurse -Force (Join-Path $Root "target\$triple\release\bundle") -ErrorAction SilentlyContinue
      Write-Host "  -- $triple"
      $line = "`"$tauriJs`" build --target $triple --bundles $($t.Bundles) --config `"$cfg`" --ci"
      $code = Run-With-Env $nodeExe $line @{ TAURI_SIGNING_PRIVATE_KEY = $Key; TAURI_SIGNING_PRIVATE_KEY_PASSWORD = $KeyPassword }
      if ($code -ne 0) { throw "tauri build（$triple）失败，退出码 $code。上面的输出里找第一个 error。" }

      $bundle = Join-Path $Root "target\$triple\release\bundle"
      $setup = Get-ChildItem (Join-Path $bundle 'nsis\*.exe') -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending | Select-Object -First 1
      if (-not $setup) { throw "没有生成 NSIS 安装包（$bundle\nsis）" }
      if (-not (Test-Path "$($setup.FullName).sig")) { throw "安装包没有签名文件 $($setup.Name).sig（私钥或密码不对？）" }
      Copy-Item -Force $setup.FullName (Join-Path $Out $t.Setup)
      Copy-Item -Force $setup.FullName (Join-Path $Out $t.Upd)
      Copy-Item -Force "$($setup.FullName).sig" (Join-Path $Out "$($t.Upd).sig")
      if ($t.Msi) {
        $msi = Get-ChildItem (Join-Path $bundle 'msi\*.msi') -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending | Select-Object -First 1
        if (-not $msi) { throw "没有生成 MSI（$bundle\msi）。WiX 要从 GitHub 下载，并且 Windows 要开着 VBScript 功能。" }
        Copy-Item -Force $msi.FullName (Join-Path $Out $t.Msi)
      }
      Ok "$($t.Setup)"
    }
    Remove-Item -Force $cfg -ErrorAction SilentlyContinue
  }

  # 要上传的 Windows 文件
  $Files = @(Get-ChildItem -LiteralPath $Out -File | Where-Object { $_.Name -like '*windows*' } | Sort-Object Name)
  foreach ($a in $Arch) {
    foreach ($n in @($Info[$a].Setup, $Info[$a].Upd, "$($Info[$a].Upd).sig")) {
      if (-not (Test-Path -LiteralPath (Join-Path $Out $n))) { throw "缺少 $Out\$n" }
    }
  }
  $Files | ForEach-Object { Write-Host ("    {0,-44} {1,8:N1} MB" -f $_.Name, ($_.Length / 1MB)) }

  # ---- 发行说明和 latest.json
  Say '发行说明和 latest.json'
  $remote = Get-RemoteRelease $Tag
  $tagMsg = Cap git tag -l '--format=%(contents)' $Tag
  $tagMsg = (($tagMsg -replace '(?s)-----BEGIN PGP.*$', '') -split "`n" | Where-Object { $_ -notmatch '只有\s*[Mm]ac' }) -join "`n"
  $tagMsg = $tagMsg.Trim()

  $rowX64 = '| Windows 10/11（x64） | `Loop_*_windows_x64-setup.exe`（或 `.msi`） |'
  $rowArm = '| Windows 11（ARM） | `Loop_*_windows_arm64-setup.exe` |'
  $rows = @()
  if ($Files.Name -like '*_windows_x64-setup.exe') { $rows += $rowX64 }
  if ($Files.Name -like '*_windows_arm64-setup.exe') { $rows += $rowArm }

  $lines = New-Object 'System.Collections.Generic.List[string]'
  if ($remote -and $remote.body -and $remote.body -match '\|\s*系统\s*\|') {
    # 已经有这个版本的发行版（Mac 先发的）：保留原文，补上 Windows 的行，去掉「只有 macOS」。
    foreach ($l in ($remote.body -split "\r?\n")) { if ($l -notmatch '只有\s*[Mm]ac') { $lines.Add($l) } }
    $last = -1
    for ($i = 0; $i -lt $lines.Count; $i++) { if ($lines[$i].StartsWith('|')) { $last = $i } }
    foreach ($r in $rows) {
      $key = if ($r -eq $rowX64) { 'windows_x64' } else { 'windows_arm64' }
      if (-not ($lines -match $key)) { $last++; $lines.Insert($last, $r) }
    }
  } else {
    if ($tagMsg) { $lines.Add($tagMsg); $lines.Add('') }
    $lines.Add('| 系统 | 文件 |'); $lines.Add('|---|---|')
    foreach ($r in $rows) { $lines.Add($r) }
    $lines.Add('')
    $lines.Add('已安装 Loop 的电脑会自动收到这次更新，不用重新下载。')
    $lines.Add('未签名的版本：mac 首次打开请右键 →「打开」；Windows 若提示「已保护你的电脑」，点「更多信息 → 仍要运行」。')
  }
  $Notes = Join-Path $Out 'notes.md'
  [IO.File]::WriteAllText($Notes, (($lines -join "`n") + "`n"), $Utf8)

  # 已发布的 latest.json（有 macOS 的条目）→ 并入 Windows 的。
  $old = Join-Path $Out 'latest.remote.json'
  Remove-Item -Force $old -ErrorAction SilentlyContinue
  if ($remote) {
    try { Invoke-WebRequest -UseBasicParsing -Uri "https://github.com/$Repo/releases/download/$Tag/latest.json" -OutFile $old -Headers @{ 'User-Agent' = 'loop-release' } } catch { Remove-Item -Force $old -ErrorAction SilentlyContinue }
  }
  $changes = Join-Path $Out 'changes.md'
  [IO.File]::WriteAllText($changes, $tagMsg, $Utf8)
  $Manifest = Join-Path $Out 'latest.json'
  $mj = @('scripts\latest-json.mjs', $Out, $Ver, "https://github.com/$Repo/releases/download/$Tag", $changes, '--out', $Manifest)
  if (Test-Path $old) { $mj += @('--merge', $old) }
  Exec node @mj
  $plat = (Get-Content -Raw -Encoding UTF8 $Manifest | ConvertFrom-Json).platforms.PSObject.Properties.Name
  Ok "latest.json 里的平台：$($plat -join ', ')"
  if (-not ($plat -like 'darwin-*')) { Note 'latest.json 里还没有 macOS。Mac 之后发布这个版本时会重写它，那时需要再跑一次本脚本（-SkipBuild）。' }

  # ---- GitHub
  if ($NoGitHub) {
    Say '跳过 GitHub'
  } else {
    Say "上传到 GitHub（$Repo）"
    $paths = @($Files | ForEach-Object { $_.FullName })
    if ($remote) {
      Retry '上传安装包' { gh release upload $Tag @paths -R $Repo --clobber }
      Exec gh release edit $Tag -R $Repo --title "Loop $Ver" --notes-file $Notes
    } else {
      Note "GitHub 上还没有 $Tag 的发行版，新建（macOS 的安装包之后由 CI 补上）"
      Retry '创建发行版' { gh release create $Tag @paths -R $Repo --title "Loop $Ver" --notes-file $Notes }
    }
    Retry '上传 latest.json' { gh release upload $Tag $Manifest -R $Repo --clobber }

    # 核对：每个文件的字节数和本地一致。
    $size = @{}
    foreach ($x in (Get-RemoteRelease $Tag).assets) { $size[$x.name] = [int64]$x.size }
    foreach ($f in ($Files + (Get-Item $Manifest))) {
      if ($size[$f.Name] -ne $f.Length) { throw "GitHub 上的 $($f.Name) 大小不对（远端 $($size[$f.Name])，本地 $($f.Length)）" }
    }
    Ok "GitHub 已发布：https://github.com/$Repo/releases/tag/$Tag"
  }

  # ---- Gitee
  if ($NoGitee) {
    Say '跳过 Gitee'
  } else {
    Say '同步到 Gitee（callfans/loop-releases）'
    # gitee-release.mjs 把目录里的文件逐个传上去（Gitee 上已有的跳过），再把 latest.json 的
    # 下载地址改成 Gitee 的并提交。macOS 的文件由 Mac 上的 gitee-sync.sh 负责，这里只传 Windows 的。
    $stage = Join-Path $Out 'gitee'
    Remove-Item -Recurse -Force $stage -ErrorAction SilentlyContinue
    New-Item -ItemType Directory -Force -Path $stage | Out-Null
    foreach ($f in $Files) { Copy-Item $f.FullName $stage }
    Copy-Item $Manifest $stage
    $env:RELEASE_DIR = $stage
    $env:RELEASE_NOTES = $Notes
    $tok = $env:LOOP_GITEE_TOKEN
    $oldPref = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
      & node scripts\gitee-release.mjs $Tag 2>&1 | ForEach-Object { ([string]$_).Replace($tok, '***') }
      $code = $LASTEXITCODE
    } finally { $ErrorActionPreference = $oldPref }
    if ($code -ne 0) { throw "同步 Gitee 失败（退出码 $code）。重跑 scripts\release-windows.cmd -Tag $Tag -SkipBuild -NoGitHub 即可，已经传上去的文件会跳过。" }
    Ok 'Gitee 已同步'
  }

  Write-Host ""
  Write-Host ("完成，用时 {0:N0} 分钟。" -f $Clock.Elapsed.TotalMinutes) -ForegroundColor Green
} catch {
  Write-Host ""
  Write-Host "失败：$($_.Exception.Message)" -ForegroundColor Red
  exit 1
}
