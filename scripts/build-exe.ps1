$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$csc = 'C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path $csc)) { throw "csc.exe not found at $csc" }
& $csc /nologo /target:winexe /platform:x64 /optimize+ /utf8output `
  /win32icon:"$root\assets\app.ico" `
  /reference:System.Windows.Forms.dll `
  /out:"$root\AIUsageDashboard.exe" `
  "$root\launcher\AIUsageDashboard.cs"
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
Write-Host "[OK] Built $root\AIUsageDashboard.exe"
