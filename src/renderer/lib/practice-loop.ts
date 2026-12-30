/**
 * One practice loop as a finished piece of audio: count-in, the passage at the chosen
 * speed, and whichever drums the app is playing, all in one buffer.
 *
 * Made in advance rather than played live for one reason: THE AUDIO ELEMENT IS THE ONLY
 * CLOCK (CLAUDE.md → Principles). A slowed recording and separately triggered drums would
 * be two clocks. In one file every drum is on its sample, `currentTime` is real time at
 * any speed, and judging needs no special cases: the latency offset and the hit windows
 * stay in real milliseconds because nothing is ever scaled at judge time.
 */

import type { DrumType } from "../../shared/types.js";
import { drumVoice } from "./drum-voices.js";
import type { ChartedNote, PlayNote } from "./play-notes.js";
import { notesIn, type Beats } from "./song-map.js";
import { findHits, stretch } from "./stretch.js";

export interface LoopDrum {
  /** Seconds in the recording. */
  audioTime: number;
  drumType: DrumType;
  midiNote: number;
  velocity: number;
}

export interface LoopSpec {
  /** The passage, in seconds of the recording. */
  from: number;
  to: number;
  /** Count-in, also in seconds of the recording: what comes just before `from`. */
  lead: number;
  /** 1 is full speed. */
  speed: number;
  /** Clicks, in seconds of the recording. The first beat of a bar is higher. */
  clicks: { time: number; first: boolean }[];
  /** Drums for the app to play. */
  drums: LoopDrum[];
  /** How loud the recording is. 0 leaves it out. */
  music: number;
}

export interface LoopChoice {
  /** The passage, in seconds of the recording. */
  from: number;
  to: number;
  speed: number;
  /** Drums the player plays. */
  pads: ReadonlySet<DrumType>;
  /** Drums the app plays. */
  guide: ReadonlySet<DrumType>;
  music: number;
  /** Click on every beat, not just while counting in. */
  click: boolean;
}

export interface Loop {
  spec: LoopSpec;
  /** The player's notes, in seconds into the loop. */
  mine: PlayNote[];
  /** Notes in the passage that aren't the player's, likewise. */
  others: PlayNote[];
  /** Where bars start, likewise. */
  bars: number[];
}

/**
 * @param all Every note of the chart: what the app plays from.
 * @param asked The ones at the player's difficulty: what they are asked for.
 */
export function planLoop(choice: LoopChoice, song: Beats, all: ChartedNote[], asked: PlayNote[]): Loop {
  const { from, to, speed, pads, guide, music, click } = choice;
  const { lead, clicks } = countIn(from, song);
  const spec: LoopSpec = {
    from,
    to,
    lead,
    speed,
    music,
    clicks,
    drums: notesIn(all, choice).filter((n) => guide.has(n.drumType)),
  };
  if (click) {
    const isBar = new Set(song.bars);
    for (const [i, time] of song.beats.entries()) {
      if (time > from - 0.01 && time < to - 0.01) clicks.push({ time, first: isBar.has(i) });
    }
  }
  const inLoop = ({ audioTime, drumType }: PlayNote): PlayNote => ({
    audioTime: toLoopTime(audioTime, spec),
    drumType,
  });
  const wanted = notesIn(asked, choice);
  return {
    spec,
    mine: wanted.filter((n) => pads.has(n.drumType)).map(inLoop),
    others: wanted.filter((n) => !pads.has(n.drumType)).map(inLoop),
    bars: song.bars
      .map((b) => song.beats[b])
      .filter((t) => t > from - lead - 0.01 && t < to + 0.01)
      .map((t) => toLoopTime(t, spec)),
  };
}

