/** Makes practice loops off the main thread, so the screen never stutters. */

import { encodeWav } from "./wav.js";
import { renderLoop, type LoopSpec } from "./practice-loop.js";
import type { Sound } from "./slow-down.js";

export interface LoopJob {
  recording: Sound;
  rate: number;
  spec: LoopSpec;
}

self.onmessage = ({ data: { recording, rate, spec } }: MessageEvent<LoopJob>) => {
  const [left, right] = renderLoop(recording, rate, spec);
  self.postMessage(encodeWav(left, right, rate));
};
