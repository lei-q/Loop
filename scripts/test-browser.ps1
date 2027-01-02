# Windows test harnesses do not inherit the desktop bundle's Common Controls manifest.
# Give only a temporary copy of the Rust test executable that dependency.
param([string]$Filter = 'browser::')
$ErrorActionPreference = 'Stop'
$exe = $null
$manifest = $null
Push-Location (Join-Path $PSScriptRoot '..')
try {
    $artifacts = cargo test -p echo-hand --lib --no-run --message-format=json-render-diagnostics |
        ForEach-Object { ConvertFrom-Json -InputObject $_ } |
        Where-Object { $_.reason -eq 'compiler-artifact' -and $_.target.name -eq 'echo_hand_lib' -and $_.executable }
    if ($LASTEXITCODE -ne 0 -or !$artifacts) { throw 'Failed to compile desktop tests' }
    $tool = Get-Command mt.exe -ErrorAction SilentlyContinue
    if ($tool) {
        $mt = $tool.Source
    } else {
        $mt = Get-ChildItem "${env:ProgramFiles(x86)}\Windows Kits\10\bin\*\x64\mt.exe" |
            Sort-Object FullName -Descending | Select-Object -First 1 -ExpandProperty FullName
    }
    if (!$mt) { throw 'Windows SDK mt.exe is required' }
    $base = Join-Path ([IO.Path]::GetTempPath()) ("loop-browser-test-" + [guid]::NewGuid())
    $exe = "$base.exe"
    $manifest = "$base.manifest"
    Copy-Item -LiteralPath @($artifacts)[-1].executable -Destination $exe
    @'
<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0">
  <assemblyIdentity name="Loop.Browser.Test" version="1.0.0.0" type="win32" processorArchitecture="*"/>
  <dependency><dependentAssembly>
    <assemblyIdentity type="win32" name="Microsoft.Windows.Common-Controls" version="6.0.0.0"
      processorArchitecture="*" publicKeyToken="6595b64144ccf1df" language="*"/>
  </dependentAssembly></dependency>
</assembly>
'@ | Set-Content -Encoding utf8 -LiteralPath $manifest
    & $mt -nologo -manifest $manifest "-outputresource:$exe;#1"
    if ($LASTEXITCODE -ne 0) { throw 'Cannot prepare test executable' }
    & $exe $Filter --include-ignored
    if ($LASTEXITCODE -ne 0) { throw "Desktop tests failed for $Filter" }
} finally {
    if ($exe) { Remove-Item -LiteralPath $exe -ErrorAction SilentlyContinue }
    if ($manifest) { Remove-Item -LiteralPath $manifest -ErrorAction SilentlyContinue }
    Pop-Location
}