/** The bar before the passage, or four beats at its tempo when there is none. */
function countIn(from: number, { beats, bars }: Beats): Pick<LoopSpec, "lead" | "clicks"> {
  const first = beats.findIndex((b) => b > from - 0.05);
  const beatSec = first >= 0 && first + 1 < beats.length ? beats[first + 1] - beats[first] : 0.5;
  const bar = bars.filter((b) => b < first).at(-1);
  if (bar !== undefined && from - beats[bar] < 9 * beatSec) {
    const clicks = beats.slice(bar, first).map((time, i) => ({ time, first: i === 0 }));
    return { lead: from - beats[bar], clicks };
  }
  const clicks = [4, 3, 2, 1].map((n) => ({ time: from - n * beatSec, first: n === 4 }));
  return { lead: 4 * beatSec, clicks };
}

/** Silence after the passage, so a late last hit still counts. Real seconds. */
const TAIL_SEC = 0.35;

/** Seconds of the recording → seconds into the loop. */
export function toLoopTime(audioTime: number, spec: Pick<LoopSpec, "from" | "lead" | "speed">): number {
  return (audioTime - spec.from + spec.lead) / spec.speed;
}

/** Which stretch of the recording a loop needs, in seconds. May start below zero. */
export function loopSpan(spec: LoopSpec): { from: number; to: number } {
  return { from: spec.from - spec.lead, to: spec.to + TAIL_SEC * spec.speed };
}

/** Cut that stretch out, with silence where the recording hasn't started or has ended. */
export function cut(channels: Float32Array[], rate: number, from: number, to: number): Float32Array[] {
  const start = Math.round(from * rate);
  const length = Math.round((to - from) * rate);
  return channels.map((c) => {
    const out = new Float32Array(length);
    const a = Math.max(0, start);
    const b = Math.min(c.length, start + length);
    if (b > a) out.set(c.subarray(a, b), a - start);
    return out;
  });
}

/** @param recording Exactly the stretch `loopSpan` asks for, two channels. */
export function renderLoop(recording: Float32Array[], rate: number, spec: LoopSpec): Float32Array[] {
  const span = loopSpan(spec);
  const length = Math.round(((span.to - span.from) / spec.speed) * rate);
  let out = recording.map(() => new Float32Array(length));

  if (spec.music > 0) {
    const slowed = stretch(recording, rate, spec.speed, findHits(recording, rate));
    const leadIn = Math.max(1, toLoopTime(spec.from, spec) * rate);
    const fadeOut = 0.1 * rate;
    out = slowed.map((c) => {
      const music = new Float32Array(length);
      for (let i = 0; i < Math.min(length, c.length); i++) {
        // Under the count-in the band comes up from nothing, so the clicks lead.
        const gain = spec.music * Math.min(1, i / leadIn, (length - i) / fadeOut);
        music[i] = c[i] * gain;
      }
      return music;
    });
  }

  const add = (sound: Float32Array, audioTime: number, gain: number): void => {
    const at = Math.round(toLoopTime(audioTime, spec) * rate);
    for (const c of out) {
      for (let i = Math.max(0, -at); i < sound.length && at + i < length; i++) c[at + i] += sound[i] * gain;
    }
  };
  for (const { audioTime, drumType, midiNote, velocity } of spec.drums) {
    // Ghost notes stay audible, accents stand out.
    add(drumVoice(midiNote, drumType, rate), audioTime, 0.25 + 0.6 * (velocity / 127));
  }
  for (const { time, first } of spec.clicks) add(click(rate, first), time, first ? 0.6 : 0.4);

  // Turn it all down rather than let the loudest moment crackle.
  let peak = 0;
  for (const c of out) for (const v of c) peak = Math.max(peak, Math.abs(v));
  if (peak > 0.98) for (const c of out) for (let i = 0; i < c.length; i++) c[i] *= 0.98 / peak;
  return out;
}

/** The same sort of click calibration uses, so it sounds like "the app counting". */
function click(rate: number, first: boolean): Float32Array {
  const hz = first ? 1600 : 1100;
  return Float32Array.from(
    { length: Math.round(0.05 * rate) },
    (_, i) => Math.sin((2 * Math.PI * hz * i) / rate) * Math.exp((-180 * i) / rate),
  );
}
