import { describe, expect, it } from "vitest";

import { buildSteps, isClean, nextMove, summarize, Waiter, type Rep } from "../src/renderer/lib/coach.js";
import { Judge } from "../src/renderer/lib/judge.js";
import { byPiece, weakest } from "../src/renderer/lib/weak-spots.js";
import type { DrumType } from "../src/shared/types.js";

const rep = (hit: number, inTime = hit, total = 20): Rep => ({ total, hit, inTime, leanMs: 0, perDrum: [] });

describe("nextMove", () => {
  it("moves up after two clean times in a row, not one", () => {
    expect(nextMove([rep(19)])).toBe("again");
    expect(nextMove([rep(19), rep(12)])).toBe("again");
    expect(nextMove([rep(12), rep(19), rep(18)])).toBe("up");
  });

  it("wants the hits in time, not only made", () => {
    expect(isClean(rep(20, 10))).toBe(false);
    expect(isClean(rep(18, 12))).toBe(true);
  });

  it("eases off when it falls apart twice, but not for someone who isn't playing", () => {
    expect(nextMove([rep(8), rep(5)])).toBe("down");
    expect(nextMove([rep(0), rep(0), rep(0)])).toBe("again");
    expect(nextMove([rep(19), rep(0), rep(19)])).toBe("up");
  });
});

describe("summarize", () => {
  it("says which drum is early", () => {
    const judge = new Judge(
      [1, 2, 3].flatMap((audioTime) => [
        { audioTime, drumType: "kick" as const },
        { audioTime, drumType: "snare" as const },
      ]),
      { perfectMs: 25, goodMs: 50, edgeMs: 100 },
    );
    for (const s of [1, 2, 3]) judge.hit("kick", s * 1000 - 60);
    judge.hit("snare", 1010);
    judge.finish();
    const { total, hit, inTime, perDrum } = summarize(judge.notes);
    expect([total, hit, inTime]).toEqual([6, 4, 1]);
    expect(perDrum).toMatchObject([
      { drumType: "kick", hit: 3, leanMs: -60 },
      { drumType: "snare", hit: 1, leanMs: 10 },
    ]);
  });
});

describe("buildSteps", () => {
  const show = (counts: Partial<Record<DrumType, number>>): string[] =>
    buildSteps(counts).map((s) => `${s.pads.join("+") || "listen"} ${s.speed}`);

  it("starts with the hand that keeps time, then the kick, then adds one drum at a time", () => {
    expect(show({ ride: 32, kick: 8, snare: 8, hihat: 2 })).toEqual([
      "listen 1",
      "ride 0.5",
      "kick 0.5",
      "ride+kick 0.5",
      "ride+kick 0.6",
      "ride+kick 0.7",
      "ride+kick+snare 0.7",
      "ride+kick+snare 0.8",
      "ride+kick+snare+hihat 0.8",
      "ride+kick+snare+hihat 0.9",
      "ride+kick+snare+hihat 1",
    ]);
  });

  it("never repeats a step or asks for a drum that isn't there", () => {
    for (const counts of [{ kick: 9 }, { hihat: 9, snare: 4 }, { tom: 20, kick: 4, snare: 2 }]) {
      const steps = show(counts);
      expect(new Set(steps).size).toBe(steps.length);
      expect(steps.at(-1)).toMatch(/ 1$/);
      expect(buildSteps(counts).at(-1)?.pads.sort()).toEqual(Object.keys(counts).sort());
    }
  });
});

describe("Waiter", () => {
  const notes = [
    { audioTime: 1, drumType: "kick" as const },
    { audioTime: 1.01, drumType: "hihat" as const },
    { audioTime: 1.5, drumType: "hihat" as const },
  ];

  it("holds until every pad of the stroke is hit, in any order", () => {
    const w = new Waiter(notes);
    expect(w.hit("hihat", 0)).toBe("right");
    expect([w.index, w.isPending(1, "kick"), w.isPending(1.01, "hihat")]).toEqual([0, true, false]);
    expect(w.hit("kick", 500)).toBe("right");
    expect(w.index).toBe(1);
    expect(w.hit("hihat", 900)).toBe("right");
    expect(w.done).toBe(true);
  });

  it("counts wrong pads, and doesn't let one stroke answer twice", () => {
    const w = new Waiter(notes);
    expect(w.hit("snare", 0)).toBe("wrong");
    w.hit("kick", 100);
    w.hit("hihat", 110);
    expect(w.hit("hihat", 140)).toBe("ignored");
    expect([w.index, w.wrong]).toEqual([1, 1]);
  });
});

describe("weakest", () => {
  it("ranks by share missed and skips parts too short to judge", () => {
    const part = (name: string, hit: number, total: number) => ({ name, from: 0, to: 1, hit, total });
    const parts = [part("verse", 60, 100), part("fill", 1, 4), part("chorus", 5, 20), part("outro", 19, 20)];
    expect(weakest(parts).map((p) => p.name)).toEqual(["chorus", "verse"]);
  });

  it("counts a part's hits, however loose", () => {
    const at = (audioTime: number, offMs: number | null) =>
      ({ audioTime, drumType: "kick", judgment: null, offMs }) as never;
    const pieces = [{ name: "a", from: 0, to: 2 }, { name: "b", from: 2, to: 4 }];
    expect(byPiece(pieces, [at(0, 80), at(1, null), at(1.99, 5)])).toEqual([
      { name: "a", from: 0, to: 2, hit: 1, total: 2 },
      { name: "b", from: 2, to: 4, hit: 1, total: 1 },
    ]);
  });
});
