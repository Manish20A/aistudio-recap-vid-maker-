"""Generate test speech from a cloned Kokoro voice.

Usage:
  python clone_test.py --ref inputs/reference_voice.wav --pack voices/cloned_voice.pt \
      --out outputs/sample.wav --text "..."

The voice pack is cached so later runs skip enrollment.
"""
import argparse
import os
import sys
import time

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")

import soundfile as sf
import torch
from inno_kokoro.enroll import Tuner, enroll, read
from kokoro import KPipeline


def get_voice_pack(ref_path: str, pack_path: str, device: str = "cpu"):
    if pack_path and os.path.exists(pack_path):
        print(f"[*] Loading cached voice pack: {pack_path}")
        return torch.load(pack_path, map_location=device, weights_only=False)

    print("[*] Loading inno-kokoro tuner (downloads weights on first run)...")
    t0 = time.time()
    tuner = Tuner(device=device, backend="torch")
    print(f"[+] Tuner ready in {time.time() - t0:.1f}s")

    audio, sr = read(ref_path)
    print(f"[*] Reference: {ref_path} ({len(audio) / sr:.1f}s @ {sr} Hz)")

    t0 = time.time()
    pack, info = enroll(audio, sr, tuner, return_pt=True)
    print(f"[+] Voice enrolled in {time.time() - t0:.2f}s")
    print(f"[+] Pack shape: {tuple(pack.shape)} dtype={pack.dtype}")

    if pack_path:
        os.makedirs(os.path.dirname(pack_path) or ".", exist_ok=True)
        torch.save(pack, pack_path)
        print(f"[+] Saved voice pack: {pack_path}")
    return pack


def synth(pipe: KPipeline, pack, text: str, out_path: str):
    print(f'[*] Synthesizing: "{text}"')
    t0 = time.time()
    segments = []
    for result in pipe(text, voice=pack):
        if result.audio is not None:
            segments.append(result.audio)
    if not segments:
        raise RuntimeError("Kokoro returned no audio")

    audio = torch.cat([s if isinstance(s, torch.Tensor) else torch.as_tensor(s) for s in segments], dim=0)
    audio = audio.detach().cpu().numpy()
    os.makedirs(os.path.dirname(out_path) or ".", exist_ok=True)
    sf.write(out_path, audio, 24000)
    dur = len(audio) / 24000
    print(f"[+] Wrote {out_path} ({dur:.2f}s audio in {time.time() - t0:.2f}s wall)")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--ref", default="inputs/reference_voice.wav")
    ap.add_argument("--pack", default="voices/cloned_voice.pt")
    ap.add_argument("--out", default="outputs/sample.wav")
    ap.add_argument("--text", required=True)
    ap.add_argument("--device", default="cpu")
    ap.add_argument("--no-cache", action="store_true")
    args = ap.parse_args()

    pack = get_voice_pack(args.ref, None if args.no_cache else args.pack, args.device)

    print("[*] Initializing Kokoro pipeline...")
    t0 = time.time()
    pipe = KPipeline(lang_code="a", device=args.device)
    print(f"[+] Pipeline ready in {time.time() - t0:.1f}s")

    synth(pipe, pack, args.text, args.out)


if __name__ == "__main__":
    main()
