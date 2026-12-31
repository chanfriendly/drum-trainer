/**
 * Practice — one passage at a time, at a speed and with the drums you choose.
 *
 * Nothing here counts as a score. Results are for whole songs; what's kept from here is
 * the fastest each passage has been played clean.
 *
 * Four ways to work on the same passage:
 *   Loop         — round and round, at a speed you set or that rises as you get it
 *   Build it up  — hear it, each limb alone and slow, together, then faster
 *   Wait for me  — no clock; it moves on when you hit the right pads
 *   Fix notes    — the chart itself, when it's the chart that's wrong
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useParams, useSearch } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowLeftIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  PlayIcon,
  SquareIcon,
  Undo2Icon,
} from "lucide-react";

import { reduceToDifficulty } from "../../shared/difficulty.js";
import type {
  ChartNote,
  Difficulty,
  DrumType,
  PracticeMark,
  SongWithChart,
} from "../../shared/types.js";
import { NoteGrid } from "../components/note-grid.js";
import { bestSpeed, rangeName, SongStrip, type Range } from "../components/song-strip.js";
import { Button, EmptyState, Segmented, Spinner, useToast } from "../components/ui.js";
import { loadPracticeAudio } from "../lib/audio.js";
import { buildSteps, isClean, nextMove, summarize, Waiter, type Rep, type Step } from "../lib/coach.js";
import { DRUM_COLORS, DRUM_LABELS, DRUM_TYPES } from "../lib/drums.js";
import { addHit, removeHit, snap } from "../lib/fix-notes.js";
import { drawHighway, HitEffects, useCanvasSize, type HighwayNote } from "../lib/highway.js";
import { Judge } from "../lib/judge.js";
import { buildPlayNotes, type PlayNote } from "../lib/play-notes.js";
import { planLoop, toLoopTime } from "../lib/practice-loop.js";
import { loadSettings } from "../lib/settings.js";
import { mapSong, notesIn, shiftBars, type Piece } from "../lib/song-map.js";
import { useKit } from "../lib/use-kit.js";
import { useSyncWarning } from "../lib/use-sync-warning.js";
import { usePracticeLoop, type Music } from "../lib/use-practice-loop.js";
import { weakest } from "../lib/weak-spots.js";

type Mode = "loop" | "build" | "wait" | "fix";

const MODES: { value: Mode; label: string; title: string }[] = [
  { value: "loop", label: "Loop", title: "Round and round, at the speed you choose" },
  { value: "build", label: "Build it up", title: "One limb at a time and slow, then together and faster" },
  { value: "wait", label: "Wait for me", title: "No clock: it moves on when you hit the right pads" },
  { value: "fix", label: "Fix notes", title: "Put a wrong chart right" },
];

const MIN_SPEED = 0.4;
/** 0.1 added three times is not 0.3. */
const toStep = (speed: number): number => Math.max(MIN_SPEED, Math.min(1, Math.round(speed * 20) / 20));
const percent = (x: number): string => `${Math.round(x * 100)}%`;

export function PracticeView() {
  const { songId } = useParams({ from: "/practice/$songId" });
  const { difficulty, from, to } = useSearch({ from: "/practice/$songId" });
  const navigate = useNavigate();

  const query = useQuery({
    queryKey: ["practice", songId],
    // Always fresh: a sync or a new result changes what this screen opens on.
    gcTime: 0,
    queryFn: async () => {
      const { songs, results, practice } = window.drumTrainer;
      const [song, runs, marks] = await Promise.all([
        songs.get(songId),
        results.list(songId),
        practice.list(songId),
      ]);
      return { song, runs, marks };
    },
  });

  if (query.isError || !query.data) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-4">
        {query.isError ? (
          <>
            <p className="text-sm text-drum-snare">{query.error.message}</p>
            <Button onClick={() => void navigate({ to: "/" })}>Back to Library</Button>
          </>
        ) : (
          <Spinner label="Opening…" />
        )}
      </div>
    );
  }
  const { song, runs, marks } = query.data;
  const lastRun = runs.find((r) => r.difficulty === difficulty && r.pieces);
  const start =
    from !== undefined && to !== undefined ? { from, to } : (weakest(lastRun?.pieces ?? [])[0] ?? null);
  return <Practice song={song} marks={marks} difficulty={difficulty} start={start} />;
}

