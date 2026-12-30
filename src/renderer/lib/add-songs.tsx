/**
 * "Here are some files" → playable songs, with no further questions.
 *
 * The one place it stops and asks is a recording with no chart. Generating one is
 * a guess, and guessed notes must never appear without the player choosing them
 * (CLAUDE.md critical rule 2), so those wait in `chartless` for a decision.
 *
 * Lives ABOVE the router, not in the Library screen. An import takes minutes, and
 * when its state belonged to that screen, opening a song threw the progress line
 * away while the import carried on unseen. The Library then looked idle, the player
 * added the same files again, and every song arrived twice.
 */

import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useQueryClient } from "@tanstack/react-query";

import type { ImportPlan, ImportResult, ImportSongInput, SongMeta } from "../../shared/types.js";
import { useToast } from "../components/ui.js";
import { mixIfNeeded, prepareSong } from "./prepare-song.js";

/** Beyond this many at once, one summary beats a pile of messages. */
const ANNOUNCE_EACH = 3;

interface AddSongs {
  /** Take files, folders, or a mix of both. Waits its turn if an import is running. */
  add: (paths: string[]) => Promise<void>;
  /** The player asked for a chart to be guessed from the audio. */
  generate: (plan: ImportPlan) => Promise<void>;
  dismiss: (plan: ImportPlan) => void;
  /** Recordings waiting for the player to decide where their chart comes from. */
  chartless: ImportPlan[];
  /** What is happening right now, or null when nothing is. */
  progress: string | null;
}

const AddSongsContext = createContext<AddSongs | null>(null);

export function useAddSongs(): AddSongs {
  const value = useContext(AddSongsContext);
  if (!value) throw new Error("useAddSongs must be used inside <AddSongsProvider>");
  return value;
}

