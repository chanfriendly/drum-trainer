/**
 * The app's own drum kit, made from noise and sine sweeps, for playing the parts of a
 * chart the player isn't. The same recipe as scripts/render-test-song.py.
 *
 * Synthesised rather than sampled: nothing to license or ship, and the sharp attack is
 * what a practicing drummer needs from it.
 */

import type { DrumType } from "../../shared/types.js";

/** Which sound for a lane whose exact drum we don't know. */
const LANE_NOTE: Record<DrumType, number> = { kick: 36, snare: 38, hihat: 42, tom: 45, crash: 49, ride: 51 };

/** General MIDI toms, low to high, in Hz. */
const TOM_HZ: Record<number, number> = { 41: 85, 43: 95, 45: 110, 47: 135, 48: 160, 50: 190, 58: 85 };

const cache = new Map<string, Float32Array>();

/** One hit at full strength, mono. Peaks near 1 for a kick, less for the rest. */
export function drumVoice(midiNote: number, drumType: DrumType, sampleRate: number): Float32Array {
  const key = `${known(midiNote, drumType) ? midiNote : LANE_NOTE[drumType]}@${sampleRate}`;
  let voice = cache.get(key);
  if (!voice) {
    voice = make(known(midiNote, drumType) ? midiNote : LANE_NOTE[drumType], sampleRate);
    cache.set(key, voice);
  }
  return voice;
}

/**
 * The player may have put a tambourine on the hi-hat lane. Then it should sound like the
 * lane they'd hit, so a note only picks its own voice if that voice belongs to the lane.
 */
function known(note: number, drumType: DrumType): boolean {
  if (drumType === "tom") return note in TOM_HZ;
  return drumType === "hihat" && (note === 46 || note === 26);
}

function make(note: number, rate: number): Float32Array {
  const noise = noiseSource();
  /** `decay`: how many e-foldings the sound falls by over its length. */
  const render = (sec: number, decay: number, wave: (t: number, i: number) => number): Float32Array => {
    const n = Math.round(sec * rate);
    const attack = Math.max(1, Math.round(0.0008 * rate));
    return Float32Array.from(
      { length: n },
      (_, i) => wave(i / rate, i) * Math.exp((-decay * i) / n) * Math.min(1, i / attack),
    );
  };
  /** Noise with the lows taken out. */
  const hiss = (cutoff: number): (() => number) => {
    const a = Math.exp((-2 * Math.PI * cutoff) / rate);
    let low = 0;
    return () => {
      const x = noise();
      low = a * low + (1 - a) * x;
      return x - low;
    };
  };
  /** A pitch that falls from `from` to `to`, which is what reads as a struck skin. */
  const drop = (from: number, to: number, speed: number): ((t: number) => number) => {
    let phase = 0;
    return (t) => {
      phase += (2 * Math.PI * (to + (from - to) * Math.exp(-t * speed))) / rate;
      return Math.sin(phase);
    };
  };

  if (note in TOM_HZ) {
    const hz = TOM_HZ[note];
    const [skin, stick] = [drop(hz * 1.35, hz, 16), hiss(2000)];
    return render(0.4, 9, (t) => 0.8 * skin(t) + 0.25 * stick() * Math.exp(-t * 200));
  }
  switch (note) {
    case 36: {
      const [body, beater] = [drop(120, 45, 28), hiss(1000)];
      return render(0.3, 7, (t) => 0.9 * body(t) + 0.35 * beater() * Math.exp(-t * 300));
    }
    case 38: {
      const rattle = hiss(1200);
      const tone = (t: number): number =>
        Math.sin(2 * Math.PI * 190 * t) + Math.sin(2 * Math.PI * 280 * t);
      return render(0.22, 9, (t) => 0.28 * tone(t) + 0.6 * rattle());
    }
    case 49: {
      const shimmer = hiss(4000);
      return render(1.4, 5, () => 0.45 * shimmer());
    }
    case 51: {
      const wash = hiss(5500);
      const bell = (t: number): number => Math.sin(2 * Math.PI * 2400 * t) * Math.exp(-t * 30);
      return render(0.6, 8, (t) => 0.2 * bell(t) + 0.28 * wash());
    }
    case 26:
    case 46: {
      const open = hiss(7000);
      return render(0.3, 5, () => 0.42 * open());
    }
    default: {
      const closed = hiss(7000);
      return render(0.06, 6, () => 0.42 * closed());
    }
  }
}

/** The same noise every time, so the same loop is always the same sound. */
function noiseSource(): () => number {
  let seed = 1729;
  return () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 2 ** 31 - 1;
  };
}
