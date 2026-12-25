"""The approved voice-processing chain, shared by the offline renderer and the server.

Decoded from `isaacverse voice presets.prfpset`, then adapted for clean synthetic
speech (see NOTES at the bottom). This module is the single source of truth: the
audition renderer and the live TTS server both import it, so what you auditioned
is exactly what ships.

Effect order follows Premiere's: compressor -> denoise -> de-esser -> EQ -> limiter.
"""


def noise_remover(strength=1.0):
    """`noise remover`: DeNoise Amount 19.9%.

    Premiere's DeNoise is spectral subtraction aimed at microphone hiss. Kokoro's
    output is clean digital audio, so there is nothing to subtract - and ffmpeg's
    spectral denoiser (afftdn) actively *adds* musical noise to clean speech
    (+7.6 dB measured in the gaps), audible as static. Represented here as a
    low-level expander that only rides the noise floor down and never touches speech.
    """
    return ["agate=threshold=0.0008:ratio=2:attack=5:release=150:detection=rms"]


def voice_enhancer(strength=1.0):
    """`voice enhancer`: two compressors + gentle EQ."""
    s = strength
    return [
        "highpass=f=54:poles=2",
        f"equalizer=f=95:t=q:w=0.8:g={1.0 * s:.2f}",
        f"equalizer=f=266:t=q:w=0.8:g={-0.9 * s:.2f}",
        # Single-band Compressor: threshold 0.833 -> -10 dB, ratio 0.379 -> ~3:1
        "acompressor=threshold=-10dB:ratio=3:attack=2:release=110:knee=3:makeup=1",
        # Dynamics Processing: soft 2:1 leveling, RMS detector
        "acompressor=threshold=-24dB:ratio=1.8:attack=12:release=220:knee=6",
        # high shelf was +4 dB @ 15 kHz (above Nyquist at 24 k) -> reseated
        f"highshelf=f=9000:g={2.0 * s:.2f}",
    ]


def movie_trailer(strength=1.0):
    """`movie trailer voice`: limiter + boost + compressor + denoise + deesser + EQ.

    The EQ must come after the de-esser or the +5.3 dB air shelf gets swallowed by
    the sibilance reduction.
    """
    s = strength
    return [
        "acompressor=threshold=-10dB:ratio=3:attack=1:release=80:knee=2:makeup=1",
        "agate=threshold=0.0008:ratio=2:attack=5:release=150:detection=rms",
        "deesser=i=0.20:m=0.30:f=0.5",
        "highpass=f=45:poles=2",
        f"lowshelf=f=88:g={2.6 * s:.2f}:t=q:w=0.7",
        f"equalizer=f=260:t=q:w=1.0:g={-1.25 * s:.2f}",
        f"highshelf=f=10200:g={5.3 * s:.2f}:t=o:w=1.0",
        f"volume={0.7 * s:.2f}dB",
        "alimiter=limit=0.97:attack=5:release=60:level=disabled",
    ]


def chain(*parts):
    out = []
    for p in parts:
        out.extend(p() if callable(p) else p)
    return ",".join(out)


#: The approved sound: all three presets, full strength.
V2_FULL = chain(noise_remover, voice_enhancer, movie_trailer)

#: Every variant used on the audition page.
VARIANTS = {
    "v0_raw": "",
    "v1_enhanced": chain(noise_remover, voice_enhancer),
    "v2_full": V2_FULL,
    "v3_full_soft": chain(
        noise_remover,
        lambda: voice_enhancer(0.6),
        lambda: movie_trailer(0.45),
    ),
    "v4_trailer_only": chain(movie_trailer),
}

DESCRIPTIONS = {
    "v0_raw": "Untouched clone - level-matched only",
    "v1_enhanced": "noise remover + voice enhancer",
    "v2_full": "noise remover + voice enhancer + movie trailer voice",
    "v3_full_soft": "same three presets, dialled back ~50%",
    "v4_trailer_only": "movie trailer voice on its own",
}

# NOTES - deliberate deviations from the raw preset file:
#   1. DeNoise's spectral subtraction -> low-level gate. Nothing to remove from TTS;
#      spectral subtraction only added artifacts.
#   2. Trailer high-pass 63 Hz -> 45 Hz. At 63 Hz it cancelled the low-shelf weight,
#      and synthetic speech has no room rumble.
#   3. Enhancer air shelf 15 kHz -> 9 kHz. The voice is 24 kHz (Nyquist 12 kHz), so
#      the original sat entirely above the audible band.
#   4. Premiere stores EQ values 0-1 normalised; decoded across 20 Hz-20 kHz and
#      +/-20 dB. Each effect was triplicated in the file (one copy per channel).
