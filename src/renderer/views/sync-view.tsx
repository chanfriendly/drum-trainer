/**
 * Sync — for the songs automatic sync wasn't sure about.
 *
 * Every import is lined up by itself (lib/prepare-song.ts), so most songs never
 * need this screen. It exists because a groove can look the same a bar later, and
 * then only an ear can tell: the preview is the verdict, the nudges are the fix.
 *
 * Saving here means "I've listened and it's right", which outranks any automatic
 * check, so the saved alignment carries none.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useParams } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeftIcon, FileAudioIcon, PlayIcon, SquareIcon, WandSparklesIcon } from "lucide-react";

import type { SongAlignment, SongWithChart } from "../../shared/types.js";
import { Button, Spinner, useToast } from "../components/ui.js";
import {
  ANALYSIS_SAMPLE_RATE,
  analyzeAlignment,
  chartTimeToAudioTime,
  describeShift,
  onsetEnvelope,
  shiftAlignment,
  type AlignmentCandidate,
} from "../lib/alignment.js";
import { AlignmentPreview, isClickNote, loadAnalysisPcm } from "../lib/audio.js";
import { emptyStretches, loudness } from "../lib/coverage.js";
import { formatDuration } from "../lib/drums.js";
import { buildPlayNotes } from "../lib/play-notes.js";
import { alignSong } from "../lib/prepare-song.js";
import { loadSettings } from "../lib/settings.js";

const PREVIEW_SEC = 12;
/** A chart can be right at the start and wrong by the end, so offer all three. */
const LISTEN_AT: [string, number][] = [
  ["Start", 0],
  ["Middle", 0.5],
  ["End", 0.95],
];

export function SyncView() {
  const { songId } = useParams({ from: "/sync/$songId" });
  const navigate = useNavigate();
  const toast = useToast();

  const songQuery = useQuery({
    queryKey: ["song", songId],
    queryFn: () => window.drumTrainer.songs.get(songId),
  });

  if (songQuery.isError) {
    return (
      <Chrome title="Sync">
        <p className="p-8 text-sm text-drum-snare">{songQuery.error.message}</p>
      </Chrome>
    );
  }
  // `isLoading` alone doesn't narrow `data` for TS — check the value itself.
  if (!songQuery.data) {
    return (
      <Chrome title="Sync">
        <Spinner label="Loading song…" />
      </Chrome>
    );
  }

  return <SyncEditor song={songQuery.data} onDone={() => void navigate({ to: "/" })} toast={toast} />;
}

function Chrome({ title, children }: { title: string; children: React.ReactNode }) {
  const navigate = useNavigate();
  return (
    <div className="flex h-full flex-col">
      <header className="titlebar-drag flex h-13 shrink-0 items-center gap-3 border-b border-border-subtle pl-20 pr-3">
        <Button variant="ghost" onClick={() => void navigate({ to: "/" })}>
          <ArrowLeftIcon className="size-4" />
          Library
        </Button>
        <span className="text-sm font-semibold">{title}</span>
      </header>
      <main className="flex-1 overflow-auto">{children}</main>
    </div>
  );
}

