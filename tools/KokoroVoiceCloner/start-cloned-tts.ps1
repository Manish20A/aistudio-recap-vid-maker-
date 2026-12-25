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

Write-Host 'Starting cloned-voice TTS server (Ctrl+C to stop)...' -ForegroundColor Cyan
& $python "$here\voice_server.py" @args
