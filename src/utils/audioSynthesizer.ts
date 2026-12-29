import { BgmTheme, SfxType } from '../types/recap';
import { sfxHintForTransition } from './transitionDirector';

/*
 * Transition ↔ optional SFX pairing notes (preview only; OFF by default):
 *   whip-zoom / whip-left / slide-up / slide-down / zoom-through → whoosh
 *   flash-cut / slash-wipe                                        → sword_clash (short, gentle)
 *   dip-to-black                                                  → dramatic_chord (low, soft)
 *   glitch-reset                                                  → whoosh (short)
 *   cross-fade / blur-dissolve / hard-cut                         → none
 * Transition SFX are played at ~35% gain so narration stays 100% clear, and
 * `playTransitionSfx` is a no-op until `setTransitionSfxEnabled(true)` is set.
 */
class StudioAudioEngine {
  private ctx: AudioContext | null = null;
  private bgmGainNode: GainNode | null = null;
  private sfxGainNode: GainNode | null = null;
  private masterGainNode: GainNode | null = null;
  private activeBgmOscillators: OscillatorNode[] = [];
  private isBgmPlaying = false;
  private currentBgmTheme: BgmTheme = 'none';
  private targetBgmVolume = 0.25;
  private isDucked = false;
  private sfxBaseVolume = 0.6;
  private transitionSfxEnabled = false;

  private initContext() {
    if (!this.ctx) {
      const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
      this.ctx = new AudioCtx();

      this.masterGainNode = this.ctx.createGain();
      this.masterGainNode.gain.value = 1.0;
      this.masterGainNode.connect(this.ctx.destination);

      this.bgmGainNode = this.ctx.createGain();
      this.bgmGainNode.gain.value = this.targetBgmVolume;
      this.bgmGainNode.connect(this.masterGainNode);

      this.sfxGainNode = this.ctx.createGain();
      this.sfxGainNode.gain.value = this.sfxBaseVolume;
      this.sfxGainNode.connect(this.masterGainNode);
    }

    if (this.ctx.state === 'suspended') {
      this.ctx.resume();
    }
  }

  public setVolumes(bgmVol: number, sfxVol: number) {
    this.targetBgmVolume = Math.max(0, Math.min(1, bgmVol));
    if (this.bgmGainNode && this.ctx) {
      const effectiveVol = this.isDucked ? this.targetBgmVolume * 0.25 : this.targetBgmVolume;
      this.bgmGainNode.gain.setTargetAtTime(effectiveVol, this.ctx.currentTime, 0.05);
    }
    this.sfxBaseVolume = Math.max(0, Math.min(1, sfxVol));
    if (this.sfxGainNode && this.ctx) {
      this.sfxGainNode.gain.setTargetAtTime(this.sfxBaseVolume, this.ctx.currentTime, 0.05);
    }
  }

  /** Opt-in switch for soft transition SFX during Studio preview (default OFF). */
  public setTransitionSfxEnabled(enabled: boolean) {
    this.transitionSfxEnabled = enabled;
  }

  /**
   * Optional gentle SFX paired with a scene transition. No-op unless the
   * operator enabled transition SFX; plays at a fraction of the SFX bus volume
   * so the narration stays completely clear.
   */
  public playTransitionSfx(transition: string | null | undefined, gainScale = 0.35) {
    if (!this.transitionSfxEnabled) return;
    const hint = sfxHintForTransition(transition);
    if (hint === 'none') return;
    this.initContext();
    if (!this.ctx || !this.sfxGainNode) return;
    const scale = Math.max(0.05, Math.min(1, gainScale));
    const gentle = Math.min(this.sfxGainNode.gain.value, this.sfxBaseVolume * scale) || this.sfxBaseVolume * scale;
    try {
      this.sfxGainNode.gain.setValueAtTime(gentle, this.ctx.currentTime);
    } catch {}
    this.playSfx(hint);
    const restoreMs =
      hint === 'dramatic_chord' ? 1750 : hint === 'tension_riser' ? 1450 : hint === 'whoosh' ? 480 : 430;
    window.setTimeout(() => {
      try {
        if (this.sfxGainNode && this.ctx) {
          this.sfxGainNode.gain.setTargetAtTime(this.sfxBaseVolume, this.ctx.currentTime, 0.05);
        }
      } catch {}
    }, restoreMs);
  }

  /**
   * Auto-Ducking: Smoothly decreases BGM volume when narrator speaks
   */
  public duckBgm(duck: boolean) {
    this.isDucked = duck;
    if (!this.ctx || !this.bgmGainNode) return;
    const now = this.ctx.currentTime;
    const targetGain = duck ? this.targetBgmVolume * 0.22 : this.targetBgmVolume;
    this.bgmGainNode.gain.setTargetAtTime(targetGain, now, 0.12);
  }