function SyncEditor({
  song,
  onDone,
  toast,
}: {
  song: SongWithChart;
  onDone: () => void;
  toast: { success: (m: string) => void; error: (m: string) => void };
}) {
  const [alignment, setAlignment] = useState<SongAlignment>(song.alignment);
  // Other placements to try by ear, offered only when the app isn't sure.
  const [others, setOthers] = useState<AlignmentCandidate[]>([]);
  const [analyzing, setAnalyzing] = useState(false);
  const [stage, setStage] = useState<string | null>(null);
  const [playing, setPlaying] = useState(false);
  const [saving, setSaving] = useState(false);
  const [nudged, setNudged] = useState(false);
  const [settingStem, setSettingStem] = useState(false);
  const queryClient = useQueryClient();
  const { tempoScale, check } = alignment;

  const preview = useRef(new AlignmentPreview());
  const previewEnd = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => {
    const p = preview.current;
    return () => {
      clearTimeout(previewEnd.current);
      p.stop(); // never leave audio playing behind a route change
    };
  }, []);

  // Exactly what the game would ask the player to hit, with this alignment.
  const [mapping] = useState(() => loadSettings().midiMapping);
  const notes = useMemo(
    () => buildPlayNotes(song.chart, mapping, alignment),
    [alignment, mapping, song.chart],
  );
  const clicks = useMemo(() => notes.filter(isClickNote), [notes]);
  const missingDrum = (["kick", "snare"] as const).find(
    (drum) => !clicks.some((n) => n.drumType === drum),
  );

  // Not under the "song" key: saving waits for that to refresh, and this decodes audio.
  const levelsQuery = useQuery({
    queryKey: ["loudness", song.id, song.analysisAudioFile ?? song.audioFile],
    queryFn: async () => loudness(await loadAnalysisPcm(song), ANALYSIS_SAMPLE_RATE),
    enabled: !analyzing && !song.pendingStems,
    staleTime: Infinity,
  });
  const levels = levelsQuery.data;
  const synced = alignment.source !== "none";
  const empty = useMemo(
    () => (levels && synced ? emptyStretches(notes.map((n) => n.audioTime), levels) : []),
    [levels, notes, synced],
  );

  // A bar is the natural nudge unit because the ambiguity IS bar-shaped.
  // Without a tempo we can't size one, so fall back to a beat-ish 500ms and say so.
  //
  // × tempoScale is load-bearing, not a rounding detail. song.bpm is the MIDI's
  // tempo, so a bar is that many CHART seconds — but a nudge moves the chart
  // along the AUDIO, where the same bar is shorter by the tempo ratio. Measured
  // on Red: 4 beat-nudges unscaled land 34ms from the correct offset and no
  // combination of buttons reaches it; scaled, they land within 3ms.
  const barSeconds = (song.bpm ? (4 * 60) / song.bpm : 0.5) * tempoScale;

  const runAutoAlign = useCallback(async () => {
    setAnalyzing(true);
    setOthers([]);
    try {
      const { song: ready, alignment: found } = await alignSong(song, setStage);
      // It may have been mixed or given a drum stem, and this screen shows both.
      if (ready !== song) await queryClient.invalidateQueries({ queryKey: ["song", song.id] });
      if (!found) {
        toast.error("There's too little drumming in this chart to line it up automatically.");
        return;
      }
      setAlignment(found);
      setNudged(false);
      if (!found.check?.trusted) {
        const env = onsetEnvelope(await loadAnalysisPcm(ready));
        setOthers(analyzeAlignment(env, song.chart, { bpm: song.bpm }).candidates.slice(0, 4));
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setAnalyzing(false);
      setStage(null);
    }
  }, [queryClient, song, toast]);

  // Nobody opens this screen on an unsynced song for any other reason.
  const started = useRef(false);
  useEffect(() => {
    if (started.current || song.alignment.source !== "none") return;
    started.current = true;
    void runAutoAlign();
  }, [runAutoAlign, song.alignment.source]);

  // Attach (or remove) an isolated drum stem for the estimator to analyse.
  // Invalidate rather than track locally: the song prop re-renders with the
  // new analysisAudioFile, and the next Auto-align picks it up in loadAnalysisPcm.
  const setStem = async (pick: boolean) => {
    setSettingStem(true);
    try {
      let stemPath: string | null = null;
      if (pick) {
        stemPath = await window.drumTrainer.songs.pickAudio();
        if (!stemPath) return; // dialog cancelled — not an error, change nothing
      }
      await window.drumTrainer.songs.setAnalysisAudio(song.id, stemPath);
      await queryClient.invalidateQueries({ queryKey: ["song", song.id] });
      // A replacement can have the same file name, so the key alone won't notice it.
      void queryClient.invalidateQueries({ queryKey: ["loudness", song.id] });
      toast.success(
        pick
          ? "Stem attached. Press “Line it up” again and it will listen to the stem."
          : "Stem removed. It will listen to the full recording.",
      );
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setSettingStem(false);
    }
  };

  const stopPreview = () => {
    clearTimeout(previewEnd.current);
    preview.current.stop();
    setPlaying(false);
  };

  /** @param where How far through the song to listen, 0–1. */
  const listenAt = (where: number) => {
    // Start a little before a CLICKED note — not the first charted note. Those
    // differ: the clicks are kicks and snares, but chart[0] is whatever comes
    // first, often a hat in a count-in. On the first real song that gap was
    // 7.6s, so the preview played most of its 12s in silence and read as "the
    // click is broken".
    const click = clicks[Math.floor(where * Math.max(0, clicks.length - 1))];
    return listenFrom((click?.audioTime ?? 0) - 1);
  };

  const listenFrom = async (seconds: number, expectClicks = true) => {
    clearTimeout(previewEnd.current);
    try {
      setPlaying(true);
      const from = Math.max(0, seconds);
      const scheduled = await preview.current.play(song, clicks, from, PREVIEW_SEC);
      if (scheduled === 0 && expectClicks) {
        // Silence with no explanation is indistinguishable from a broken click.
        toast.error("No kick or snare falls in the previewed window — nothing to click on.");
      }
      previewEnd.current = setTimeout(() => setPlaying(false), PREVIEW_SEC * 1000);
    } catch (error) {
      setPlaying(false);
      toast.error(error instanceof Error ? error.message : String(error));
    }
  };

  const save = async () => {
    setSaving(true);
    try {
      const { check: _heard, ...accepted } = alignment;
      await window.drumTrainer.songs.setAlignment(song.id, {
        ...accepted,
        // "manual" ONLY if a human actually moved it.
        source: nudged ? "manual" : alignment.source === "none" ? "manual" : alignment.source,
      });
      await Promise.all(
        [["songs"], ["song", song.id]].map((queryKey) =>
          queryClient.invalidateQueries({ queryKey }),
        ),
      );
      toast.success(`Synced “${song.name}”`);
      onDone();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setSaving(false);
    }
  };

  const nudge = (deltaMs: number) => {
    setAlignment((a) => shiftAlignment(a, deltaMs));
    setNudged(true);
  };

  const skippedSec = (alignment.warp?.skip ?? []).reduce((s, [a, b]) => s + (b - a), 0);
  const startsAt = chartTimeToAudioTime(song.chart[0]?.time ?? 0, alignment);

  return (
    <Chrome title={`Sync — ${song.name}`}>
      <div className="mx-auto max-w-2xl space-y-6 p-6">
        <section className="rounded-xl border border-border-subtle bg-surface-raised p-5">
          <div className="flex items-center justify-between gap-4">
            <div>
              <div className="text-sm font-medium">Line it up automatically</div>
              <p className="mt-1 text-xs text-text-muted">
                Follows the recording&apos;s tempo and skips bars it doesn&apos;t have.
              </p>
            </div>
            <Button variant="accent" onClick={() => void runAutoAlign()} disabled={analyzing}>
              <WandSparklesIcon className="size-4" />
              {analyzing ? "Listening…" : "Line it up"}
            </Button>
          </div>

          {stage && <p className="mt-3 text-xs text-text-muted">{stage}</p>}

          {check && !analyzing && (
            <p role="status" className="mt-4 rounded-lg bg-surface p-3 text-xs">
              <span
                className={
                  check.trusted ? "font-medium text-drum-tom" : "font-medium text-drum-crash"
                }
              >
                {check.trusted ? "This fits." : "Not sure about this one."}
              </span>{" "}
              <span className="text-text-muted">
                {check.trusted
                  ? `${Math.round(check.hitRate * 100)}% of kicks and snares land on a hit; ` +
                    `by luck it would be ${Math.round(check.chanceRate * 100)}%.`
                  : `${check.reason} Listen below, then save it if it sounds right.`}
              </span>
            </p>
          )}

          {/* On a full mix, guitar, bass and vocals all look like hits. A drum stem
              gives it only drums to match, which makes it far more often sure.
              Playback is untouched: the stem is only listened to for sync. */}
          <div className="mt-4 flex items-center justify-between gap-4 rounded-lg bg-surface p-3">
            <div className="flex min-w-0 items-center gap-2 text-xs">
              <FileAudioIcon className="size-4 shrink-0 text-text-muted" />
              {song.analysisAudioFile ? (
                <span className="truncate">
                  Listening to a <span className="font-medium text-drum-tom">drum stem</span>
                </span>
              ) : (
                <span className="text-text-muted">
                  Listening to the full recording. A drum stem (from Logic, Fadr or Demucs) makes
                  it easier to be sure.
                </span>
              )}
            </div>
            <div className="flex shrink-0 gap-2">
              <Button onClick={() => void setStem(true)} disabled={settingStem || analyzing}>
                {song.analysisAudioFile ? "Replace stem…" : "Use a drum stem…"}
              </Button>
              {song.analysisAudioFile && (
                <Button onClick={() => void setStem(false)} disabled={settingStem || analyzing}>
                  Remove
                </Button>
              )}
            </div>
          </div>

          {others.length > 0 && (
            <div className="mt-4 space-y-1">
              <div className="pb-1 text-xs text-text-muted">Or try one of these, by ear:</div>
              {others.map((c) => {
                const chosen =
                  !alignment.warp &&
                  alignment.offsetMs === c.offsetMs &&
                  alignment.tempoScale === c.tempoScale;
                return (
                  <button
                    key={c.beatsFromSeed}
                    aria-pressed={chosen}
                    onClick={() => {
                      const { offsetMs, tempoScale, f1 } = c;
                      setAlignment({ offsetMs, tempoScale, source: "auto", confidence: f1 });
                      setNudged(false);
                    }}
                    className={`titlebar-no-drag flex w-full items-center gap-3 rounded-lg px-3 py-2 text-left text-xs transition ${
                      chosen
                        ? "bg-drum-hihat/15 outline outline-1 outline-drum-hihat"
                        : "bg-surface hover:bg-surface-hover"
                    }`}
                  >
                    <span className="w-16 shrink-0 font-medium">
                      {describeShift(c.beatsFromSeed)}
                    </span>
                    <span className="w-20 shrink-0 font-mono text-text-muted">
                      {(c.offsetMs / 1000).toFixed(3)}s
                    </span>
                    <span className="h-1.5 flex-1 overflow-hidden rounded-full bg-border-subtle">
                      <span
                        className="block h-full rounded-full bg-text-muted"
                        style={{ width: `${c.f1 * 100}%` }}
                      />
                    </span>
                    <span className="w-10 shrink-0 text-right font-mono text-text-muted">
                      {(c.f1 * 100).toFixed(0)}%
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </section>

        <section className="rounded-xl border border-border-subtle bg-surface-raised p-5">
          <div className="text-sm font-medium">Check it by ear</div>
          <p className="mt-1 text-xs text-text-muted">
            Plays {PREVIEW_SEC}s with a low click on every kick in the chart and a high one on every
            snare. Each should sit on its own drum at the start, the middle and the end.
          </p>
          {missingDrum && (
            <p className="mt-2 text-xs text-drum-crash">
              This chart has no {missingDrum} notes, so you won&apos;t hear any{" "}
              {missingDrum === "kick" ? "low" : "high"} clicks.
            </p>
          )}
          <div className="mt-4 flex flex-wrap items-center gap-2">
            {playing ? (
              <Button onClick={stopPreview}>
                <SquareIcon className="size-4" />
                Stop
              </Button>
            ) : (
              LISTEN_AT.map(([label, where]) => (
                <Button key={label} onClick={() => void listenAt(where)} disabled={analyzing}>
                  <PlayIcon className="size-4" />
                  {label}
                </Button>
              ))
            )}
            <div className="mx-2 h-6 w-px bg-border-subtle" />
            <Button onClick={() => nudge(-barSeconds * 1000)}>
              −1 {song.bpm ? "bar" : "½s"}
            </Button>
            <Button onClick={() => nudge(barSeconds * 1000)}>+1 {song.bpm ? "bar" : "½s"}</Button>
            {/* Beat nudges: the estimator's ambiguity is BEAT-shaped, not just
                bar-shaped (measured on a real pair — every ranked candidate sat
                on a beat grid). A one-beat miss must not take 48 ±10ms clicks. */}
            {song.bpm && (
              <>
                <Button onClick={() => nudge((-barSeconds * 1000) / 4)}>−1 beat</Button>
                <Button onClick={() => nudge((barSeconds * 1000) / 4)}>+1 beat</Button>
              </>
            )}
            <Button onClick={() => nudge(-10)}>−10ms</Button>
            <Button onClick={() => nudge(10)}>+10ms</Button>
          </div>
          {!song.bpm && (
            <p className="mt-3 text-xs text-drum-crash">
              This MIDI declares no tempo, so a bar&apos;s length is unknown — nudging by ½s instead.
            </p>
          )}

          {/* Start, Middle and End are samples, so a hole between them goes unheard. */}
          {empty.length > 0 && !analyzing && (
            <div className="mt-4 rounded-lg bg-surface p-3 text-xs">
              <span className="font-medium text-drum-crash">Nothing to play here.</span>{" "}
              <span className="text-text-muted">
                {song.analysisAudioFile
                  ? "The recording has drums in these stretches, but the chart has no notes."
                  : "The chart has no notes in these stretches. If you hear drums, it's missing them."}
              </span>
              <ul className="mt-2 space-y-1">
                {empty.map(({ from, to }) => {
                  const range = `${formatDuration(from)} to ${formatDuration(to)}`;
                  return (
                    <li key={from} className="flex items-center justify-between gap-4">
                      <span className="font-mono tabular-nums">{range}</span>
                      <Button
                        aria-label={`Listen, ${range}`}
                        // From just before, so the clicks can be heard stopping.
                        onClick={() => void listenFrom(from - 2, false)}
                        disabled={playing}
                      >
                        <PlayIcon className="size-4" />
                        Listen
                      </Button>
                    </li>
                  );
                })}
              </ul>
            </div>
          )}
          {levelsQuery.isError && (
            <p className="mt-3 text-xs text-text-muted">
              Couldn&apos;t check for stretches with no notes. ({levelsQuery.error.message})
            </p>
          )}
        </section>

        <section className="rounded-xl border border-border-subtle bg-surface-raised p-5">
          <div className="text-sm font-medium">Details</div>
          <dl className="mt-3 grid grid-cols-2 gap-4 text-sm">
            <div>
              <dt className="text-xs text-text-muted">First note at</dt>
              <dd className="font-mono tabular-nums">{startsAt.toFixed(3)}s</dd>
            </div>
            <div>
              <dt className="text-xs text-text-muted">Tempo</dt>
              <dd className="font-mono tabular-nums">
                {song.bpm
                  ? `${(song.bpm / tempoScale).toFixed(1)} bpm (charted at ${song.bpm.toFixed(1)})`
                  : `${(100 / tempoScale).toFixed(1)}% of the chart's`}
              </dd>
            </div>
            {skippedSec > 0 && (
              <div className="col-span-2">
                <dt className="text-xs text-text-muted">Left out</dt>
                <dd>{skippedSec.toFixed(1)}s of the chart isn&apos;t in this recording.</dd>
              </div>
            )}
          </dl>
        </section>

        <div className="flex justify-end gap-2 pb-6">
          <Button onClick={onDone}>Cancel</Button>
          <Button variant="accent" onClick={() => void save()} disabled={saving || analyzing}>
            {saving ? "Saving…" : "Sounds right, save"}
          </Button>
        </div>
      </div>
    </Chrome>
  );
}
