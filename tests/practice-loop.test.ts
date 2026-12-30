import { describe, expect, it } from "vitest";

import { subtractStem } from "../src/renderer/lib/backing.js";
import { cut, planLoop, renderLoop, toLoopTime, type LoopSpec } from "../src/renderer/lib/practice-loop.js";
import { stretch } from "../src/renderer/lib/stretch.js";

const RATE = 44100;

function noise(length: number, seed: number): Float32Array {
  let x = seed;
  return Float32Array.from({ length }, () => {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    return x / 2 ** 31 - 1;
  });
}

/** Short noise bursts at these times. */
function hits(times: number[], sec: number, seed = 7): Float32Array {
  const out = new Float32Array(sec * RATE);
  const burst = noise(2000, seed);
  for (const t of times) {
    for (let i = 0; i < burst.length; i++) out[Math.round(t * RATE) + i] += burst[i] * Math.exp(-i / 300);
  }
  return out;
}

const firstLoud = (x: Float32Array, from: number): number => {
  for (let i = Math.round(from * RATE); i < x.length; i++) if (Math.abs(x[i]) > 0.2) return i / RATE;
  return Infinity;
};

const spec: LoopSpec = {
  from: 10,
  to: 14,
  lead: 2,
  speed: 0.5,
  clicks: [],
  drums: [],
  music: 0,
};

describe("stretch", () => {
  it("keeps every hit on time at half speed", () => {
    const times = [0.5, 1, 1.25, 1.5, 2.2, 3];
    const x = hits(times, 4);
    const [y] = stretch([x], RATE, 0.5, times);
    expect(y.length).toBeCloseTo(8 * RATE, -3);
    for (const t of times) expect(Math.abs(firstLoud(y, t * 2 - 0.05) - firstLoud(x, t - 0.02) * 2)).toBeLessThan(0.004);
  });

  it("keeps the pitch", () => {
    const tone = Float32Array.from({ length: 2 * RATE }, (_, i) => Math.sin((2 * Math.PI * 440 * i) / RATE));
    const [y] = stretch([tone], RATE, 0.6, []);
    let crossings = 0;
    for (let i = RATE; i < 2 * RATE; i++) if (y[i - 1] < 0 && y[i] >= 0) crossings++;
    expect(Math.abs(crossings - 440)).toBeLessThan(6);
  });
});

describe("renderLoop", () => {
  it("puts each drum exactly where the notes say it is", () => {
    const drums = [{ audioTime: 11.5, drumType: "snare" as const, midiNote: 38, velocity: 127 }];
    const silence = [0, 1].map(() => new Float32Array(1));
    const [left] = renderLoop(silence, RATE, { ...spec, drums });
    const at = left.findIndex((v) => v !== 0) / RATE;
    expect(toLoopTime(11.5, spec)).toBe(7);
    expect(Math.abs(at - 7)).toBeLessThan(0.0005);
    expect(left.length / RATE).toBeCloseTo((2 + 4) / 0.5 + 0.35, 2);
  });

  it("plays silence before the recording begins", () => {
    const [x] = cut([new Float32Array(RATE).fill(1)], RATE, -0.5, 0.5);
    expect([x.length, x[0], x[RATE / 2 - 1], x[RATE / 2]]).toEqual([RATE, 0, 0, 1]);
  });
});

describe("planLoop", () => {
  const beats = Array.from({ length: 41 }, (_, i) => i / 2);
  const song = { beats, bars: beats.flatMap((_, i) => (i % 4 === 0 ? [i] : [])) };
  const notes = beats.flatMap((audioTime, i) => [
    { audioTime, drumType: "hihat" as const, midiNote: 42, velocity: 90 },
    { audioTime, drumType: i % 2 ? ("snare" as const) : ("kick" as const), midiNote: i % 2 ? 38 : 36, velocity: 90 },
  ]);
  const choice = {
    from: 4,
    to: 8,
    speed: 0.5,
    pads: new Set(["hihat" as const]),
    guide: new Set(["kick" as const, "snare" as const]),
    music: 1,
    click: false,
  };

  it("counts in one bar, and asks only for the pads chosen", () => {
    const { spec, mine, others, bars } = planLoop(choice, song, notes, notes);
    expect(spec.lead).toBe(2);
    expect(spec.clicks.map((c) => [c.time, c.first])).toEqual([[2, true], [2.5, false], [3, false], [3.5, false]]);
    // Real seconds from the start of the loop: a 4s count-in, then twice as long as written.
    expect(mine.map((n) => n.audioTime)).toEqual([4, 5, 6, 7, 8, 9, 10, 11]);
    expect(new Set(others.map((n) => n.drumType))).toEqual(new Set(["kick", "snare"]));
    expect(spec.drums).toHaveLength(8);
    expect(bars).toEqual([0, 4, 8, 12]);
  });

  it("counts in four even when the song starts here", () => {
    const { spec } = planLoop({ ...choice, from: 0, to: 4 }, song, notes, notes);
    expect(spec.lead).toBe(2);
    expect(spec.clicks.map((c) => c.time)).toEqual([-2, -1.5, -1, -0.5]);
  });
});

describe("subtractStem", () => {
  const beats = Array.from({ length: 24 }, (_, i) => 0.25 + i / 2);
  const drums = hits(beats, 13);
  const band = Float32Array.from({ length: drums.length }, (_, i) => 0.3 * Math.sin(i / 20) + 0.2 * Math.sin(i / 7));
  const mix = band.map((v, i) => v + drums[i]);

  it("removes drums that arrive late and at another level", () => {
    const late = new Float32Array(drums.length);
    late.set(drums.subarray(0, drums.length - 1105).map((v) => v / 1.4), 1105);
    const out = subtractStem([mix, mix], [late, late], RATE);
    const left = out![0].subarray(0, 11 * RATE).reduce((m, v, i) => Math.max(m, Math.abs(v - band[i])), 0);
    expect(left).toBeLessThan(0.03);
  });

  it("refuses a stem from another song", () => {
    const other = hits(beats.map((t) => t * 1.13 + 0.1).filter((t) => t < 12), 13, 99);
    expect(subtractStem([mix, mix], [other, other], RATE)).toBeNull();
  });
});
