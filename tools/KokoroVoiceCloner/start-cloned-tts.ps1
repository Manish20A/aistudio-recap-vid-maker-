# Start the cloned-voice TTS server on http://localhost:8880
# Everything (venv, model cache, temp) lives on D: because C: has no free space.
$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $here
. "$here\env.ps1"

$python = Join-Path $here '.venv\Scripts\python.exe'
if (-not (Test-Path $python)) {
    throw "Virtual environment missing. Expected: $python"
}

# Never start a second server on the same port. Windows lets two processes bind
# 8880 at once (SO_REUSEADDR), which silently splits lines between two models
# with separate caches, separate locks and double the RAM use.
$existing = $null
try { $existing = Invoke-WebRequest -UseBasicParsing -Uri 'http://127.0.0.1:8880/' -TimeoutSec 2 } catch {}
if ($existing -and $existing.StatusCode -lt 500) {
    Write-Host 'Cloned-voice TTS server is already running on http://localhost:8880 - not starting a second one.' -ForegroundColor Yellow
    exit 0
}

Write-Host 'Starting cloned-voice TTS server (Ctrl+C to stop)...' -ForegroundColor Cyan
& $python "$here\voice_server.py" @args
