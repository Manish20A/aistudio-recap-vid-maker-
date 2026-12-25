$ErrorActionPreference = 'Stop'
$root = 'D:\manga-video-recap-studio'
Set-Location $root
$env:TMP = "$root\tools\.tmp"
$env:TEMP = $env:TMP

$bun = 'C:\Users\Manish Athavar\.bun\bin\bun.exe'
$log = "$root\app_boot.log"

# --- make sure the cloned-voice TTS server is up ------------------------------
try {
    $tts = Invoke-RestMethod -Uri 'http://127.0.0.1:8880/health' -TimeoutSec 3
    Write-Host "TTS server: $($tts.status) / cloned=$($tts.cloned_voice)" -ForegroundColor Green
} catch {
    Write-Host 'TTS server not running - start it with: npm run tts:voice' -ForegroundColor Red
    exit 1
}

# --- boot the app -------------------------------------------------------------
$proc = Start-Process -FilePath $bun -ArgumentList @('server.ts') `
    -RedirectStandardOutput $log -RedirectStandardError "$log.err" `
    -PassThru -WindowStyle Hidden

$up = $false
for ($i = 1; $i -le 60; $i++) {
    Start-Sleep -Seconds 1
    try {
        $s = Invoke-RestMethod -Uri 'http://127.0.0.1:5174/api/local-tts/status' -TimeoutSec 3
        if ($s) { $up = $true; Write-Host "app up after ${i}s - engine: $($s.engine) / online: $($s.online)" -ForegroundColor Green; break }
    } catch { }
}

if (-not $up) {
    Write-Host 'app server failed to start' -ForegroundColor Red
    if (Test-Path $log) { Get-Content $log -Tail 20 }
    if (Test-Path "$log.err") { Get-Content "$log.err" -Tail 30 }
    Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue
    exit 1
}

# --- generate speech through the real app endpoint ---------------------------
$text = 'The gate shattered, and from the darkness stepped a creature that should not exist. Every hunter in the plaza turned and ran.'
$body = @{
    text      = $text
    voice     = 'cloned'
    speed     = 1.0
    sceneType = 'action'
} | ConvertTo-Json

$sw = [Diagnostics.Stopwatch]::StartNew()
try {
    $resp = Invoke-RestMethod -Uri 'http://127.0.0.1:5174/api/generate-tts' -Method Post `
        -ContentType 'application/json' -Body $body -TimeoutSec 300
} finally {
    $sw.Stop()
}

Write-Host ''
Write-Host ("duration   : {0}s" -f $resp.duration)
Write-Host ("voiceUsed  : {0}" -f $resp.voiceUsed)
Write-Host ("wordTimings: {0} words" -f $resp.wordTimings.Count)
Write-Host ("mime       : {0}" -f ($resp.audioDataUri -split ',')[0])
Write-Host ("wall time  : {0:N2}s" -f $sw.Elapsed.TotalSeconds)

$b64 = ($resp.audioDataUri -split ',')[1]
$bytes = [Convert]::FromBase64String($b64)
$out = "$root\tools\KokoroVoiceCloner\outputs\app_e2e.mp3"
[IO.File]::WriteAllBytes($out, $bytes)
Write-Host ("saved      : {0} ({1:N0} KB)" -f $out, ($bytes.Length / 1KB)) -ForegroundColor Green

if ($resp.wordTimings.Count -gt 0) {
    $t0 = $resp.wordTimings[0]
    $tN = $resp.wordTimings[$resp.wordTimings.Count - 1]
    Write-Host ("first/last : '{0}' {1}s .. '{2}' {3}s" -f $t0.word, $t0.start, $tN.word, $tN.end)
}

Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue
Write-Host 'app server stopped after test'
