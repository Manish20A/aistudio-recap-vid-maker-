#!/usr/bin/env python3
"""
Kokoro TTS Server - OpenAI-compatible API
Supports manga-video-recap-studio integration at http://localhost:8880/v1/audio/speech
"""

import http.server
import json
import sys
import os
from pathlib import Path
import io

# Try to import required packages
try:
    import numpy as np
    HAS_NUMPY = True
except ImportError:
    HAS_NUMPY = False

try:
    import soundfile as sf
    HAS_SOUNDFILE = True
except ImportError:
    HAS_SOUNDFILE = False

try:
    from kokoro_onnx import Kokoro
    HAS_KOKORO = True
except ImportError:
    HAS_KOKORO = False

# Initialize Kokoro model
kokoro = None

# Look for all ONNX files and pick the largest valid one
model_dir = Path(__file__).parent / "models" / "kokoro"
potential_models = []

if model_dir.exists():
    for f in model_dir.glob("*.onnx"):
        # Require at least 100MB to avoid corrupted/incomplete downloads
        if f.stat().st_size > 100000000:
            potential_models.append(f)

# Sort by size descending (largest should be kokoro-v0_19.onnx which is the full model)
potential_models.sort(key=lambda p: p.stat().st_size, reverse=True)

# Find first existing model
model_path = None
if potential_models:
    model_path = potential_models[0]
    print(f"Found model file: {model_path} ({model_path.stat().st_size / 1e6:.1f} MB)")

if model_path is None:
    print("WARNING: No Kokoro model file found at expected locations")
    print("Download from: https://github.com/thewh1teagle/kokoro-onnx/releases/download/v1.0.0/Kokoro-82M-v1.0.onnx")
    print("Save to: models/kokoro/Kokoro-82M-v1.0.onnx")
elif not HAS_KOKORO:
    print("⚠️ Kokoro-onnx library not installed. Install with: pip install kokoro-onnx")
else:
    voices_dir = Path(__file__).parent / "models" / "kokoro"
    voices_bin_path = voices_dir / "voices-v1.0.bin"

    if not voices_bin_path.exists():
        print(f"ERROR: voices-v1.0.bin not found at {voices_bin_path}")
        print("Download from: https://github.com/thewh1teagle/kokoro-onnx/releases/download/v1.0.0/voices-v1.0.bin")
        HAS_KOKORO = False
    else:
        try:
            kokoro = Kokoro(str(model_path), str(voices_bin_path))
            print(f"[OK] Loaded Kokoro TTS model from {model_path}")
            print(f"   Voices loaded from {voices_bin_path}")
        except Exception as e:
            print(f"[ERROR] Failed to load Kokoro TTS model: {e}")
            print("Note: Ensure kokoro-onnx is properly installed with: pip install kokoro-onnx onnxruntime")
            HAS_KOKORO = False

VOICE_MAP = {
    'andrew': 'am_adam',
    'brian': 'am_michael',
    'christopher': 'am_george',
    'guy': 'am_adam',
    'ava': 'af_heart',
    'jenny': 'af_bella',
    'michelle': 'af_heart',
    'default': 'am_adam'
}

def map_voice_to_kokoro(voice):
    if not voice:
        return 'am_adam'
    vlower = voice.lower()
    if vlower in VOICE_MAP:
        return VOICE_MAP[vlower]
    for key, kokoro_voice in VOICE_MAP.items():
        if key in vlower:
            return kokoro_voice
    return 'am_adam'

def generate_speech(text, voice='am_adam', speed=1.0):
    if not HAS_KOKORO or kokoro is None:
        raise RuntimeError("Kokoro TTS not available")

    kokoro_voice = map_voice_to_kokoro(voice)
    samples, _ = kokoro.create(text, voice=kokoro_voice, speed=speed)

    buf = io.BytesIO()
    sf.write(buf, samples, 24000, format='WAV')
    buf.seek(0)
    return buf.getvalue()

class TTSHandler(http.server.BaseHTTPRequestHandler):
    def log_message(self, format, *args):
        print(f"[{self.log_date_time_string()}] {format % args}")

    def send_json_response(self, status, data):
        self.send_response(status)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Access-Control-Allow-Origin', '*')
        self.end_headers()
        self.wfile.write(json.dumps(data).encode())

    def send_audio_response(self, audio_data):
        self.send_response(200)
        self.send_header('Content-Type', 'audio/wav')
        self.send_header('Content-Length', len(audio_data))
        self.send_header('Access-Control-Allow-Origin', '*')
        self.end_headers()
        self.wfile.write(audio_data)

    def do_POST(self):
        if self.path == '/v1/audio/speech' or self.path.startswith('/v1/audio/speech?'):
            try:
                content_length = int(self.headers.get('Content-Length', 0))
                body = self.rfile.read(content_length)
                data = json.loads(body)

                text = data.get('input', '') or data.get('prompt', '')
                voice = data.get('voice', 'am_adam')
                speed = float(data.get('speed', 1.0))

                if not text:
                    self.send_json_response(400, {'error': 'No text provided'})
                    return

                if not HAS_KOKORO:
                    self.send_json_response(503, {'error': 'Kokoro TTS not available'})
                    return

                try:
                    audio_data = generate_speech(text, voice, speed)
                    self.send_audio_response(audio_data)
                    print(f"[OK] Generated audio for {len(text)} chars")
                except Exception as e:
                    print(f"[ERROR] Generation failed: {e}")
                    self.send_json_response(500, {'error': str(e)})

            except Exception as e:
                print(f"[ERROR] Request error: {e}")
                self.send_json_response(500, {'error': str(e)})
        else:
            self.send_json_response(404, {'error': 'Not found'})

    def do_GET(self):
        if self.path == '/health' or self.path == '/v1/models':
            response = {
                'status': 'ok',
                'tts_available': HAS_KOKORO,
                'model_loaded': kokoro is not None,
            }
            self.send_json_response(200, response)
        else:
            self.send_json_response(404, {'error': 'Not found'})

def run_server(port=8880):
    server_address = ('', port)
    httpd = http.server.HTTPServer(server_address, TTSHandler)
    print(f"[OK] Kokoro TTS Server Running on http://localhost:{port}")
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\nServer stopped.")
        httpd.shutdown()

if __name__ == '__main__':
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8880
    run_server(port)