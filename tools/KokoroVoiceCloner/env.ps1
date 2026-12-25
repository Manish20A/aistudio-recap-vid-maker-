# Shared environment for the Kokoro voice clone test.
# Everything lives on D: because C: is full.
$env:UV_CACHE_DIR = 'D:\manga-video-recap-studio\tools\.uv-cache'
$env:TMP          = 'D:\manga-video-recap-studio\tools\.tmp'
$env:TEMP         = $env:TMP
$env:HF_HOME      = 'D:\manga-video-recap-studio\tools\.hf-cache'
$env:PIP_CACHE_DIR= 'D:\manga-video-recap-studio\tools\.pip-cache'
$env:TOKENIZERS_PARALLELISM = 'false'
New-Item -ItemType Directory -Force $env:TMP, $env:HF_HOME | Out-Null
