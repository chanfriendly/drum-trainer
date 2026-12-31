/**
 * Plays one practice loop over and over through an <audio> element, so that its
 * `currentTime` is the one clock judging needs (CLAUDE.md → Principles).
 */

import { useCallback, useEffect, useRef, useState } from "react";

import { PRACTICE_RATE, type PracticeAudio } from "./audio.js";
import { cut, loopSpan, type LoopSpec } from "./practice-loop.js";
import type { LoopJob } from "./practice.worker.js";
import { minus, type Sound } from "./slow-down.js";

/** What of the recording to play. "drums" is what's left when the band is taken out. */
export type Music = "full" | "band" | "drums" | "off";

/** Enough to go back and forth between two speeds or two sounds without waiting. */
const KEEP = 4;

/** Finished loops, newest last. */
class LoopCache {
  private readonly urls = new Map<string, string>();

  async get(audio: PracticeAudio, music: Music, spec: LoopSpec, cancelled: Promise<void>): Promise<string | null> {
    const key = JSON.stringify([music, spec]);
    let url = this.urls.get(key);
    if (url === undefined) {
      const wav = await render(audio, music, spec, cancelled);
      if (!wav) return null;
      url = URL.createObjectURL(wav);
    }
    this.urls.delete(key);
    this.urls.set(key, url);
    for (const [old, stale] of this.urls) {
      if (this.urls.size <= KEEP) break;
      this.urls.delete(old);
      URL.revokeObjectURL(stale);
    }
    return url;
  }

  clear(): void {
    for (const url of this.urls.values()) URL.revokeObjectURL(url);
    this.urls.clear();
  }
}

/** @returns null if it was cancelled first. */
function render(
  audio: PracticeAudio,
  music: Music,
  spec: LoopSpec,
  cancelled: Promise<void>,
): Promise<Blob | null> {
  const { from, to } = loopSpan(spec);
  const piece = (channels: Float32Array[]): Float32Array[] => cut(channels, PRACTICE_RATE, from, to);
  // Apart wherever we can: drums and band each slow down better on their own.
  const recording: Sound = {};
  const band = audio.band && piece(audio.band);
  if (!band) recording.mix = piece(audio.full);
  else {
    if (music !== "band") recording.drums = minus(piece(audio.full), band);
    if (music !== "drums") recording.band = band;
  }
  const job: LoopJob = { recording, rate: PRACTICE_RATE, spec };
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./practice.worker.ts", import.meta.url), { type: "module" });
    const done = (blob: Blob | null): void => {
      worker.terminate();
      resolve(blob);
    };
    void cancelled.then(() => done(null));
    worker.onmessage = (event: MessageEvent<Blob>) => done(event.data);
    worker.onerror = (event) => {
      worker.terminate();
      reject(new Error(`Couldn't make the loop. (${event.message || "worker did not start"})`));
    };
    worker.postMessage(job, Object.values(recording).flat().map((c: Float32Array) => c.buffer));
  });
}

export interface PracticePlayer {
  /** Seconds into the loop, or null when nothing is sounding. Read it, don't store it. */
  position: () => number | null;
  /** Making the next loop. */
  preparing: boolean;
}

/**
 * Play `spec` from its start whenever `round` or the loop itself changes, until `playing`
 * goes false. `onStart` comes just before the first sound, `onEnd` after the last.
 */
export function usePracticeLoop(options: {
  playing: boolean;
  round: number;
  audio: PracticeAudio | undefined;
  music: Music;
  spec: LoopSpec;
  onStart: () => void;
  onEnd: () => void;
  onError: (error: Error) => void;
}): PracticePlayer {
  const { playing, round, audio, music, spec } = options;
  const element = useRef<HTMLAudioElement | null>(null);
  const sounding = useRef(false);
  const cache = useRef(new LoopCache());
  const [preparing, setPreparing] = useState(false);
  const handlers = useRef(options);
  handlers.current = options;

  useEffect(() => {
    const player = new Audio();
    element.current = player;
    player.onended = () => {
      sounding.current = false;
      handlers.current.onEnd();
    };
    const loops = cache.current;
    return () => {
      player.onended = null;
      player.pause();
      player.removeAttribute("src");
      loops.clear();
    };
  }, []);

  useEffect(() => {
    const player = element.current;
    if (!playing || !audio || !player) return;
    let live = true;
    let cancel = (): void => undefined;
    const cancelled = new Promise<void>((resolve) => {
      cancel = resolve;
    });
    const begin = async (): Promise<void> => {
      setPreparing(true);
      const url = await cache.current.get(audio, music, spec, cancelled);
      if (!live || !url) return;
      setPreparing(false);
      if (player.src !== url) player.src = url;
      player.currentTime = 0;
      handlers.current.onStart();
      sounding.current = true;
      await player.play();
    };
    begin().catch((error: Error) => {
      // Stopping while it starts is not a failure.
      if (live && error.name !== "AbortError") handlers.current.onError(error);
    });
    return () => {
      live = false;
      sounding.current = false;
      cancel();
      player.pause();
      setPreparing(false);
    };
  }, [playing, round, audio, music, spec]);

  const position = useCallback(
    () => (sounding.current ? (element.current?.currentTime ?? null) : null),
    [],
  );
  return { position, preparing };
}