export function AddSongsProvider({ children }: { children: ReactNode }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [progress, setProgress] = useState<string | null>(null);
  const [chartless, setChartless] = useState<ImportPlan[]>([]);

  // One job at a time: two would fight over the progress line and the processor.
  const last = useRef(Promise.resolve());
  const running = useRef(0);
  const inTurn = useCallback((job: () => Promise<void>): Promise<void> => {
    running.current++;
    const mine = last.current.then(job).finally(() => {
      if (--running.current === 0) setProgress(null);
    });
    last.current = mine.catch(() => {});
    return mine;
  }, []);

  const onChanged = useCallback(() => {
    // Sync writes to the full song ("song"), which Gameplay and Sync read separately.
    for (const key of ["songs", "best-results", "song"]) {
      void queryClient.invalidateQueries({ queryKey: [key] });
    }
  }, [queryClient]);

  const importAndPrepare = useCallback(
    async (input: ImportSongInput): Promise<ImportResult> => {
      const result = await window.drumTrainer.songs.import(input);
      const { song, warnings, alreadyHere } = result;
      onChanged(); // it's in the library now, whatever happens next
      // Already here and lined up: leave its sync be. If it was cut off halfway, finish it.
      const prepare = alreadyHere && song.alignment.source !== "none" ? mixIfNeeded : prepareSong;
      try {
        const ready = await prepare(song, (stage) => setProgress(`${song.name}: ${stage}`));
        return { ...result, song: ready };
      } catch (error) {
        // Imported but not lined up: keep it, badged "Not synced".
        return { ...result, warnings: [...warnings, messageOf(error)] };
      } finally {
        onChanged();
      }
    },
    [onChanged],
  );

  const announce = useCallback(
    (song: SongMeta) => {
      const { source, check } = song.alignment;
      if (source === "none") return;
      if (check && !check.trusted) toast.error(`“${song.name}” needs a listen. ${check.reason}`);
      else if (song.chartSource === "package") {
        toast.success(`“${song.name}” is ready. It was charted for this recording.`);
      } else if (song.chartSource === "transcribed") {
        toast.success(`“${song.name}” is ready, with ${song.noteCount} generated notes.`);
      } else {
        const hits = Math.round((check?.hitRate ?? 0) * 100);
        toast.success(`“${song.name}” is ready. ${hits}% of its kicks and snares land on a hit.`);
      }
    },
    [toast],
  );

  const addNow = useCallback(
    async (paths: string[]) => {
      setProgress("looking at your files…");
      try {
        const { plans, problems } = await window.drumTrainer.songs.inspect(paths);
        const charted = plans.filter((p) => p.chartPath !== null);
        const waiting = plans.filter((p) => p.chartPath === null);
        setChartless((old) => [
          ...old.filter((p) => !waiting.some((w) => w.audioPaths[0] === p.audioPaths[0])),
          ...waiting,
        ]);

        const done: SongMeta[] = [];
        const known: SongMeta[] = [];
        for (const [i, plan] of charted.entries()) {
          const count = charted.length > 1 ? ` (${i + 1} of ${charted.length})` : "";
          setProgress(`${plan.name}${count}: importing…`);
          try {
            const { song, warnings, alreadyHere } = await importAndPrepare({
              audioPaths: plan.audioPaths,
              chartPath: plan.chartPath!,
              // A game song names itself; a MIDI's audio file has the better name.
              name: plan.kind === "midi" ? plan.name : undefined,
              chartSource: plan.kind === "package" ? "package" : "midi",
              analysisAudioPath: plan.drumStemPath ?? undefined,
            });
            (alreadyHere ? known : done).push(song);
            // It may have been waiting for exactly this chart.
            setChartless((old) => old.filter((p) => p.audioPaths[0] !== plan.audioPaths[0]));
            for (const w of warnings) problems.push(`“${song.name}”: ${w}`);
          } catch (error) {
            problems.push(`“${plan.name}”: ${messageOf(error)}`);
          }
        }

        if (done.length <= ANNOUNCE_EACH) done.forEach(announce);
        else {
          const unsure = done.filter((s) => !s.alignment.check?.trusted).length;
          toast.success(
            `Added ${done.length} songs.` + (unsure ? ` ${unsure} are marked “Check sync”.` : ""),
          );
        }
        if (known.length === 1) toast.success(`“${known[0].name}” was already in your library.`);
        else if (known.length > 1) {
          toast.success(`${known.length} songs were already in your library.`);
        }
        if (problems.length <= ANNOUNCE_EACH) problems.forEach((p) => toast.error(p));
        else toast.error(`${problems.length} things couldn't be used. First: ${problems[0]}`);
      } catch (error) {
        toast.error(messageOf(error));
      }
    },
    [announce, importAndPrepare, toast],
  );

  const add = useCallback(
    async (paths: string[]) => {
      if (paths.length === 0) return;
      if (running.current > 0) toast.success("Got it. These will start after the current ones.");
      await inTurn(() => addNow(paths));
    },
    [addNow, inTurn, toast],
  );

  const dismiss = useCallback(
    (plan: ImportPlan) => setChartless((old) => old.filter((p) => p !== plan)),
    [],
  );

  const generateNow = useCallback(
    async (plan: ImportPlan) => {
      setProgress(`${plan.name}: starting…`);
      const stop = window.drumTrainer.songs.onTranscribeProgress((stage) =>
        setProgress(`${plan.name}: ${stage}`),
      );
      try {
        const result = await window.drumTrainer.songs.transcribeFromAudio(
          plan.audioPaths,
          plan.drumStemPath,
        );
        const { song, warnings } = await importAndPrepare({
          audioPaths: plan.audioPaths,
          chartPath: result.midiPath,
          name: plan.name,
          chartSource: "transcribed",
          analysisAudioPath: result.stemPath ?? undefined,
        });
        dismiss(plan);
        announce(song);
        for (const w of [...result.warnings, ...warnings]) toast.error(w);
      } catch (error) {
        toast.error(messageOf(error));
      } finally {
        stop();
      }
    },
    [announce, dismiss, importAndPrepare, toast],
  );
  const generate = useCallback(
    (plan: ImportPlan) => inTurn(() => generateNow(plan)),
    [generateNow, inTurn],
  );

  const value = useMemo(
    () => ({ add, generate, dismiss, chartless, progress }),
    [add, generate, dismiss, chartless, progress],
  );
  return <AddSongsContext.Provider value={value}>{children}</AddSongsContext.Provider>;
}

function messageOf(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  // Electron prefixes errors that cross IPC with where they were thrown.
  return text.replace(/^Error invoking remote method '[^']+': (\w*Error: )?/, "");
}
