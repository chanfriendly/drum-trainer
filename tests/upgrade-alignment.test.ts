/** Songs synced by the July build must land exactly where they did then. */

import { describe, expect, it } from "vitest";

import { chartTimeToAudioTime } from "../src/renderer/lib/alignment.js";
import type { SongAlignment } from "../src/shared/types.js";
import { upgradeAlignment } from "../src/shared/upgrade-alignment.js";

const line: SongAlignment = { offsetMs: 7580, tempoScale: 0.98, source: "auto", confidence: 2 };
const saved = (warp: unknown) => ({ ...line, warp }) as SongAlignment;

describe("upgradeAlignment", () => {
  it("reproduces the old map inside, between and beyond the anchors", () => {
    const now = upgradeAlignment(
      saved([
        { chartSec: 40, extraMs: 125 },
        { chartSec: 45, extraMs: 25 },
        { chartSec: 60, extraMs: -200 },
      ]),
    );
    const extraMs = { 0: 125, 40: 125, 42.5: 75, 45: 25, 52.5: -87.5, 60: -200, 200: -200 };
    for (const [at, extra] of Object.entries(extraMs)) {
      const t = Number(at);
      expect(chartTimeToAudioTime(t, now)).toBeCloseTo(t * 0.98 + (7580 + extra) / 1000, 9);
    }
  });

  it("handles a single anchor and an empty list", () => {
    const one = upgradeAlignment(saved([{ chartSec: 5, extraMs: 100 }]));
    expect(chartTimeToAudioTime(50, one)).toBeCloseTo(50 * 0.98 + 7.68, 9);
    expect(upgradeAlignment(saved([]))).toEqual(line);
  });

  it("leaves current alignments alone", () => {
    const current = { ...line, warp: { anchors: [[0, 1], [10, 11]] as [number, number][], skip: [] } };
    expect(upgradeAlignment(current)).toBe(current);
    expect(upgradeAlignment(line)).toBe(line);
  });
});