  /**
   * Starts synthesizing ambient/cinematic BGM loop based on theme
   */
  public playBgm(theme: BgmTheme) {
    this.initContext();
    if (this.currentBgmTheme === theme && this.isBgmPlaying) return;

    this.stopBgm();
    if (theme === 'none' || !this.ctx || !this.bgmGainNode) return;

    this.currentBgmTheme = theme;
    this.isBgmPlaying = true;

    const ctx = this.ctx;
    const now = ctx.currentTime;

    if (theme === 'epic_action') {
      // Epic Driving Cinematic Progression (D minor -> Bb -> C -> A)
      const baseFreqs = [73.42, 58.27, 65.41, 55.0]; // D2, Bb1, C2, A1
      let chordIndex = 0;

      const playChord = () => {
        if (!this.isBgmPlaying || !this.ctx) return;
        const root = baseFreqs[chordIndex % baseFreqs.length];
        chordIndex++;

        // Sub bass oscillator
        const sub = ctx.createOscillator();
        sub.type = 'sawtooth';
        sub.frequency.setValueAtTime(root, ctx.currentTime);

        // Lowpass filter for warm punch
        const filter = ctx.createBiquadFilter();
        filter.type = 'lowpass';
        filter.frequency.setValueAtTime(320, ctx.currentTime);

        const chordGain = ctx.createGain();
        chordGain.gain.setValueAtTime(0.01, ctx.currentTime);
        chordGain.gain.exponentialRampToValueAtTime(0.18, ctx.currentTime + 0.3);
        chordGain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 3.8);

        sub.connect(filter);
        filter.connect(chordGain);
        chordGain.connect(this.bgmGainNode!);

        sub.start();
        sub.stop(ctx.currentTime + 4.0);
        this.activeBgmOscillators.push(sub);

        // Pad oscillator
        const pad = ctx.createOscillator();
        pad.type = 'triangle';
        pad.frequency.setValueAtTime(root * 2.0, ctx.currentTime);

        const padGain = ctx.createGain();
        padGain.gain.setValueAtTime(0.01, ctx.currentTime);
        padGain.gain.exponentialRampToValueAtTime(0.12, ctx.currentTime + 0.5);
        padGain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 3.8);

        pad.connect(padGain);
        padGain.connect(this.bgmGainNode!);

        pad.start();
        pad.stop(ctx.currentTime + 4.0);
        this.activeBgmOscillators.push(pad);

        setTimeout(playChord, 3600);
      };

