"""Recreate the three Premiere preset chains (movie trailer voice / noise remover /
voice enhancer) as ffmpeg filter chains, then render audition variants.

Decoded from `isaacverse voice presets.prfpset`:

  noise remover   -> DeNoise, Amount 19.9%, no make-up gain
  voice enhancer  -> Single-band Compressor (thr -10 dB, ratio ~3:1, fast)
                     + Dynamics Processing (soft 2:1 leveling)
                     + Parametric EQ: HPF 54 Hz, +1.0 dB @ 95 Hz,
                       -0.9 dB @ 266 Hz, air shelf +4 dB
  movie trailer   -> Hard Limiter (0.97, look-ahead, fast release)
                     + Amplify +0.7 dB
                     + Single-band Compressor (thr -10 dB, fast, ~3:1)
                     + DeNoise 14.4%
                     + DeEsser (centre ~6.5 kHz)
                     + Parametric EQ: HPF 63 Hz, low shelf +2.6 dB @ 88 Hz,
                       -1.25 dB @ 260 Hz, high shelf +5.3 dB @ 10.2 kHz

Premiere stores every EQ parameter as 0..1 normalised, so frequencies are mapped
across 20 Hz..20 kHz and gains across -20..+20 dB. Channels were triplicated in
the file (one copy per channel) - only one of each is used here.

Trimmed to 24 kHz material the +4 dB "air" shelf at 15 kHz sits above Nyquist,
so it is re-seated at 9 kHz.

Usage:
  python render_presets.py                # render every variant for every source
  python render_presets.py --src outputs/test_recap.wav
"""
import argparse
import json
import os
import re
import subprocess
import sys

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")

OUT_DIR = "outputs"
PROC_SR = 48000
TARGET_I = -16.0
TARGET_TP = -1.5


# The chains live in voice_chain.py so the live TTS server renders the exact same
# sound that was auditioned.
from voice_chain import DESCRIPTIONS, VARIANTS  # noqa: E402


# --------------------------------------------------------------------------- #
# helpers
# --------------------------------------------------------------------------- #
def run(cmd):
    p = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace")
    if p.returncode != 0:
        raise RuntimeError(f"ffmpeg failed ({p.returncode}):\n{' '.join(cmd)}\n{p.stderr[-3000:]}")
    return p


def measure_loudness(path):
    p = subprocess.run(
        ["ffmpeg", "-hide_banner", "-nostats", "-i", path, "-af",
         f"loudnorm=I={TARGET_I}:TP={TARGET_TP}:LRA=11:print_format=json",
         "-f", "null", "-"],
        capture_output=True, text=True, encoding="utf-8", errors="replace",
    )
    err = p.stderr
    m = re.findall(r"\{[^{}]*\"input_i\"[\s\S]*?\}", err)
    if not m:
        return None
    try:
        return json.loads(m[-1])
    except json.JSONDecodeError:
        return None


def loudnorm_stage(measured):
    if not measured:
        return f"loudnorm=I={TARGET_I}:TP={TARGET_TP}:LRA=11"
    return (
        f"loudnorm=I={TARGET_I}:TP={TARGET_TP}:LRA=11"
        f":measured_I={measured['input_i']}"
        f":measured_TP={measured['input_tp']}"
        f":measured_LRA={measured['input_lra']}"
        f":measured_thresh={measured['input_thresh']}"
        f":offset={measured['target_offset']}"
        ":linear=true"
    )


def render(src, out_base, filters):
    pre = filters
    tmp_wav = out_base + ".pre.wav"
    cmd = ["ffmpeg", "-y", "-hide_banner", "-loglevel", "error", "-i", src]
    af = []
    if pre:
        af.append(pre)
    af.append(f"aresample={PROC_SR}")
    run(cmd + ["-af", ",".join(af), "-ac", "1", "-c:a", "pcm_s16le", tmp_wav])

    measured = measure_loudness(tmp_wav)
    final_af = [f"aresample={PROC_SR}", loudnorm_stage(measured), "aresample=44100"]

    wav_out = out_base + ".wav"
    run(["ffmpeg", "-y", "-hide_banner", "-loglevel", "error", "-i", tmp_wav,
         "-af", ",".join(final_af), "-ac", "1", "-c:a", "pcm_s16le", wav_out])

    mp3_out = out_base + ".mp3"
    run(["ffmpeg", "-y", "-hide_banner", "-loglevel", "error", "-i", wav_out,
         "-c:a", "libmp3lame", "-b:a", "192k", mp3_out])

    os.remove(tmp_wav)

    dur = subprocess.run(
        ["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", mp3_out],
        capture_output=True, text=True,
    ).stdout.strip()
    return mp3_out, float(dur) if dur else 0.0, measured


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--src", nargs="*", default=["outputs/test_recap.wav", "outputs/test_action.wav"])
    args = ap.parse_args()

    os.makedirs(OUT_DIR, exist_ok=True)
    report = {}

    for src in args.src:
        if not os.path.exists(src):
            print(f"[!] missing source: {src}")
            continue
        stem = os.path.splitext(os.path.basename(src))[0]
        for name, filters in VARIANTS.items():
            out_base = os.path.join(OUT_DIR, f"{stem}__{name}")
            print(f"[*] {stem} -> {name}")
            mp3, dur, measured = render(src, out_base, filters)
            key = os.path.basename(mp3)
            report[key] = {"source": src, "variant": name, "seconds": round(dur, 2)}
            print(f"    {mp3}  {dur:.2f}s")

    with open(os.path.join(OUT_DIR, "render_report.json"), "w", encoding="utf-8") as fh:
        json.dump(report, fh, indent=2)
    print(f"\n[+] {len(report)} files rendered")


if __name__ == "__main__":
    main()
