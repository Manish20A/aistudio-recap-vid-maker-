import os
import sys
import torch
import soundfile as sf

# Fix Windows console UTF-8 output encoding
if hasattr(sys.stdout, 'reconfigure'):
    sys.stdout.reconfigure(encoding='utf-8')

from inno_kokoro.enroll import Tuner, enroll, read
from kokoro import KPipeline

def synthesize_sentence(pipe: KPipeline, voice_pack: torch.Tensor, text: str, output_path: str):
    """Generate audio file for a given speech script and save to outputs/."""
    generator = pipe(text, voice=voice_pack)
    audio_segments = []
    for result in generator:
        if result.audio is not None:
            audio_segments.append(result.audio)
            
    if not audio_segments:
        raise RuntimeError(f"Speech generation failed for: {text}")

    if isinstance(audio_segments[0], torch.Tensor):
        final_audio = torch.cat(audio_segments, dim=0).numpy()
    else:
        final_audio = audio_segments[0]

    sf.write(output_path, final_audio, 24000)
    print(f"  [+] Output generated successfully: {output_path}")

def main():
    print("=" * 60)
    print("🎙️ Kokoro Voice Clone Tuner (remsky/kokoro-inno-clone-tuner)")
    print("=" * 60)

    # 1. Target reference WAV audio in inputs/
    wav_path = os.path.join("inputs", "reference_voice.wav")
    if not os.path.exists(wav_path):
        raise FileNotFoundError(f"Reference voice audio file not found at: {wav_path}")

    print(f"[*] Found reference voice audio: {wav_path}")

    # 2. Initialize tuner and enroll voice using inno-kokoro clone tuner
    print("[*] Loading Kokoro tuner model weights from HuggingFace (remsky/kokoro-inno-clone-tuner)...")
    tuner = Tuner()

    print("[*] Enrolling speaker voice embedding...")
    audio_data, sr = read(wav_path)
    voice_pack, enroll_info = enroll(audio_data, sr, tuner, head=True)

    print(f"[+] Voice enrollment complete!")

    # Save voice pack tensor
    os.makedirs("voices", exist_ok=True)
    voice_pack_path = os.path.join("voices", "cloned_voice.pt")
    torch.save(voice_pack, voice_pack_path)
    print(f"[+] Voice pack tensor saved to: {voice_pack_path}")

    # 3. Initialize Kokoro pipeline
    print("[*] Initializing Kokoro TTS synthesis pipeline...")
    pipe = KPipeline(lang_code="a")

    os.makedirs("outputs", exist_ok=True)

    # 4 Distinct Scripts & Outputs
    scripts = [
        (
            "outputs/cloned_audiobook.wav",
            "Output 1 - Audiobook Narration",
            "Chapter 1: The journey into artificial intelligence begins with a single step into deep neural synthesis."
        ),
        (
            "outputs/cloned_tutorial.wav",
            "Output 2 - Video Tutorial Voiceover",
            "Welcome back! In this quick tutorial, we are deploying a zero-shot voice cloning pipeline in under sixty seconds."
        ),
        (
            "outputs/cloned_assistant.wav",
            "Output 3 - AI Voice Assistant",
            "Hello! I am your personalized voice assistant. How may I assist you with your creative workflow today?"
        ),
        (
            "outputs/cloned_keynote.wav",
            "Output 4 - Keynote Presentation",
            "Ladies and gentlemen, today we are witnessing a milestone transformation in real-time neural speech generation."
        )
    ]

    print("\n🚀 Generating 4 Cloned Voice Audio Outputs:")
    print("-" * 55)
    for output_file, label, script_text in scripts:
        print(f"[*] Generating {label}...")
        print(f"    Script: \"{script_text}\"")
        synthesize_sentence(pipe, voice_pack, script_text, output_file)
        print("-" * 55)

    print("\n🎉 All 4 voice outputs generated successfully in outputs/ directory!")

if __name__ == "__main__":
    main()