function Practice({
  song: opened,
  marks: openedMarks,
  difficulty,
  start,
}: {
  song: SongWithChart;
  marks: PracticeMark[];
  difficulty: Difficulty;
  start: Range | null;
}) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const toast = useToast();
  const { midiMapping, hitWindows, latencyOffsetMs, selectedDeviceIndex } = useRef(loadSettings()).current;
  useKit(selectedDeviceIndex);
  useSyncWarning(opened);

  // ── The song ────────────────────────────────────────────────────────
  const [song, setSong] = useState(opened);
  const [marks, setMarks] = useState(() => openedMarks.filter((m) => m.difficulty === difficulty));
  const all = useMemo(
    () => buildPlayNotes(song.chart, midiMapping, song.alignment),
    [song.chart, song.alignment, midiMapping],
  );
  const asked = useMemo(
    () => reduceToDifficulty(all.map((n) => ({ ...n, time: n.audioTime })), difficulty),
    [all, difficulty],
  );
  // From the chart as it was opened: fixing a note must not move the bars about.
  const [structure, setStructure] = useState(opened.structure);
  const map = useMemo(
    () =>
      mapSong(
        { ...opened, structure },
        buildPlayNotes(opened.chart, midiMapping, opened.alignment),
      ),
    [opened, structure, midiMapping],
  );
  const sound = useQuery({
    queryKey: ["practice-audio", song.id, song.audioFile, song.backingAudioFile, song.analysisAudioFile],
    queryFn: () => loadPracticeAudio(song),
    staleTime: Infinity,
    gcTime: 0, // a decoded song is ~100MB
  });
  const hasBand = !!sound.data?.band;

  // ── What to practice ────────────────────────────────────────────────
  const [range, setRange] = useState<Range>(() => start ?? map.pieces[0] ?? { from: 0, to: 0 });
  const [mode, setMode] = useState<Mode>("loop");
  const [chosenSpeed, setSpeed] = useState(0.7);
  const [autoSpeed, setAutoSpeed] = useState(true);
  const [off, setOff] = useState<ReadonlySet<DrumType>>(new Set());
  const [chosenMusic, setMusic] = useState<Music | null>(null);
  const [chosenGuide, setGuide] = useState<"others" | "all" | "none" | null>(null);
  const [click, setClick] = useState(false);
  const [stepIndex, setStep] = useState(0);
  const [fixSound, setFixSound] = useState<"played" | "written">("played");
  const [parts, setParts] = useState<"4" | "6">("4");

  const counts = useMemo(() => {
    const found: Partial<Record<DrumType, number>> = {};
    for (const n of notesIn(asked, range)) found[n.drumType] = (found[n.drumType] ?? 0) + 1;
    return found;
  }, [asked, range]);
  const inPassage = useMemo(() => DRUM_TYPES.filter((d) => counts[d]), [counts]);
  const steps = useMemo(() => buildSteps(counts), [counts]);
  const step = steps[Math.min(stepIndex, steps.length - 1)];

  const listening = mode === "build" && step.pads.length === 0;
  const speed = mode === "build" ? step.speed : chosenSpeed;
  const pads = useMemo(
    () =>
      new Set(mode === "fix" ? [] : mode === "build" ? step.pads : inPassage.filter((d) => !off.has(d))),
    [mode, step, inPassage, off],
  );
  // Without the drummer in the way when we can, and then the app fills in what you don't
  // play. Where the real drums can be heard, it would only double them.
  const usualMusic: Music = hasBand ? "band" : "full";
  const music: Music =
    mode === "fix"
      ? fixSound === "written"
        ? hasBand
          ? "band"
          : "off"
        : hasBand
          ? "drums"
          : "full"
      : listening
        ? "full"
        : (chosenMusic ?? usualMusic);
  const guideChoice = chosenGuide ?? (music === "full" || music === "drums" ? "none" : "others");
  const guide = useMemo(() => {
    if (mode === "fix") return new Set(fixSound === "written" ? DRUM_TYPES : []);
    if (listening || guideChoice === "none") return new Set<DrumType>();
    return new Set(DRUM_TYPES.filter((d) => guideChoice === "all" || !pads.has(d)));
  }, [mode, fixSound, listening, guideChoice, pads]);

  const loop = useMemo(
    () => planLoop({ ...range, speed, pads, guide, music: music === "off" ? 0 : 1, click }, map, all, asked),
    [range, speed, pads, guide, music, click, map, all, asked],
  );

  // ── Playing it ──────────────────────────────────────────────────────
  const [playing, setPlaying] = useState(false);
  const [round, setRound] = useState(0);
  const [reps, setReps] = useState<Rep[]>([]);
  const [message, setMessage] = useState<string | null>(null);
  const judge = useRef(new Judge([], hitWindows));
  /** Reps since anything changed: what the next move is decided on. */
  const recent = useRef<Rep[]>([]);
  const effects = useRef(new HitEffects());
  const waiter = useRef<{ waiter: Waiter; position: number } | null>(null);

  // Read it in the count-in; after that it would only cover the notes.
  useEffect(() => {
    if (message === null) return;
    const id = setTimeout(() => setMessage(null), 4000);
    return () => clearTimeout(id);
  }, [message, round]);

  const stop = useCallback(() => setPlaying(false), []);
  const again = (): void => setRound((r) => r + 1);

  // A different passage, speed or set of pads starts the count again.
  useEffect(() => {
    recent.current = [];
  }, [loop.spec.from, loop.spec.to, speed, pads]);
  useEffect(() => {
    setReps([]);
    setMessage(null);
    setStep(0);
  }, [range, mode]);

  const finishRound = (): void => {
    if (mode === "fix") return again();
    if (listening) {
      setMessage(null);
      setStep(1);
      return again();
    }
    judge.current.finish();
    if (judge.current.notes.length === 0) return again();
    const rep = summarize(judge.current.notes);
    setReps((r) => [rep, ...r].slice(0, 4));
    recent.current.push(rep);
    const move = nextMove(recent.current);

    if (move === "up" && inPassage.every((d) => pads.has(d))) {
      const mark = { ...range, speed, difficulty, playedAt: Date.now() };
      window.drumTrainer.practice
        .save(song.id, mark)
        .then((saved) => setMarks(saved.filter((m) => m.difficulty === difficulty)))
        .catch((error: Error) => toast.error(`Couldn't save your progress: ${error.message}`));
    }

    if (rep.hit === 0) setMessage(null);
    else if (move === "up" && mode === "build" && stepIndex < steps.length - 1) {
      setMessage(`Got it. Next: ${describe(steps[stepIndex + 1], inPassage)}`);
      setStep(stepIndex + 1);
    } else if (move === "up" && mode === "loop" && autoSpeed && speed < 1) {
      const next = toStep(speed + 0.1);
      setMessage(`Got it. Up to ${percent(next)}`);
      setSpeed(next);
    } else if (move === "up") {
      setMessage(speed === 1 ? "Got it, at full speed" : "Got it");
    } else if (move === "down" && mode === "build" && stepIndex > 1) {
      setMessage(`Let's go back a step: ${describe(steps[stepIndex - 1], inPassage)}`);
      setStep(stepIndex - 1);
    } else if (move === "down" && mode === "loop" && autoSpeed && speed > MIN_SPEED) {
      const next = toStep(speed - 0.1);
      setMessage(`Let's slow it down to ${percent(next)}`);
      setSpeed(next);
    } else setMessage(isClean(rep) ? "Clean. Once more" : null);
    again();
  };

  const player = usePracticeLoop({
    playing: playing && mode !== "wait",
    round,
    audio: sound.data,
    music,
    spec: loop.spec,
    onStart: () => {
      judge.current = new Judge(loop.mine, hitWindows);
    },
    onEnd: finishRound,
    onError: (error) => {
      stop();
      toast.error(error.message);
    },
  });

  // Wait for me: the loop's own notes, on a clock that stops at each one.
  useEffect(() => {
    if (!playing || mode !== "wait") return;
    const first = loop.mine[0]?.audioTime ?? 0;
    waiter.current = { waiter: new Waiter(loop.mine), position: first - 1 };
    return () => {
      waiter.current = null;
    };
  }, [playing, mode, loop, round]);

  // ── The kit ─────────────────────────────────────────────────────────
  const onHit = useRef<(drum: DrumType) => void>(() => undefined);
  onHit.current = (drum) => {
    if (!playing) {
      // The keyboard is out of reach from the drum stool.
      if (drum === "crash") setPlaying(true);
      return;
    }
    if (waiter.current) {
      if (off.has(drum)) return; // turned off: neither right nor wrong
      const { waiter: w } = waiter.current;
      const result = w.hit(drum, performance.now());
      if (result === "ignored") return;
      effects.current.show(drum, result === "right" ? "perfect" : "miss");
      if (w.done) {
        setMessage(w.wrong === 0 ? "All the way through, no wrong pads" : `All the way through, with ${w.wrong} wrong`);
        again();
      }
      return;
    }
    // THE CLOCK READ, as in Play. The loop is real time at any speed, so nothing scales.
    const position = player.position();
    if (position === null) return;
    const note = judge.current.hit(drum, position * 1000 - latencyOffsetMs);
    if (note?.judgment) effects.current.show(drum, note.judgment);
  };
  useEffect(
    () =>
      window.drumTrainer.midi.onNote(({ note }) => {
        const drum = midiMapping[note];
        if (drum) onHit.current(drum);
      }),
    [midiMapping],
  );

  // ── Drawing ─────────────────────────────────────────────────────────
  const container = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const playhead = useRef<((audioTime: number | null) => void) | null>(null);
  useCanvasSize(container, canvas);
  useEffect(() => {
    let frame = 0;
    let before = performance.now();
    const others: HighwayNote[] = loop.others.map((n) => ({ ...n, faded: true }));
    const still: HighwayNote[] = [...loop.mine, ...others].sort((a, b) => a.audioTime - b.audioTime);
    const offLanes = new Set(DRUM_TYPES.filter((d) => !pads.has(d)));
    let judged: Judge | null = null;
    let moving = still;

    const tick = (now: number): void => {
      frame = requestAnimationFrame(tick);
      const position = player.position();
      playhead.current?.(position === null ? null : range.from - loop.spec.lead + position * speed);
      const waiting = waiter.current;
      let currentTime = position ?? toLoopTime(range.from, loop.spec) - 0.1;
      let notes = still;
      if (waiting) {
        const { waiter: w } = waiting;
        const next = w.moments[w.index]?.audioTime ?? Infinity;
        waiting.position = Math.min(next, Math.max(waiting.position + (now - before) / 1000, w.moments[w.index - 1]?.audioTime ?? 0));
        currentTime = waiting.position;
        notes = still.filter((n) => n.faded || w.isPending(n.audioTime, n.drumType));
      } else if (position !== null) {
        judge.current.sweep(position * 1000 - latencyOffsetMs);
        if (judged !== judge.current) {
          judged = judge.current;
          moving = [...judged.notes, ...others].sort((a, b) => a.audioTime - b.audioTime);
        }
        notes = moving;
      }
      before = now;
      effects.current.prune(now);
      if (canvas.current) {
        drawHighway(canvas.current, {
          notes,
          cursor: 0, // a loop is short
          currentTime,
          now,
          effects: effects.current,
          lines: loop.bars,
          offLanes,
        });
      }
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [loop, pads, range, speed, player.position, latencyOffsetMs, mode]);

  // ── Moving about ────────────────────────────────────────────────────
  const pieceIndex = map.pieces.findIndex((p) => p.to > range.from + 0.1);
  const goTo = (piece: Piece | undefined): void => {
    if (piece) setRange({ from: piece.from, to: piece.to });
  };
  const following = map.pieces.find((p) => p.from > range.to - 0.1);
  const shiftByABeat = (): void => {
    const shifted = shiftBars(map, opened.alignment);
    setStructure(shifted);
    // Take the loop along: same length, one beat later.
    const later = (t: number): number => {
      const i = map.beats.findIndex((b) => b > t - 0.05);
      return map.beats[i + 1] ?? t;
    };
    setRange({ from: later(range.from), to: later(range.to) });
    window.drumTrainer.songs
      .setStructure(song.id, shifted)
      .catch((error: Error) => toast.error(`Couldn't save that: ${error.message}`));
  };
  const keys = useRef<(e: KeyboardEvent) => void>(() => undefined);
  keys.current = (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const actions: Record<string, () => void> = {
      " ": () => setPlaying((p) => !p),
      ArrowLeft: () => goTo(map.pieces[pieceIndex - 1]),
      ArrowRight: () => goTo(map.pieces[pieceIndex + 1]),
      ArrowUp: () => mode !== "build" && setSpeed((s) => toStep(s + 0.05)),
      ArrowDown: () => mode !== "build" && setSpeed((s) => toStep(s - 0.05)),
      Tab: () => mode === "fix" && setFixSound((s) => (s === "played" ? "written" : "played")),
    };
    if (e.key === "Tab" && mode !== "fix") return;
    const action = actions[e.key];
    if (!action) return;
    // Otherwise Space would also press whichever button was clicked last.
    e.preventDefault();
    action();
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => keys.current(e);
    window.addEventListener("keydown", onKey, { capture: true });
    return () => window.removeEventListener("keydown", onKey, { capture: true });
  }, []);

  // ── Fixing notes ────────────────────────────────────────────────────
  const undo = useRef<ChartNote[][]>([]);
  const [canUndo, setCanUndo] = useState(false);
  const showChart = (chart: ChartNote[], edited: boolean): void => {
    setSong((s) => ({ ...s, chart, chartEdited: edited, noteCount: chart.length }));
    setCanUndo(undo.current.length > 0);
    void queryClient.invalidateQueries({ queryKey: ["songs"] });
    void queryClient.removeQueries({ queryKey: ["song", song.id] });
  };
  const change = async (chart: ChartNote[]): Promise<void> => {
    undo.current.push(song.chart);
    showChart(chart, true);
    try {
      await window.drumTrainer.songs.setChart(song.id, chart);
    } catch (error) {
      undo.current.pop();
      showChart(song.chart, song.chartEdited);
      toast.error(`Couldn't save that: ${error instanceof Error ? error.message : error}`);
    }
  };
  const undoLast = async (): Promise<void> => {
    const chart = undo.current.pop();
    if (!chart) return;
    showChart(chart, true);
    await window.drumTrainer.songs.setChart(song.id, chart);
  };
  const putBack = async (): Promise<void> => {
    await window.drumTrainer.songs.restoreChart(song.id);
    const { chart } = await window.drumTrainer.songs.get(song.id);
    undo.current = [];
    showChart(chart, false);
  };

  if (map.pieces.length === 0) {
    return (
      <EmptyState
        title="Nothing to practice here"
        description="This song's chart has too few notes on drums the app knows. Check its drum mapping in Settings."
        action={<Button onClick={() => void navigate({ to: "/" })}>Back to Library</Button>}
      />
    );
  }

  const best = bestSpeed(marks, range);
  return (
    <div className="flex h-full flex-col">
      <header className="titlebar-drag flex h-13 shrink-0 items-center gap-3 border-b border-border-subtle pl-20 pr-3">
        <Button variant="ghost" onClick={() => void navigate({ to: "/" })}>
          <ArrowLeftIcon className="size-4" />
          Library
        </Button>
        <span className="min-w-0 flex-1 truncate text-sm font-semibold">{song.name}</span>
        <Button
          onClick={() =>
            void navigate({ to: "/gameplay/$songId", params: { songId: song.id }, search: { difficulty } })
          }
        >
          <PlayIcon className="size-4" />
          Play the whole song
        </Button>
      </header>

      <section className="shrink-0 border-b border-border-subtle px-5 pb-3 pt-3">
        <SongStrip map={map} duration={song.duration} range={range} marks={marks} onChange={setRange} />
        <div className="mt-2 flex items-center gap-1 text-sm">
          <Button
            variant="ghost"
            aria-label="Previous part"
            disabled={pieceIndex <= 0}
            onClick={() => goTo(map.pieces[pieceIndex - 1])}
          >
            <ChevronLeftIcon className="size-4" />
          </Button>
          <span className="font-medium">{rangeName(map, range)}</span>
          {best !== null && <span className="ml-1 text-drum-tom">clean at {percent(best)}</span>}
          <Button
            variant="ghost"
            aria-label="Next part"
            disabled={pieceIndex < 0 || pieceIndex >= map.pieces.length - 1}
            onClick={() => goTo(map.pieces[pieceIndex + 1])}
          >
            <ChevronRightIcon className="size-4" />
          </Button>
          <span className="flex-1" />
          {map.guessed && (
            <Button
              variant="ghost"
              className="text-text-muted"
              title="This song's chart doesn't say where its bars start, so the app guessed. If the count-in sounds off, press until it's right. It's remembered."
              onClick={shiftByABeat}
            >
              Bars start a beat later
            </Button>
          )}
          <Button
            variant="ghost"
            className="text-text-muted"
            disabled={!following}
            onClick={() => following && setRange({ from: range.from, to: following.to })}
          >
            Add {following ? `“${following.name}”` : "the next part"}
          </Button>
        </div>
      </section>

      <div className="flex min-h-0 flex-1">
        <div ref={container} className="relative min-w-0 flex-1 overflow-hidden">
          {/* Hidden, not removed: a new canvas would need measuring again. */}
          <canvas ref={canvas} className={mode === "fix" ? "hidden" : "absolute inset-0"} />
          {mode === "fix" && (
            <NoteGrid
              notes={notesIn(all, range)}
              song={map}
              range={range}
              parts={Number(parts)}
              playhead={playhead}
              onRemove={(n) => void change(removeHit(song, midiMapping, n.drumType, n.audioTime))}
              onAdd={(drum, t) => {
                const hits = notesIn(all, range).map((n: PlayNote) => n.audioTime);
                void change(addHit(song, midiMapping, drum, snap(t, map.beats, Number(parts), hits)));
              }}
            />
          )}
          {message && mode !== "fix" && (
            <div role="status" className="pointer-events-none absolute inset-x-0 top-6 text-center">
              <span className="rounded-full bg-surface-raised/90 px-4 py-2 text-base font-semibold">
                {message}
              </span>
            </div>
          )}
        </div>

        <aside className="flex w-88 shrink-0 flex-col gap-5 overflow-y-auto border-l border-border-subtle p-4">
          <Segmented label="How to practice" value={mode} options={MODES} onChange={setMode} />

          <div>
            <Button
              variant="accent"
              className="w-full justify-center py-3 text-base"
              disabled={!sound.data && mode !== "wait"}
              onClick={() => setPlaying((p) => !p)}
            >
              {playing ? <SquareIcon className="size-4" /> : <PlayIcon className="size-4" />}
              {playing ? "Stop" : sound.isLoading && mode !== "wait" ? "Loading the recording…" : "Start"}
            </Button>
            <p className="mt-1.5 text-center text-xs text-text-muted">
              {player.preparing
                ? "Getting it ready…"
                : playing
                  ? "Space stops it"
                  : "Space, or hit your crash"}
            </p>
            {sound.isError && <p className="mt-2 text-xs text-drum-snare">{sound.error.message}</p>}
          </div>

          {(mode === "loop" || mode === "fix") && (
            <Field label="Speed" value={percent(speed)}>
              <input
                type="range"
                aria-label="Speed"
                min={MIN_SPEED * 100}
                max={100}
                step={5}
                value={Math.round(speed * 100)}
                onChange={(e) => setSpeed(Number(e.target.value) / 100)}
                className="w-full accent-drum-hihat"
              />
              {mode === "loop" && (
                <Check checked={autoSpeed} onChange={setAutoSpeed}>
                  Speed up when I get it right
                </Check>
              )}
            </Field>
          )}

          {mode === "build" && (
            <Steps steps={steps} current={Math.min(stepIndex, steps.length - 1)} drums={inPassage} onPick={setStep} />
          )}

          {(mode === "loop" || mode === "wait") && (
            <Field label="I play">
              <div className="grid grid-cols-3 gap-1.5">
                {DRUM_TYPES.map((d) => {
                  const on = pads.has(d);
                  return (
                    <button
                      key={d}
                      aria-pressed={on}
                      disabled={!counts[d]}
                      title={counts[d] ? `${counts[d]} in this part` : "Not in this part"}
                      onClick={() => {
                        const next = new Set(off);
                        if (!next.delete(d)) next.add(d);
                        // With every pad off there would be nothing to do.
                        if (inPassage.some((p) => !next.has(p))) setOff(next);
                      }}
                      className="rounded-lg border px-2 py-2 text-xs font-medium transition disabled:opacity-25"
                      style={{
                        color: on ? DRUM_COLORS[d] : "var(--color-text-muted)",
                        borderColor: on ? DRUM_COLORS[d] : "var(--color-border-subtle)",
                        backgroundColor: on ? `${DRUM_COLORS[d]}1f` : "transparent",
                      }}
                    >
                      {DRUM_LABELS[d]}
                    </button>
                  );
                })}
              </div>
            </Field>
          )}

          {mode === "wait" && (
            <p className="text-xs leading-relaxed text-text-muted">
              The notes stop at each hit until you play it. Nothing is timed. Good for working out
              which hand goes where.
            </p>
          )}

          {(mode === "loop" || mode === "build") && !listening && (
            <Field label="I hear">
              <Segmented
                label="The recording"
                value={music}
                onChange={setMusic}
                options={[
                  { value: "band", label: "No drums", disabled: !hasBand, title: "The band without its drummer" },
                  { value: "drums", label: "Drums only", disabled: !hasBand, title: "The drummer without the band" },
                  { value: "full", label: "Recording", title: "The recording as it is" },
                  { value: "off", label: "Nothing", title: "Only the click and the app's drums" },
                ]}
              />
              {sound.data && !hasBand && <SeparateDrums song={song} onDone={setSong} />}
              <Segmented
                label="Drums the app plays"
                value={guideChoice}
                onChange={setGuide}
                className="mt-2"
                options={[
                  { value: "others", label: "+ My off pads", title: "The app plays the drums you turned off" },
                  { value: "all", label: "+ Every drum", title: "The app plays your part as well" },
                  { value: "none", label: "No extra" },
                ]}
              />
              <Check checked={click} onChange={setClick}>
                Click on every beat
              </Check>
            </Field>
          )}

          {mode === "fix" && (
            <FixPanel
              fixSound={fixSound}
              onSound={setFixSound}
              hasBand={hasBand}
              parts={parts}
              onParts={setParts}
              canUndo={canUndo}
              onUndo={() => void undoLast()}
              edited={song.chartEdited}
              onPutBack={() => void putBack()}
            />
          )}

          {reps.length > 0 && (mode === "loop" || mode === "build") && <Reps reps={reps} />}
        </aside>
      </div>
    </div>
  );
}

