import os
import sys
import urllib.request
import time

MODEL_DIR = os.path.join(os.path.dirname(__file__), "..", "models", "kokoro")
os.makedirs(MODEL_DIR, exist_ok=True)

MODEL_URL = "https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files/kokoro-v0_19.onnx"
VOICES_URL = "https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files/voices.json"

MODEL_PATH = os.path.join(MODEL_DIR, "kokoro-v0_19.onnx")
VOICES_PATH = os.path.join(MODEL_DIR, "voices.json")

def download_file(url, target_path):
    if os.path.exists(target_path) and os.path.getsize(target_path) > 10000:
        print(f"[+] Already exists: {target_path} ({os.path.getsize(target_path):,} bytes)")
        return
    print(f"[*] Downloading {url} -> {target_path}...")
    start = time.time()
    urllib.request.urlretrieve(url, target_path)
    print(f"[+] Downloaded in {time.time() - start:.1f}s ({os.path.getsize(target_path):,} bytes)")

if __name__ == "__main__":
    download_file(VOICES_URL, VOICES_PATH)
    download_file(MODEL_URL, MODEL_PATH)
    print("[+] Kokoro model files ready!")
