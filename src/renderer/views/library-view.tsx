/**
 * Library — the song list. Add, play, delete.
 *
 * There is ONE way in: give it files (button or drop) and it works out what they
 * are — see add-songs.tsx. Each row shows when a song's sync needs a human,
 * because a misaligned song judges as gibberish and the player needs to know that
 * before blaming their playing.
 */

import { useMemo, useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowDownIcon,
  ArrowUpIcon,
  MusicIcon,
  PlayIcon,
  PlusIcon,
  SettingsIcon,
  SlidersHorizontalIcon,
  SparklesIcon,
  Trash2Icon,
  WandSparklesIcon,
} from "lucide-react";

import type {
  Difficulty,
  ImportPlan,
  LibrarySort,
  SongMeta,
  SongResult,
} from "../../shared/types.js";
import {
  Badge,
  Button,
  ConfirmDialog,
  EmptyState,
  InfoTip,
  Spinner,
  useToast,
} from "../components/ui.js";
import { DIFFICULTY_ORDER } from "../../shared/difficulty.js";
import { formatDuration } from "../lib/drums.js";
import { songAudioUrl } from "../lib/audio.js";
import { loadSettings, updateSettings } from "../lib/settings.js";
import { sortSongs } from "../lib/sort-songs.js";
import { useAddSongs } from "../lib/add-songs.js";

const DIFFICULTY_COLOR: Record<Difficulty, string> = {
  Easy: "#22c55e",
  Medium: "#06b6d4",
  Hard: "#f97316",
  Expert: "#ef4444",
};

function useSongs() {
  return useQuery({
    queryKey: ["songs"],
    queryFn: () => window.drumTrainer.songs.list(),
  });
}

/**
 * Best score per song AT ONE DIFFICULTY. One results:list call per song.
 *
 * Scoped rather than pooled: a thinned chart has fewer notes and an easier
 * combo, so a pooled "best" would quietly compare runs that were never
 * comparable. The row shows the best for the tier you are about to play.
 */
function useBestResults(songIds: string[], difficulty: Difficulty) {
  return useQuery({
    queryKey: ["best-results", songIds, difficulty],
    enabled: songIds.length > 0,
    queryFn: async () => {
      const entries = await Promise.all(
        songIds.map(async (id): Promise<[string, SongResult | null]> => {
          const list = await window.drumTrainer.results.list(id);
          const best = list
            .filter((r) => r.difficulty === difficulty)
            .reduce<SongResult | null>(
              (acc, r) => (acc === null || r.score > acc.score ? r : acc),
              null,
            );
          return [id, best];
        }),
      );
      return Object.fromEntries(entries);
    },
  });
}

/** Segmented difficulty picker. The choice is global, like a rhythm game's. */
function DifficultyPicker({
  value,
  onChange,
}: {
  value: Difficulty;
  onChange: (d: Difficulty) => void;
}) {
  return (
    <div
      role="radiogroup"
      aria-label="Difficulty"
      className="titlebar-no-drag flex items-center gap-0.5 rounded-lg border border-border-subtle bg-surface-raised p-0.5"
    >
      {DIFFICULTY_ORDER.map((d) => (
        <button
          key={d}
          role="radio"
          aria-checked={d === value}
          onClick={() => onChange(d)}
          title={
            d === "Expert"
              ? "The chart exactly as written."
              : `Thinned chart — fewer hi-hats and kicks. Scores are tracked separately from other difficulties.`
          }
          className={
            "rounded-md px-2.5 py-1 text-xs font-medium transition " +
            (d === value
              ? "bg-surface text-text-primary shadow-sm"
              : "text-text-muted hover:text-text-primary")
          }
        >
          {d}
        </button>
      ))}
    </div>
  );
}