// ── Pieces of the side panel ──────────────────────────────────────────

function Field({ label, value, children }: { label: string; value?: string; children: React.ReactNode }) {
  return (
    <div>
      <div className="mb-1.5 flex items-baseline justify-between text-sm font-medium">
        {label}
        {value && <span className="text-lg tabular-nums">{value}</span>}
      </div>
      {children}
    </div>
  );
}

function Check({
  checked,
  onChange,
  children,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  children: string;
}) {
  return (
    <label className="mt-2 flex items-center gap-2 text-sm text-text-muted">
      <input
        type="checkbox"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
        className="size-4 accent-drum-hihat"
      />
      {children}
    </label>
  );
}

/** "Hi-Hat + Kick at 60%" */
function describe({ label, pads, speed }: Step, drums: DrumType[]): string {
  if (pads.length === 0) return label;
  const what = pads.length === drums.length ? "everything" : pads.map((d) => DRUM_LABELS[d]).join(" + ");
  return `${what} at ${percent(speed)}`;
}

function Steps({
  steps,
  current,
  drums,
  onPick,
}: {
  steps: Step[];
  current: number;
  drums: DrumType[];
  onPick: (index: number) => void;
}) {
  return (
    <ol className="space-y-0.5 text-sm">
      {steps.map((s, i) => (
        <li key={i}>
          <button
            aria-current={i === current ? "step" : undefined}
            onClick={() => onPick(i)}
            className={
              "flex w-full items-center gap-2 rounded-md px-2 py-1 text-left transition hover:bg-surface-hover " +
              (i === current ? "bg-surface-raised font-medium" : i < current ? "text-drum-tom" : "text-text-muted")
            }
          >
            <span className="w-4 text-right text-xs tabular-nums">{i < current ? "✓" : i + 1}</span>
            <span className="first-letter:uppercase">{describe(s, drums)}</span>
          </button>
        </li>
      ))}
    </ol>
  );
}

