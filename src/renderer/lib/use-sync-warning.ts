import { useEffect } from "react";

import type { SongMeta } from "../../shared/types.js";
import { useToast } from "../components/ui.js";

/** Say so when the chart may not line up, before the player blames their playing. */
export function useSyncWarning({ name, alignment }: SongMeta): void {
  const toast = useToast();
  useEffect(() => {
    if (alignment.source === "none") {
      toast.error(
        `“${name}” hasn't been synced, so the chart may not line up with the audio. Judging will look wrong — sync it from the Library first.`,
      );
    } else if (alignment.check && !alignment.check.trusted) {
      toast.error(`“${name}” needs a listen in Sync. ${alignment.check.reason ?? ""}`);
    }
  }, [alignment, name, toast]);
}
