#!/usr/bin/env python
"""Test script to verify Kokoro TTS works correctly"""
import sys
import os

# Set working directory
os.chdir('D:/manga-video-recap-studio')

# Now import and test
from pathlib import Path
import json
import io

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

print(f"HAS_NUMPY: {HAS_NUMPY}")
print(f"HAS_SOUNDFILE: {HAS_SOUNDFILE}")
print(f"HAS_KOKORO: {HAS_KOKORO}")

# Find model file
model_dir = Path('D:/manga-video-recap-studio/models/kokoro')
potential_models = []

if model_dir.exists():
    for f in model_dir.glob('*.onnx'):
        if f.stat().st_size > 10000000:
            potential_models.append(f)

potential_models.sort(key=lambda p: p.stat().st_size, reverse=True)

model_path = potential_models[0] if potential_models else None
print(f"Model file: {model_path}")

if model_path and HAS_KOKORO:
    voices_bin_path = model_dir / 'voices-v1.0.bin'
    kokoro = Kokoro(str(model_path), voices_path=str(voices_bin_path))
    print("Kokoro loaded successfully!")
    print("Voices sample:", kokoro.get_voices()[:5])

    # Test generation
    samples = kokoro.generate("Hello, this is a test of the TTS system.", voice='am_adam', speed=1.0)
    print(f"Generated {len(samples)} samples")
    print(f"Sample rate: 24000 Hz")
    print(f"Duration: {len(samples) / 24000:.2f} seconds")

    # Write to file
    buf = io.BytesIO()
    sf.write(buf, samples, 24000, format='WAV')
    buf.seek(0)
    wav_data = buf.getvalue()

    with open('D:/manga-video-recap-studio/test_output.wav', 'wb') as f:
        f.write(wav_data)
    print(f"Wrote WAV file: {len(wav_data)} bytes")
else:
    print("Failed to load Kokoro")
    sys.exit(1)