      playChord();
    } else if (theme === 'dark_suspense') {
      // Dark Suspense / Dungeon Crawler Atmosphere
      const osc = ctx.createOscillator();
      osc.type = 'sawtooth';
      osc.frequency.setValueAtTime(48.99, now); // G1 sub drone

      const filter = ctx.createBiquadFilter();
      filter.type = 'lowpass';
      filter.frequency.setValueAtTime(160, now);

      const lfo = ctx.createOscillator();
      lfo.frequency.setValueAtTime(0.2, now); // slow 0.2Hz sweep
      const lfoGain = ctx.createGain();
      lfoGain.gain.setValueAtTime(40, now);
      lfo.connect(lfoGain);
      lfoGain.connect(filter.frequency);

      osc.connect(filter);
      filter.connect(this.bgmGainNode);

      osc.start();
      lfo.start();
      this.activeBgmOscillators.push(osc, lfo);
    } else if (theme === 'hype_combat') {
      // Fast High-Energy Recap Combat Drive
      const step = () => {
        if (!this.isBgmPlaying || !this.ctx) return;
        const osc = ctx.createOscillator();
        osc.type = 'square';
        osc.frequency.setValueAtTime(65.41, ctx.currentTime); // C2

        const g = ctx.createGain();
        g.gain.setValueAtTime(0.15, ctx.currentTime);
        g.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.22);

        const f = ctx.createBiquadFilter();
        f.type = 'lowpass';
        f.frequency.setValueAtTime(450, ctx.currentTime);

        osc.connect(f);
        f.connect(g);
        g.connect(this.bgmGainNode!);

        osc.start();
        osc.stop(ctx.currentTime + 0.25);
        this.activeBgmOscillators.push(osc);

        setTimeout(step, 400);
      };
      step();
    } else if (theme === 'ambient_lore') {
      // Gentle mystical pad
      const drone = ctx.createOscillator();
      drone.type = 'sine';
      drone.frequency.setValueAtTime(110.0, now); // A2

      const droneGain = ctx.createGain();
      droneGain.gain.setValueAtTime(0.15, now);

      drone.connect(droneGain);
      droneGain.connect(this.bgmGainNode);
      drone.start();
      this.activeBgmOscillators.push(drone);
    }
  }

  public stopBgm() {
    this.isBgmPlaying = false;
    this.currentBgmTheme = 'none';
    for (const osc of this.activeBgmOscillators) {
      try {
        osc.stop();
        osc.disconnect();
      } catch {}
    }
    this.activeBgmOscillators = [];
  }

  /**
   * Synthesizes impactful recap channel sound effects (Whoosh, 808 Impact Boom, Sword Clash)
   */
  public playSfx(type: SfxType) {
    if (type === 'none') return;
    this.initContext();
    if (!this.ctx || !this.sfxGainNode) return;

    const ctx = this.ctx;
    const now = ctx.currentTime;

    if (type === 'whoosh') {
      // White Noise Transition Whoosh
      const bufferSize = ctx.sampleRate * 0.4;
      const buffer = ctx.createBuffer(1, bufferSize, ctx.sampleRate);
      const data = buffer.getChannelData(0);
      for (let i = 0; i < bufferSize; i++) {
        data[i] = Math.random() * 2 - 1;
      }

      const noise = ctx.createBufferSource();
      noise.buffer = buffer;

      const filter = ctx.createBiquadFilter();
      filter.type = 'bandpass';
      filter.frequency.setValueAtTime(200, now);
      filter.frequency.exponentialRampToValueAtTime(2800, now + 0.2);
      filter.frequency.exponentialRampToValueAtTime(400, now + 0.38);

      const gain = ctx.createGain();
      gain.gain.setValueAtTime(0.01, now);
      gain.gain.linearRampToValueAtTime(0.45, now + 0.18);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.4);

      noise.connect(filter);
      filter.connect(gain);
      gain.connect(this.sfxGainNode);

      noise.start(now);
    } else if (type === 'sword_clash') {
      // Metallic attack impact
      const osc1 = ctx.createOscillator();
      const osc2 = ctx.createOscillator();
      osc1.type = 'sawtooth';
      osc2.type = 'square';
      osc1.frequency.setValueAtTime(1400, now);
      osc2.frequency.setValueAtTime(1750, now);

      const gain = ctx.createGain();
      gain.gain.setValueAtTime(0.6, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.35);

      osc1.connect(gain);
      osc2.connect(gain);
      gain.connect(this.sfxGainNode);

      osc1.start(now);
      osc2.start(now);
      osc1.stop(now + 0.4);
      osc2.stop(now + 0.4);
    } else if (type === 'dramatic_chord') {
      // Suspense hit
      const freqs = [130.81, 155.56, 196.0, 246.94]; // C minor 7
      freqs.forEach(f => {
        const osc = ctx.createOscillator();
        osc.type = 'sawtooth';
        osc.frequency.setValueAtTime(f, now);

        const filter = ctx.createBiquadFilter();
        filter.type = 'lowpass';
        filter.frequency.setValueAtTime(600, now);

        const g = ctx.createGain();
        g.gain.setValueAtTime(0.2, now);
        g.gain.exponentialRampToValueAtTime(0.001, now + 1.6);

        osc.connect(filter);
        filter.connect(g);
        g.connect(this.sfxGainNode!);

        osc.start(now);
        osc.stop(now + 1.7);
      });
    } else if (type === 'tension_riser') {
      const osc = ctx.createOscillator();
      osc.type = 'sawtooth';
      osc.frequency.setValueAtTime(120, now);
      osc.frequency.exponentialRampToValueAtTime(880, now + 1.2);

      const gain = ctx.createGain();
      gain.gain.setValueAtTime(0.1, now);
      gain.gain.linearRampToValueAtTime(0.5, now + 1.1);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 1.3);

      osc.connect(gain);
      gain.connect(this.sfxGainNode);
      osc.start(now);
      osc.stop(now + 1.4);
    }
  }

  /**
   * Plays a pleasant studio completion chime when slicing or generation finishes
   */
  public playSuccessChime() {
    this.initContext();
    if (!this.ctx || !this.masterGainNode) return;

    const ctx = this.ctx;
    const now = ctx.currentTime;
    const notes = [523.25, 659.25, 783.99, 1046.50]; // C5, E5, G5, C6 (Major arpeggio)

    notes.forEach((freq, idx) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();

      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, now + idx * 0.08);

      gain.gain.setValueAtTime(0.001, now + idx * 0.08);
      gain.gain.linearRampToValueAtTime(0.25, now + idx * 0.08 + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + idx * 0.08 + 0.6);

      osc.connect(gain);
      gain.connect(this.masterGainNode!);

      osc.start(now + idx * 0.08);
      osc.stop(now + idx * 0.08 + 0.65);
    });
  }

  public getAudioContext(): AudioContext | null {
    this.initContext();
    return this.ctx;
  }
}

export const studioAudio = new StudioAudioEngine();