export function LibraryView() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const toast = useToast();
  const [pendingDelete, setPendingDelete] = useState<SongMeta | null>(null);

  const [difficulty, setDifficulty] = useState<Difficulty>(
    () => loadSettings().preferredDifficulty,
  );

  const [sort, setSort] = useState<LibrarySort>(() => loadSettings().librarySort);
  const sortBy = (by: LibrarySort["by"]) => {
    // The same column again flips it. Names start at A, dates at the newest.
    const next = { by, descending: sort.by === by ? !sort.descending : by === "added" };
    setSort(next);
    updateSettings({ librarySort: next });
  };

  const songsQuery = useSongs();
  const songs = useMemo(() => sortSongs(songsQuery.data ?? [], sort), [songsQuery.data, sort]);
  const bestResults = useBestResults(songs.map((s) => s.id), difficulty);

  // Whether to offer chart generation at all. The toolchain is a ~2GB external
  // Python install, so on a machine without it the button must not exist rather
  // than fail when pressed.
  const canTranscribe = useQuery({
    queryKey: ["songs:canTranscribe"],
    queryFn: () => window.drumTrainer.songs.canTranscribe(),
  });

  const { add, generate, dismiss, chartless, progress } = useAddSongs();
  const busy = progress !== null;
  const pick = async (alsoUse: string[] = []) => {
    const chosen = await window.drumTrainer.songs.pickSong();
    if (chosen.length > 0) await add([...alsoUse, ...chosen]);
  };

  // dragenter/leave fire for every child crossed, so count rather than toggle.
  const [dragDepth, setDragDepth] = useState(0);
  const dropZone = {
    onDragEnter: () => setDragDepth((d) => d + 1),
    onDragLeave: () => setDragDepth((d) => Math.max(0, d - 1)),
    onDragOver: (e: React.DragEvent) => e.preventDefault(), // or the drop is refused
    onDrop: (e: React.DragEvent) => {
      e.preventDefault();
      setDragDepth(0);
      void add([...e.dataTransfer.files].map(window.drumTrainer.songs.pathForFile).filter(Boolean));
    },
  };

  const deleteMutation = useMutation({
    mutationFn: (song: SongMeta) => window.drumTrainer.songs.delete(song.id),
    onSuccess: (_result, song) => {
      toast.success(`Deleted “${song.name}”`);
      void queryClient.invalidateQueries({ queryKey: ["songs"] });
    },
    onError: (error: Error) => toast.error(`Delete failed: ${error.message}`),
  });

  return (
    <div className="relative flex h-full flex-col" {...dropZone}>
      <header className="titlebar-drag flex h-13 shrink-0 items-center justify-between border-b border-border-subtle pl-20 pr-3">
        <span className="text-sm font-semibold">Drum Trainer</span>
        <div className="flex items-center gap-2">
          <DifficultyPicker
            value={difficulty}
            onChange={(d) => {
              setDifficulty(d);
              updateSettings({ preferredDifficulty: d });
            }}
          />
          <Button
            variant="ghost"
            onClick={() => void navigate({ to: "/settings" })}
            aria-label="Settings"
          >
            <SettingsIcon className="size-4" />
          </Button>
          <InfoTip label="What to give it">
            <WhatToGiveIt />
          </InfoTip>
          <Button variant="accent" onClick={() => void pick()}>
            <PlusIcon className="size-4" />
            Add songs
          </Button>
        </div>
      </header>

      {progress && (
        <div
          role="status"
          className="flex shrink-0 items-center gap-3 border-b border-border-subtle bg-surface-raised px-4 py-2.5 text-sm text-text-muted"
        >
          <span className="size-4 shrink-0 animate-spin rounded-full border-2 border-border-subtle border-t-text-muted" />
          <span className="truncate">{progress}</span>
        </div>
      )}

      <main className="flex-1 overflow-auto">
        {chartless.map((plan) => (
          <NeedsChart
            key={plan.audioPaths[0]}
            plan={plan}
            busy={busy}
            canGenerate={canTranscribe.data === true}
            onAddMidi={() => void pick([...plan.audioPaths, ...(plan.drumStemPath ? [plan.drumStemPath] : [])])}
            onGenerate={() => void generate(plan)}
            onDismiss={() => dismiss(plan)}
          />
        ))}
        {songsQuery.isLoading ? (
          <Spinner label="Loading library…" />
        ) : songsQuery.isError ? (
          <EmptyState
            title="Couldn't load your library"
            description={songsQuery.error.message}
            action={<Button onClick={() => void songsQuery.refetch()}>Retry</Button>}
          />
        ) : songs.length === 0 ? (
          <EmptyState
            icon={<MusicIcon className="size-10" />}
            title="Drop a song here"
            description="A Clone Hero song folder works best: nothing to set up. A recording plus a MIDI of it works too, and the app lines them up for you."
            action={
              <Button variant="accent" onClick={() => void pick()}>
                <PlusIcon className="size-4" />
                Add songs
              </Button>
            }
          />
        ) : (
          <table className="w-full table-fixed text-left">
            <thead className="sticky top-0 z-10 bg-surface text-xs text-text-muted shadow-[inset_0_-1px_0_var(--color-border-subtle)]">
              <tr>
                <SortHeader by="title" sort={sort} onSort={sortBy} className="pl-4">
                  Song
                </SortHeader>
                <SortHeader by="artist" sort={sort} onSort={sortBy} className="w-[19%]">
                  Artist
                </SortHeader>
                <SortHeader by="album" sort={sort} onSort={sortBy} className="w-[19%]">
                  Album
                </SortHeader>
                <SortHeader by="added" sort={sort} onSort={sortBy} className="w-52">
                  Date added
                </SortHeader>
              </tr>
            </thead>
            <tbody className="divide-y divide-border-subtle">
              {songs.map((song) => (
                <SongRow
                  key={song.id}
                  song={song}
                  best={bestResults.data?.[song.id] ?? null}
                  onPlay={() =>
                    void navigate({
                      to: "/gameplay/$songId",
                      params: { songId: song.id },
                      search: { difficulty },
                    })
                  }
                  onResults={() =>
                    void navigate({ to: "/results/$songId", params: { songId: song.id } })
                  }
                  onSync={() => void navigate({ to: "/sync/$songId", params: { songId: song.id } })}
                  onDelete={() => setPendingDelete(song)}
                />
              ))}
            </tbody>
          </table>
        )}
      </main>

      {dragDepth > 0 && (
        <div className="pointer-events-none absolute inset-2 z-40 flex items-center justify-center rounded-xl border-2 border-dashed border-drum-hihat bg-surface/85 text-sm font-medium">
          Drop song folders, or audio and MIDI files together
        </div>
      )}

      <ConfirmDialog
        open={pendingDelete !== null}
        title={`Delete “${pendingDelete?.name}”?`}
        description="This permanently removes the song, its copied audio, and its entire results history. This cannot be undone."
        confirmLabel="Delete"
        onCancel={() => setPendingDelete(null)}
        onConfirm={() => {
          if (pendingDelete) deleteMutation.mutate(pendingDelete);
          setPendingDelete(null);
        }}
      />
    </div>
  );
}

