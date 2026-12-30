/**
 * Gameplay — scrolling lanes, live judging against the audio clock.
 *
 * THE CLOCK RULE (CLAUDE.md → Principles): judging reads `audioEl.currentTime`
 * at the instant a note-on arrives, minus `latencyOffsetMs`. The backend's MIDI
 * timestamp is never compared to audio time — the two clocks share no origin.
 * All transport lag is absorbed by the calibration offset.
 *
 * TWO CORRECTIONS, DIFFERENT JOBS — do not merge them:
 *   song.alignment      — where the CHART sits in the RECORDING (per song).
 *                         Applied once here, up front: every note's `audioTime`
 *                         is precomputed, so the rest of this file compares
 *                         audio time to audio time and never thinks about it again.
 *   latencyOffsetMs     — HARDWARE lag (global, from calibration). Applied at
 *                         judge time to the incoming hit.
 *
 * The lanes are a raw <canvas> on requestAnimationFrame: see highway.ts.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useParams, useSearch } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { Loader2Icon, PauseIcon, PlayIcon, XIcon } from "lucide-react";

import type {
  Difficulty,
  DrumType,
  JudgmentBreakdown,
  ResultInput,
  SongWithChart,
} from "../../shared/types.js";
import { reduceToDifficulty } from "../../shared/difficulty.js";
import { Button, useToast } from "../components/ui.js";
import { songAudioUrl } from "../lib/audio.js";
import { drawHighway, HitEffects, useCanvasSize } from "../lib/highway.js";
import { blankBreakdown, finalAccuracy, Judge, runningAccuracy, scoreForHit } from "../lib/judge.js";
import { buildPlayNotes } from "../lib/play-notes.js";
import { loadSettings } from "../lib/settings.js";

function buildPerDrum(): Record<DrumType, JudgmentBreakdown> {
  return {
    kick: blankBreakdown(),
    snare: blankBreakdown(),
    hihat: blankBreakdown(),
    tom: blankBreakdown(),
    crash: blankBreakdown(),
    ride: blankBreakdown(),
  };
}

/** m:ss for the HUD clock. Not used for judging — display only. */
function formatClock(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

export function GameplayView() {
  const { songId } = useParams({ from: "/gameplay/$songId" });
  const { difficulty } = useSearch({ from: "/gameplay/$songId" });
  const navigate = useNavigate();

  const songQuery = useQuery({
    queryKey: ["song", songId],
    queryFn: () => window.drumTrainer.songs.get(songId),
  });

  if (songQuery.isError) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-4 bg-surface">
        <p className="text-sm text-drum-snare">{songQuery.error.message}</p>
        <Button onClick={() => void navigate({ to: "/" })}>Back to Library</Button>
      </div>
    );
  }
  if (!songQuery.data) {
    return (
      <div className="flex h-full items-center justify-center bg-surface">
        <Loader2Icon className="size-8 animate-spin text-text-muted" />
      </div>
    );
  }

  return <GameplayCanvas song={songQuery.data} difficulty={difficulty} />;
}

