param([Parameter(Mandatory=$true)][string]$Installer,[switch]$TestRepair)
$ErrorActionPreference = 'Stop'
$Installer = (Resolve-Path $Installer).Path
$installDir = Join-Path $env:LOCALAPPDATA 'MyDelivery-installed-smoke'
$exe = Join-Path $installDir 'MyDelivery.exe'
function Stop-TestApp {
  # This script runs only on a disposable CI runner; wait for Chromium children
  # to release loaded DLLs before testing reinstallation.
  if ($env:CI -ne 'true') { throw 'Run this installed-app smoke test only on an isolated CI runner' }
  for ($i=0;$i -lt 20;$i++) {
    if (!(Get-Process -Name MyDelivery -ErrorAction SilentlyContinue)) { return }
    & taskkill.exe /F /T /IM MyDelivery.exe 2>$null | Out-Null
    Start-Sleep -Milliseconds 500
  }
  throw 'Test application processes did not stop'
}
function Install-App {
  Stop-TestApp
  # NSIS requires /D to be last and unquoted, even when the path contains spaces.
  Write-Output "Starting installation in $installDir"
  $p = Start-Process -FilePath $Installer -ArgumentList "/S /D=$installDir" -PassThru
  for ($n=0; $n -lt 5; $n++) {
    if ($p.WaitForExit(5000)) { break }
    Add-Type -AssemblyName UIAutomationClient
    $p.Refresh()
    if ($p.MainWindowHandle -eq 0) { continue }
    $dialog = [System.Windows.Automation.AutomationElement]::FromHandle($p.MainWindowHandle)
    if ($dialog) {
      $dialog.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition) | ForEach-Object { $_.Current.Name } | Out-Host
    }
    Get-Process -Name 'MyDelivery*','Uninstall*' -ErrorAction SilentlyContinue | Select-Object Id,ProcessName,MainWindowTitle,Responding | Out-Host
    if (Test-Path $installDir) { Get-ChildItem $installDir | Select-Object -First 4 Name,Length | Out-Host }
  }
  if (!$p.HasExited) { throw 'Installer did not finish within 60 seconds.' }
  Write-Output "Installer exit: $($p.ExitCode)"
  if ($p.ExitCode -ne 0) {
    Get-WinEvent -FilterHashtable @{ LogName='Application'; Id=1000; StartTime=(Get-Date).AddMinutes(-2) } -ErrorAction SilentlyContinue |
      Where-Object { $_.Message -match 'MyDelivery-Setup' } |
      Select-Object -First 1 -ExpandProperty Message | Write-Output
    throw "Installer failed: $($p.ExitCode)"
  }
  if (!(Test-Path $exe)) { throw 'Installer did not create MyDelivery.exe' }
  Stop-TestApp
}
function Assert-PE([string]$file) {
  $bytes = [IO.File]::ReadAllBytes($file)
  if ($bytes.Length -lt 128 -or [BitConverter]::ToUInt16($bytes,0) -ne 0x5a4d) { throw "Invalid PE: $file" }
  $offset = [BitConverter]::ToInt32($bytes,0x3c)
  if ($offset -lt 0 -or ($offset+26) -gt $bytes.Length -or [BitConverter]::ToUInt32($bytes,$offset) -ne 0x4550) { throw "Invalid PE header: $file" }
  if ([BitConverter]::ToUInt16($bytes,$offset+4) -ne 0x8664) { throw "Wrong architecture (expected x64): $file" }
}
function Assert-Starts([string]$label) {
  Assert-PE $exe
  Get-ChildItem $installDir -Filter '*.dll' | ForEach-Object { Assert-PE $_.FullName }
  $out=Join-Path $env:TEMP 'mydelivery-native-out.txt';$err=Join-Path $env:TEMP 'mydelivery-native-err.txt'
  $env:ELECTRON_RUN_AS_NODE='1'
  try {
    $p=Start-Process -FilePath $exe -ArgumentList '--version' -RedirectStandardOutput $out -RedirectStandardError $err -PassThru -Wait
    if ($p.ExitCode -ne 0) { throw "Native loader failed ($label): $($p.ExitCode) $(Get-Content $err -Raw)" }
    if ((Get-Content $out -Raw) -notmatch 'v\d+\.\d+') { throw 'Native runtime returned no version' }
  } finally { Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue }
  $app=Start-Process -FilePath $exe -PassThru
  $windowFound=$false
  for($i=0;$i -lt 45;$i++) {
    Start-Sleep -Seconds 1
    $app.Refresh()
    if ($app.HasExited) { throw "Packaged app exited before opening ($label): $($app.ExitCode)" }
    if ($app.MainWindowHandle -ne 0) { $windowFound=$true;break }
  }
  if (!$windowFound) { throw "No native window opened ($label)" }
  Start-Sleep -Seconds 3
  $app.Refresh();if($app.HasExited){throw "Window crashed ($label): $($app.ExitCode)"}
  Stop-TestApp
  Write-Output "PASS: $label - x64 native DLLs, Electron loader, installed application window"
}
try {
  Install-App
  Assert-Starts 'Clean installation'
  if ($TestRepair) {
    $dll=Join-Path $installDir 'ffmpeg.dll';$before=(Get-FileHash $dll -Algorithm SHA256).Hash
    # Deliberately damage only the disposable CI installation, then verify repair.
    [IO.File]::WriteAllText($dll,'test damaged application DLL')
    Install-App
    if ((Get-FileHash $dll -Algorithm SHA256).Hash -ne $before) { throw 'Reinstallation did not restore the damaged DLL' }
    Assert-Starts 'Reinstallation repairs damaged DLL'
  }
} finally { Stop-TestApp }