/** Best first, so the top line is the one worth acting on. */
function WhatToGiveIt() {
  return (
    <div className="space-y-2.5">
      <p>
        <span className="font-medium text-text-primary">1. A Clone Hero song</span> (its folder, or
        a .sng file). Someone already placed every hit against that exact recording. Nothing to do.
      </p>
      <p>
        <span className="font-medium text-text-primary">2. The recording and a MIDI of it.</span>{" "}
        Add both together and the app lines them up. A MIDI of the whole band beats a drums-only
        one: the chords show which bar is which. A drum stem, if you have one, helps too.
      </p>
      <p>
        <span className="font-medium text-text-primary">3. Only the recording.</span> The app can
        guess the drum part. Expect missing hits and wrong cymbals; good for practice, not for
        scores.
      </p>
      <p className="text-text-muted/80">
        Sheet music and Guitar Pro files work once exported as MIDI.
      </p>
    </div>
  );
}

/** A recording nobody has charted. The one point where the player has to decide. */
function NeedsChart({
  plan,
  busy,
  canGenerate,
  onAddMidi,
  onGenerate,
  onDismiss,
}: {
  plan: ImportPlan;
  busy: boolean;
  canGenerate: boolean;
  onAddMidi: () => void;
  onGenerate: () => void;
  onDismiss: () => void;
}) {
  return (
    <div className="flex flex-wrap items-center gap-3 border-b border-border-subtle bg-surface-raised px-4 py-3">
      <div className="min-w-60 flex-1">
        <div className="text-sm font-medium">“{plan.name}” has no drum chart yet</div>
        <p className="mt-0.5 text-xs text-text-muted">
          {canGenerate
            ? "Add a MIDI of it for real notes, or have the app guess them from the audio."
            : "Add a MIDI of it. Guessing one from the audio needs the setup in scripts/transcribe/README.md."}
        </p>
      </div>
      <div className="flex shrink-0 gap-2">
        <Button variant="accent" onClick={onAddMidi} disabled={busy}>
          Add a MIDI…
        </Button>
        {canGenerate && (
          <Button onClick={onGenerate} disabled={busy}>
            <WandSparklesIcon className="size-4" />
            Guess from audio
          </Button>
        )}
        <Button variant="ghost" onClick={onDismiss} disabled={busy}>
          Not now
        </Button>
      </div>
    </div>
  );
}