function Reps({ reps }: { reps: Rep[] }) {
  const [last, ...earlier] = reps;
  return (
    <div className="border-t border-border-subtle pt-4 text-sm">
      <div className="flex items-baseline justify-between">
        <span className="font-medium">Last time through</span>
        <span className={`tabular-nums ${isClean(last) ? "text-drum-tom" : ""}`}>
          {last.hit}/{last.total}
        </span>
      </div>
      <table className="mt-2 w-full text-xs tabular-nums">
        <tbody>
          {last.perDrum.map((d) => (
            <tr key={d.drumType}>
              <td className="py-0.5 font-medium" style={{ color: DRUM_COLORS[d.drumType] }}>
                {DRUM_LABELS[d.drumType]}
              </td>
              <td className="text-right">
                {d.hit}/{d.total}
              </td>
              <td className="pl-3 text-right text-text-muted">{lean(d)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {earlier.length > 0 && (
        <p className="mt-2 text-xs text-text-muted">
          Before that: {earlier.map((r) => percent(r.hit / r.total)).join(", ")}
        </p>
      )}
    </div>
  );
}

/** Under 10ms either way is nobody's fault. */
function lean({ hit, leanMs }: { hit: number; leanMs: number }): string {
  if (hit === 0) return "";
  if (Math.abs(leanMs) < 10) return "on time";
  return `${Math.abs(Math.round(leanMs))} ms ${leanMs < 0 ? "early" : "late"}`;
}

/** For songs that came as one recording and never had their drums separated. */
function SeparateDrums({ song, onDone }: { song: SongWithChart; onDone: (song: SongWithChart) => void }) {
  const toast = useToast();
  const [stage, setStage] = useState<string | null>(null);
  const able = useQuery({
    queryKey: ["songs:canTranscribe"],
    queryFn: () => window.drumTrainer.songs.canTranscribe(),
  });
  if (!able.data) return null;
  const run = async (): Promise<void> => {
    setStage("starting…");
    const { songs } = window.drumTrainer;
    const unsubscribe = songs.onTranscribeProgress(setStage);
    try {
      onDone({ ...song, ...(await songs.separateDrums(song.id)) });
    } catch (error) {
      toast.error(`Couldn't separate the drums: ${error instanceof Error ? error.message : error}`);
    } finally {
      unsubscribe();
      setStage(null);
    }
  };
  return (
    <Button className="mt-2 w-full justify-center" disabled={stage !== null} onClick={() => void run()}>
      {stage ?? "Separate the drums (about a minute)"}
    </Button>
  );
}

function FixPanel({
  fixSound,
  onSound,
  hasBand,
  parts,
  onParts,
  canUndo,
  onUndo,
  edited,
  onPutBack,
}: {
  fixSound: "played" | "written";
  onSound: (sound: "played" | "written") => void;
  hasBand: boolean;
  parts: "4" | "6";
  onParts: (parts: "4" | "6") => void;
  canUndo: boolean;
  onUndo: () => void;
  edited: boolean;
  onPutBack: () => void;
}) {
  return (
    <>
      <Field label="Compare">
        <Segmented
          label="Compare"
          value={fixSound}
          onChange={onSound}
          options={[
            {
              value: "played",
              label: hasBand ? "The real drums" : "The recording",
              title: "What the drummer played",
            },
            { value: "written", label: "The chart", title: "What these notes say" },
          ]}
        />
        <p className="mt-2 text-xs leading-relaxed text-text-muted">
          Tab switches. Where the two differ, the chart is wrong: click a note to remove it, or an
          empty spot to add one.
        </p>
      </Field>
      <Field label="Grid">
        <Segmented
          label="Grid"
          value={parts}
          onChange={onParts}
          options={[
            { value: "4", label: "Sixteenths" },
            { value: "6", label: "Triplets" },
          ]}
        />
      </Field>
      <div className="flex gap-2">
        <Button className="flex-1 justify-center" disabled={!canUndo} onClick={onUndo}>
          <Undo2Icon className="size-4" />
          Undo
        </Button>
        <Button className="flex-1 justify-center" disabled={!edited} onClick={onPutBack}>
          Original chart
        </Button>
      </div>
    </>
  );
}