function GameplayCanvas({ song, difficulty }: { song: SongWithChart; difficulty: Difficulty }) {
  const navigate = useNavigate();
  const toast = useToast();
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const audioRef = useRef<HTMLAudioElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const frameRef = useRef(0);

  // Settings are read ONCE per session: changing hit windows mid-song would
  // silently rescore the half already played.
  const settingsRef = useRef(loadSettings());
  const { midiMapping, hitWindows, latencyOffsetMs, selectedDeviceIndex } = settingsRef.current;

  const [phase, setPhase] = useState<"countdown" | "playing" | "paused" | "ended">("countdown");
  const [countdown, setCountdown] = useState(3);
  const [displayScore, setDisplayScore] = useState(0);
  const [displayCombo, setDisplayCombo] = useState(0);
  const [displayAccuracy, setDisplayAccuracy] = useState(100);
  /**
   * Elapsed audio time, shown in the HUD.
   *
   * Exists so a player can SAY WHERE a problem is. "The hi-hat sounds wrong"
   * is unactionable; "the hi-hat sounds wrong at 1:12" points a probe at four
   * bars. Ticks at ~4Hz rather than per-frame — this is a clock to read aloud,
   * not part of judging, and re-rendering the HUD 60 times a second to animate
   * a seconds counter would be pure waste.
   */
  const [displayTime, setDisplayTime] = useState(0);

  const scoreRef = useRef(0);
  const comboRef = useRef(0);
  const maxComboRef = useRef(0);
  const overallRef = useRef<JudgmentBreakdown>(blankBreakdown());
  const perDrumRef = useRef<Record<DrumType, JudgmentBreakdown>>(buildPerDrum());
  const endedRef = useRef(false);
  const effectsRef = useRef(new HitEffects());

  /** Notes in AUDIO time, sorted. What's left out, and why: see play-notes.ts. */
  const judgeRef = useRef(new Judge([], hitWindows));
  const totalNotes = useMemo(() => {
    // Thin LAST. Reduction is per lane, so it has to see the notes the player is
    // really judged on: spending its budget on unmapped or doubled notes would
    // leave holes once those are dropped.
    const full = buildPlayNotes(song.chart, midiMapping, song.alignment).map((n) => ({
      ...n,
      time: n.audioTime,
    }));
    judgeRef.current = new Judge(reduceToDifficulty(full, difficulty), hitWindows);
    return judgeRef.current.notes.length;
  }, [song.chart, song.alignment, midiMapping, difficulty, hitWindows]);

  // ── Warn if this song was never synced ──────────────────────────────
  useEffect(() => {
    if (song.alignment.source === "none") {
      toast.error(
        `“${song.name}” hasn't been synced, so the chart may not line up with the audio. Judging will look wrong — sync it from the Library first.`,
      );
    } else if (song.alignment.check && !song.alignment.check.trusted) {
      toast.error(`“${song.name}” needs a listen in Sync. ${song.alignment.check.reason ?? ""}`);
    }
  }, [song.alignment, song.name, toast]);

  // ── MIDI device ─────────────────────────────────────────────────────
  useEffect(() => {
    if (selectedDeviceIndex === null) {
      toast.error("No MIDI device selected — pick your kit in Settings. Nothing will be judged.");
      return;
    }
    // One attempt, one message. Retrying a device that isn't there just floods
    // the screen; the player needs to leave and fix it in Settings either way.
    window.drumTrainer.midi.openDevice(selectedDeviceIndex).catch(() => {
      toast.error(
        "Couldn't open your MIDI device — it may have been unplugged. Nothing will be judged. Check it in Settings.",
      );
    });
    return () => {
      void window.drumTrainer.midi.closeDevice().catch(() => undefined);
    };
  }, [selectedDeviceIndex, toast]);

  // ── Countdown ───────────────────────────────────────────────────────
  useEffect(() => {
    let n = 3;
    const id = setInterval(() => {
      n -= 1;
      if (n <= 0) {
        clearInterval(id);
        setPhase("playing");
        void audioRef.current?.play().catch(() => {
          toast.error("Audio failed to play.");
        });
      } else {
        setCountdown(n);
      }
    }, 1000);
    return () => clearInterval(id);
  }, [toast]);

  const syncDisplay = useCallback(() => {
    setDisplayScore(scoreRef.current);
    setDisplayCombo(comboRef.current);
    setDisplayAccuracy(runningAccuracy(overallRef.current));
  }, []);

  // ── Judging ─────────────────────────────────────────────────────────
  useEffect(() => {
    if (phase !== "playing") return;

    return window.drumTrainer.midi.onNote((event) => {
      if (endedRef.current) return;

      const drumType = midiMapping[event.note];
      if (!drumType) return; // unmapped → ignored, never a miss

      const audio = audioRef.current;
      if (!audio) return;

      // THE CLOCK READ. Audio time at this instant, corrected for hardware lag.
      const hitMs = audio.currentTime * 1000 - latencyOffsetMs;

      const note = judgeRef.current.hit(drumType, hitMs);
      if (!note?.judgment) return; // a stray hit: not a judgement, not a miss
      const { judgment } = note;

      comboRef.current += 1;
      maxComboRef.current = Math.max(maxComboRef.current, comboRef.current);
      scoreRef.current += scoreForHit(judgment, comboRef.current);
      overallRef.current[judgment] += 1;
      perDrumRef.current[drumType][judgment] += 1;

      effectsRef.current.show(drumType, judgment);
      syncDisplay();
    });
  }, [phase, midiMapping, latencyOffsetMs, syncDisplay]);

  // ── Miss detection + render loop ────────────────────────────────────
  useEffect(() => {
    if (phase !== "playing" && phase !== "paused") return;
    const canvas = canvasRef.current;
    if (!canvas) return;

    const tick = (now: number) => {
      if (endedRef.current) return;
      const currentTime = audioRef.current?.currentTime ?? 0;

      if (phase === "playing") {
        // On the same corrected clock as the hits. Without that, a kit with a 60ms offset
        // loses the last 60ms of "late" to misses called before the hit has arrived.
        const missed = judgeRef.current.sweep(currentTime * 1000 - latencyOffsetMs);
        for (const note of missed) {
          overallRef.current.miss += 1;
          perDrumRef.current[note.drumType].miss += 1;
        }
        if (missed.length > 0) {
          comboRef.current = 0;
          syncDisplay();
        }
      }

      effectsRef.current.prune(now);
      setDisplayTime((prev) =>
        Math.abs(currentTime - prev) >= 0.25 ? currentTime : prev,
      );
      const { notes, cursor } = judgeRef.current;
      drawHighway(canvas, { notes, cursor, currentTime, now, effects: effectsRef.current });
      frameRef.current = requestAnimationFrame(tick);
    };

    frameRef.current = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frameRef.current);
  }, [phase, latencyOffsetMs, syncDisplay]);

  const finish = useCallback(async () => {
    if (endedRef.current) return;
    endedRef.current = true;
    cancelAnimationFrame(frameRef.current);
    setPhase("ended");

    // Anything never reached is a miss.
    for (const note of judgeRef.current.finish()) {
      overallRef.current.miss += 1;
      perDrumRef.current[note.drumType].miss += 1;
    }

    const input: ResultInput = {
      songId: song.id,
      score: scoreRef.current,
      // The SAVED accuracy uses the spec formula (over every note), not the HUD's.
      accuracy: finalAccuracy(overallRef.current, totalNotes),
      maxCombo: maxComboRef.current,
      totalNotes,
      overall: { ...overallRef.current },
      perDrum: { ...perDrumRef.current },
      difficulty,
    };

    try {
      await window.drumTrainer.results.save(input);
    } catch (error) {
      toast.error(`Couldn't save your result: ${error instanceof Error ? error.message : error}`);
    }
    await window.drumTrainer.midi.closeDevice().catch(() => undefined);
    void navigate({ to: "/results/$songId", params: { songId: song.id } });
  }, [song.id, totalNotes, navigate, toast]);

  const quit = async () => {
    endedRef.current = true;
    cancelAnimationFrame(frameRef.current);
    audioRef.current?.pause();
    await window.drumTrainer.midi.closeDevice().catch(() => undefined);
    void navigate({ to: "/" });
  };

  /**
   * Pause/resume. The original had a pause button and no way back — audio
   * stopped, the loop kept running against a frozen clock, and the only exit was
   * quitting. Judging is disabled while paused so a stray pad hit can't score.
   */
  const togglePause = () => {
    const audio = audioRef.current;
    if (!audio) return;
    if (phase === "playing") {
      audio.pause();
      setPhase("paused");
    } else if (phase === "paused") {
      void audio.play().catch(() => toast.error("Couldn't resume audio."));
      setPhase("playing");
    }
  };

  useCanvasSize(containerRef, canvasRef);

  return (
    <div className="flex h-full flex-col bg-surface">
      <div className="titlebar-drag flex shrink-0 items-center justify-between px-4 pb-3 pt-10">
        <div className="flex items-center gap-2">
          <Button variant="ghost" onClick={() => void quit()} aria-label="Quit">
            <XIcon className="size-4" />
          </Button>
          <Button
            variant="ghost"
            onClick={togglePause}
            aria-label={phase === "paused" ? "Resume" : "Pause"}
            disabled={phase === "countdown" || phase === "ended"}
          >
            {phase === "paused" ? <PlayIcon className="size-4" /> : <PauseIcon className="size-4" />}
          </Button>
          <span className="max-w-40 truncate text-sm text-text-muted">{song.name}</span>
        </div>
        <div className="flex items-center gap-6">
          <Stat label="TIME" value={formatClock(displayTime)} />
          <Stat label="COMBO" value={`${displayCombo}x`} />
          <Stat label="ACCURACY" value={`${displayAccuracy.toFixed(1)}%`} />
          <Stat label="SCORE" value={displayScore.toLocaleString()} />
        </div>
      </div>

      <div ref={containerRef} className="relative flex-1 overflow-hidden">
        <canvas ref={canvasRef} className="absolute inset-0" />

        {phase === "countdown" && (
          <Overlay>
            <span className="text-[120px] font-black leading-none tabular-nums">{countdown}</span>
          </Overlay>
        )}
        {phase === "paused" && (
          <Overlay>
            <div className="flex flex-col items-center gap-4">
              <span className="text-3xl font-bold">Paused</span>
              <Button variant="accent" onClick={togglePause}>
                <PlayIcon className="size-4" />
                Resume
              </Button>
            </div>
          </Overlay>
        )}
        {phase === "ended" && (
          <Overlay>
            <div className="flex flex-col items-center gap-3">
              <p className="text-2xl font-bold">Saving…</p>
              <Loader2Icon className="size-8 animate-spin text-text-muted" />
            </div>
          </Overlay>
        )}
      </div>

      <audio
        ref={audioRef}
        src={songAudioUrl(song)}
        onEnded={() => void finish()}
        onError={() => toast.error("Audio failed to load.")}
        style={{ display: "none" }}
      />
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="text-center">
      <div className="text-[10px] tracking-wide text-text-muted">{label}</div>
      <div className="text-xl font-bold tabular-nums">{value}</div>
    </div>
  );
}

function Overlay({ children }: { children: React.ReactNode }) {
  return (
    <div className="absolute inset-0 flex items-center justify-center bg-black/65">{children}</div>
  );
}