function SongRow({
  song,
  best,
  onPlay,
  onResults,
  onSync,
  onDelete,
}: {
  song: SongMeta;
  best: SongResult | null;
  onPlay: () => void;
  onResults: () => void;
  onSync: () => void;
  onDelete: () => void;
}) {
  const { source, check } = song.alignment;
  const syncProblem =
    source === "none"
      ? {
          label: "Not synced",
          why: "The chart hasn't been lined up with the audio yet, so notes may not match what you hear.",
        }
      : check && !check.trusted
        ? { label: "Check sync", why: check.reason ?? "The app isn't sure this is lined up right." }
        : null;

  return (
    <tr className="transition hover:bg-surface-hover">
      <td className="py-3 pl-4 pr-3">
        <div className="flex items-center gap-3">
          <Cover song={song} />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <span className="max-w-full truncate font-medium" title={song.title}>
                {song.title}
              </span>
              <Badge color={DIFFICULTY_COLOR[song.difficulty]}>{song.difficulty}</Badge>
              {song.chartSource === "transcribed" && (
                // Never let a generated chart pass as a real one. Scoring against
                // guessed notes is fine as practice and misleading as a record.
                <Badge
                  color="#a855f7"
                  title="These notes were generated from the audio, not read from a MIDI file. Expect missing hi-hats and some wrong cymbals — treat scores as practice, not truth."
                >
                  <SparklesIcon className="mr-1 inline size-3" />
                  Generated
                </Badge>
              )}
              {syncProblem && (
                // Clickable: a warning the player can't act on is just nagging.
                <button onClick={onSync} className="titlebar-no-drag">
                  <Badge color="#f97316" title={`${syncProblem.why} Click to fix.`}>
                    {syncProblem.label}
                  </Badge>
                </button>
              )}
            </div>
            <div className="mt-0.5 flex flex-wrap items-center gap-x-3 text-xs text-text-muted tabular-nums">
              <span>{formatDuration(song.duration)}</span>
              <span>{song.noteCount} notes</span>
              {song.chartSource === "package" && <span>Charted for this recording</span>}
              {best ? (
                <button onClick={onResults} className="hover:text-text-primary hover:underline">
                  Best {best.score.toLocaleString()} ({best.accuracy.toFixed(1)}%)
                </button>
              ) : (
                <span>No attempts yet</span>
              )}
            </div>
          </div>
        </div>
      </td>
      <Detail text={song.artist} />
      <Detail text={song.album} />
      <td className="pr-4">
        <div className="flex items-center justify-end gap-1">
          <Button
            variant="ghost"
            onClick={onSync}
            aria-label={`Sync ${song.name}`}
            title="Sync chart to audio"
          >
            <SlidersHorizontalIcon className="size-4" />
          </Button>
          <Button variant="accent" onClick={onPlay}>
            <PlayIcon className="size-4" />
            Play
          </Button>
          <Button variant="ghost" onClick={onDelete} aria-label={`Delete ${song.name}`}>
            <Trash2Icon className="size-4 text-drum-snare" />
          </Button>
        </div>
      </td>
    </tr>
  );
}

/** Artist or album. A dash says the files never told us, rather than leaving a hole. */
function Detail({ text }: { text: string | null }) {
  return (
    <td className="truncate pr-3 text-sm text-text-muted" title={text ?? undefined}>
      {text ?? "–"}
    </td>
  );
}

function Cover({ song }: { song: SongMeta }) {
  return (
    <div className="flex size-10 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-surface-raised">
      {song.coverFile ? (
        <img
          src={songAudioUrl(song, song.coverFile)}
          alt="" // the title and album beside it say the same
          loading="lazy"
          className="size-full object-cover"
        />
      ) : (
        <MusicIcon className="size-5 text-text-muted" />
      )}
    </div>
  );
}

function SortHeader({
  by,
  sort,
  onSort,
  className,
  children,
}: {
  by: LibrarySort["by"];
  sort: LibrarySort;
  onSort: (by: LibrarySort["by"]) => void;
  className?: string;
  children: string;
}) {
  const active = sort.by === by;
  const Arrow = sort.descending ? ArrowDownIcon : ArrowUpIcon;
  return (
    <th
      scope="col"
      aria-sort={active ? (sort.descending ? "descending" : "ascending") : "none"}
      className={`font-medium ${className ?? ""}`}
    >
      <button
        onClick={() => onSort(by)}
        className={`flex items-center gap-1 py-2 hover:text-text-primary ${active ? "text-text-primary" : ""}`}
      >
        {children}
        {active && <Arrow className="size-3" />}
      </button>
    </th>
  );
}
