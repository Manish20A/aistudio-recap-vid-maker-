$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $here
. "$here\env.ps1"

$py  = Join-Path $here '.venv\Scripts\python.exe'
$log = Join-Path $here 'server.log'
$err = Join-Path $here 'server.err.log'

$existing = Get-NetTCPConnection -LocalPort 8880 -State Listen -ErrorAction SilentlyContinue
if ($existing) {
    Write-Host "port 8880 already in use by pid $($existing.OwningProcess)" -ForegroundColor Yellow
} else {
    $proc = Start-Process -FilePath $py `
        -ArgumentList @("$here\voice_server.py", '--port', '8880') `
        -RedirectStandardOutput $log -RedirectStandardError $err `
        -PassThru -WindowStyle Hidden
    Write-Host "started server pid $($proc.Id)" -ForegroundColor Cyan
}

$ok = $false
for ($i = 1; $i -le 90; $i++) {
    Start-Sleep -Seconds 1
    try {
        $r = Invoke-RestMethod -Uri 'http://127.0.0.1:8880/health' -TimeoutSec 2
        if ($r.tts_available) { $ok = $true; Write-Host "ready after ${i}s: $($r.engine)" -ForegroundColor Green; break }
        if ($r.error) { Write-Host "load error: $($r.error)" -ForegroundColor Red; break }
    } catch { }
}

if (-not $ok) {
    Write-Host 'server did not become ready' -ForegroundColor Red
    if (Test-Path $log) { Get-Content $log -Tail 25 }
    if (Test-Path $err) { Get-Content $err -Tail 25 }
    exit 1
}

$text = 'Betrayed and left for dead, he was supposed to die in that dungeon. Instead, he woke up with a power no hunter had ever seen.'
$body = @{
    model           = 'kokoro-clone'
    input           = $text
    voice           = 'cloned'
    speed           = 1.0
    response_format = 'mp3'
} | ConvertTo-Json

$sw = [Diagnostics.Stopwatch]::StartNew()
$resp = Invoke-WebRequest -Uri 'http://127.0.0.1:8880/v1/audio/speech' -Method Post `
    -ContentType 'application/json' -Body $body -TimeoutSec 180 -UseBasicParsing
$sw.Stop()

$out = Join-Path $here 'outputs\server_test.mp3'
[IO.File]::WriteAllBytes($out, $resp.Content)

Write-Host ("RESULT bytes={0} wall={1:N2}s header_duration={2} type={3}" -f `
    $resp.RawContentLength, $sw.Elapsed.TotalSeconds, $resp.Headers['X-Audio-Duration'], $resp.Headers['Content-Type']) -ForegroundColor Green
