$ErrorActionPreference = 'Stop'
$root = 'D:\manga-video-recap-studio'
Set-Location $root
$env:TMP = "$root\tools\.tmp"
$env:TEMP = $env:TMP
$log = "$root\app_boot.log"

$bun = 'C:\Users\Manish Athavar\.bun\bin\bun.exe'
$proc = Start-Process -FilePath $bun -ArgumentList @('server.ts') `
    -RedirectStandardOutput $log -RedirectStandardError "$log.err" `
    -PassThru -WindowStyle Hidden

Start-Sleep -Seconds 15

$alive = -not $proc.HasExited
Write-Host "process alive after 15s: $alive (exit code: $(if ($proc.HasExited) { $proc.ExitCode } else { 'n/a' }))"
Write-Host '--- stdout ---'
if (Test-Path $log) { Get-Content $log -Tail 25 }
Write-Host '--- stderr ---'
if (Test-Path "$log.err") { Get-Content "$log.err" -Tail 25 }

if (-not $proc.HasExited) { Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue; Write-Host 'stopped test process' }
