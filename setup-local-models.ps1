# ==============================================================================
# Manga Video Recap Studio - Local AI Models Setup Script (Ollama + Lightweight)
# Optimized for AMD Ryzen 5 5625U CPU + 16GB RAM
# ==============================================================================

Write-Host "`n========================================================" -ForegroundColor Cyan
Write-Host "   MANGA VIDEO RECAP STUDIO - LOCAL AI SETUP" -ForegroundColor Yellow
Write-Host "   Target: AMD Ryzen 5 + 16GB RAM (Offline / Free)" -ForegroundColor Cyan
Write-Host "========================================================`n" -ForegroundColor Cyan

# 1. Locate Ollama binary
$ollamaExe = "C:\Users\Manish Athavar\AppData\Local\Programs\Ollama\ollama.exe"
$ollamaCmd = Get-Command ollama -ErrorAction SilentlyContinue

if ($ollamaCmd) {
    $ollamaExe = $ollamaCmd.Source
}

if (-not (Test-Path $ollamaExe)) {
    Write-Host "[*] Installing Ollama via winget..." -ForegroundColor Yellow
    winget install Ollama.Ollama --accept-source-agreements --accept-package-agreements
}

Write-Host "[+] Using Ollama CLI at: $ollamaExe" -ForegroundColor Green

# 2. Check if Ollama daemon is running
try {
    $status = Invoke-RestMethod -Uri "http://127.0.0.1:11434/api/tags" -Method Get -TimeoutSec 3 -ErrorAction Stop
    Write-Host "[+] Ollama service is active and running on http://127.0.0.1:11434" -ForegroundColor Green
} catch {
    Write-Host "[*] Starting Ollama background service..." -ForegroundColor Yellow
    Start-Process $ollamaExe -ArgumentList "serve" -WindowStyle Hidden
    Start-Sleep -Seconds 4
}

# 3. Pull Vision Model (MiniCPM-V 2.6 - ~5.5 GB high-accuracy comic Vision & OCR)
Write-Host "`n--------------------------------------------------------" -ForegroundColor DarkGray
Write-Host "Step 1/2: Pulling Vision & OCR Model (minicpm-v: ~5.5 GB)..." -ForegroundColor Cyan
Write-Host "  -> State-of-the-art manga OCR, speech bubbles & panel visual understanding" -ForegroundColor DarkGray
Write-Host "--------------------------------------------------------" -ForegroundColor DarkGray
& $ollamaExe pull minicpm-v

# 4. Pull Text Script Model (Qwen 2.5 7B - ~4.7 GB)
Write-Host "`n--------------------------------------------------------" -ForegroundColor DarkGray
Write-Host "Step 2/2: Pulling Script Generation Model (qwen2.5:7b)..." -ForegroundColor Cyan
Write-Host "  -> Generates high-retention recap scripts & YouTube SEO" -ForegroundColor DarkGray
Write-Host "--------------------------------------------------------" -ForegroundColor DarkGray
& $ollamaExe pull qwen2.5:7b

Write-Host "`n========================================================" -ForegroundColor Green
Write-Host "   LOCAL AI MODELS INSTALLED & READY!" -ForegroundColor Green
Write-Host "========================================================" -ForegroundColor Green
Write-Host "  Vision Model : minicpm-v (5.5 GB)" -ForegroundColor White
Write-Host "  Text Model   : qwen2.5:7b (4.7 GB)" -ForegroundColor White
Write-Host "  Endpoint     : http://localhost:11434" -ForegroundColor White
Write-Host "`nYour Manga Studio is ready to run offline!`n" -ForegroundColor Yellow
