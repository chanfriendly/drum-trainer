/** Runs the sync search off the main thread: it is several seconds of arithmetic. */

import { runSync, type SyncJob } from "./autosync.js";

self.onmessage = (event: MessageEvent<SyncJob>) => {
  self.postMessage(runSync(event.data));
};
