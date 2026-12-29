/**
 * "Here are some files" → playable songs, with no further questions.
 *
 * The one place it stops and asks is a recording with no chart. Generating one is
 * a guess, and guessed notes must never appear without the player choosing them
 * (CLAUDE.md critical rule 2), so those wait in `chartless` for a decision.
 */

import { useCallback, useState } from "react";

import type { ImportPlan, ImportSongInput, SongMeta } from "../../shared/types.js";
import { useToast } from "../components/ui.js";
import { prepareSong } from "./prepare-song.js";

/** Beyond this many at once, one summary beats a pile of messages. */
const ANNOUNCE_EACH = 3;

export function useAddSongs(onChanged: () => void) {
  const toast = useToast();
  const [progress, setProgress] = useState<string | null>(null);
  const [chartless, setChartless] = useState<ImportPlan[]>([]);

  const importAndPrepare = useCallback(
    async (input: ImportSongInput): Promise<{ song: SongMeta; warnings: string[] }> => {
      const { song, warnings } = await window.drumTrainer.songs.import(input);
      onChanged(); // it's in the library now, whatever happens next
      try {
        const ready = await prepareSong(song, (stage) => setProgress(`${song.name}: ${stage}`));
        return { song: ready, warnings };
      } catch (error) {
        // Imported but not lined up: keep it, badged "Not synced".
        return { song, warnings: [...warnings, messageOf(error)] };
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

  /** Take files, folders, or a mix of both. */
  const add = useCallback(
    async (paths: string[]) => {
      if (paths.length === 0) return;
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
        for (const [i, plan] of charted.entries()) {
          const count = charted.length > 1 ? ` (${i + 1} of ${charted.length})` : "";
          setProgress(`${plan.name}${count}: importing…`);
          try {
            const { song, warnings } = await importAndPrepare({
              audioPaths: plan.audioPaths,
              chartPath: plan.chartPath!,
              // A game song names itself; a MIDI's audio file has the better name.
              name: plan.kind === "midi" ? plan.name : undefined,
              chartSource: plan.kind === "package" ? "package" : "midi",
              analysisAudioPath: plan.drumStemPath ?? undefined,
            });
            done.push(song);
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
        if (problems.length <= ANNOUNCE_EACH) problems.forEach((p) => toast.error(p));
        else toast.error(`${problems.length} things couldn't be used. First: ${problems[0]}`);
      } catch (error) {
        toast.error(messageOf(error));
      } finally {
        setProgress(null);
      }
    },
    [announce, importAndPrepare, toast],
  );

  const dismiss = useCallback(
    (plan: ImportPlan) => setChartless((old) => old.filter((p) => p !== plan)),
    [],
  );

  /** The player asked for a chart to be guessed from the audio. */
  const generate = useCallback(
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
        setProgress(null);
      }
    },
    [announce, dismiss, importAndPrepare, toast],
  );

  return { add, generate, dismiss, chartless, progress };
}

function messageOf(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  // Electron prefixes errors that cross IPC with where they were thrown.
  return text.replace(/^Error invoking remote method '[^']+': (\w*Error: )?/, "");
}
