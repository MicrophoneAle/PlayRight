import * as Tone from 'tone';
import type { AudioEngine } from './AudioEngine.ts';
import {
  buildConsecutiveSameNoteKeySet,
  buildFermataPlaybackContext,
  buildFinalNoteKeySet,
  buildPlaybackFermataOffsetsByStep,
  buildNextSameMidiAttackOnsets,
  buildStepPlaybackDurationQuarterNotesByStep,
  isPlaybackTieContinuation,
  isRepeatedPlaybackAttack,
  noteDurationQuarterNotes,
  noteTakesPedalSustain,
  pedalRingEndOnset,
  playbackNoteKey,
  playbackReleaseOnsetQuarterNotes,
  PLAYBACK_ARTICULATION_GAP_MIN_QUARTERS,
  PLAYBACK_CATCHUP_RESYNC_LEAD_QUARTERS,
  PLAYBACK_MAX_WINDOW_LAG_QUARTERS,
  PLAYBACK_SCHEDULE_AHEAD_QUARTERS,
  PLAYBACK_SCHEDULE_EXTENSION_LEAD_QUARTERS,
  PLAYBACK_RELEASE_TAIL_SECONDS,
  PLAYBACK_STALL_DROP_SECONDS,
  PLAYBACK_VOICE_BUDGET,
  resolveNotePlaybackDurationQuarterNotes,
  quarterNotesToTickDuration,
  quartersToTicks,
  scheduledPlaybackAttackQuarterNotes,
  tempoBpmAtOnset,
} from './playbackTiming.ts';
import { planPedalVoiceEnds, TempoClock, type PedalVoice } from './pedalVoicePlan.ts';
import type { FermataPlaybackContext } from './playbackTiming.ts';
import { TEMPO_FACTOR_MAX, useEngineStore } from '../store/useEngineStore.ts';
import { PlayingMidiPressTracker } from './playingMidiPressTracker.ts';
import { getDisplayNotesForStep } from './practiceSteps.ts';
import type {
  GraceNoteInfo,
  Hand,
  PedalSpan,
  PlaybackOrder,
  PlaybackScript,
  ScriptNote,
} from '../types/index.ts';

/**
 * Whole-script derived timing data (fermata context/offsets, final-note keys,
 * consecutive-same-note keys, per-step durations) used by every rolling
 * schedule-window extension. These are pure functions of (script,
 * divisionsPerQuarter) - they don't depend on which window is being
 * scheduled - so recomputing them from scratch on every extension (up to
 * several ms of synchronous work on longer scores, measured via
 * schedule-window-cost-observe.temp.test.ts) is wasted main-thread time that
 * lands inside the same Transport callback responsible for scheduling
 * near-future note attacks, right before that callback reads transport.ticks
 * to detect rolling-window lag. That read-after-heavy-work ordering made the
 * lag detector partly measure its own computation time, baking a small but
 * audible seam into nearly every window boundary.
 */
interface ScheduleDerivedData {
  script: PlaybackScript;
  divisionsPerQuarter: number;
  /**
   * The resolved playback sequence from R1 (identity for non-repeat scores).
   * The rolling window iterates ENTRIES of this order. The document script is
   * never reordered.
   */
  playbackOrder: PlaybackOrder;
  /** True when playbackOrder is the exact identity mapping. */
  isIdentityOrder: boolean;
  /**
   * Virtual step sequence over playbackOrder entries (onset = playbackOnset,
   * order = entry index, notes shared with the document steps). Aliases the
   * document script itself when the order is identity, so identity scores
   * compute exactly the same tables as before R1.
   */
  entryScript: PlaybackScript;
  // These document-indexed, pass-INVARIANT tables drive each note's own
  // sounded duration (incl. staccato/fermata length), which must not depend
  // on which repeat pass the note is played on.
  finalNoteKeys: Set<string>;
  fermataContext: FermataPlaybackContext;
  consecutiveSameNoteKeys: Set<string>;
  stepDurations: number[];
  // These entry-indexed, pass-DEPENDENT tables drive the unrolled attack
  // timeline, where a backward jump creates real new adjacency (last note of
  // an ending against the repeat target's first note).
  entryFinalNoteKeys: Set<string>;
  entryFermataOffsets: number[];
  entryAttackQuarters: number[];
  /** True when a repeat/volta discontinuity sits between entry k and k+1. */
  jumpBoundaryAfterEntry: boolean[];
  /** Playback-time quarters of the first discontinuity at/after each entry (Infinity when none). */
  nextJumpBoundaryQuarters: number[];
  /** First (lowest-pass) entry index for each document step, which drives seek. */
  firstEntryIndexByStep: number[];
  /** Latest release on the unrolled timeline (end-of-piece event time). */
  pieceEndQuarters: number;
  /** scoreTiming.pedalSpans at compute time (empty when the score has none). */
  pedalSpans: PedalSpan[];
  /** Played lengths of every attacked note, keyed `entryIndex:hand:midi`. */
  entryNoteLengths: Map<string, EntryNoteLength>;
}

/** How long an attacked note plays, in quarters from its attack. */
interface EntryNoteLength {
  /** Until the key is let go: drives the highlights, which the pedal does not hold. */
  keyQuarters: number;
  /**
   * Until the sound is released, pedal included. Expressed at the attack's
   * tempo, because Tone converts a duration to seconds at the current one.
   */
  soundQuarters: number;
}

/**
 * Cap a note's sounded length so its release never crosses the next repeat
 * jump discontinuity, since nothing may keep sounding across a backward jump. The
 * clamp leaves the minimum articulation gap before the post-jump attack so a
 * same-pitch re-strike at the jump target still re-triggers. No-op (boundary
 * = Infinity) for identity orders and for notes ending before the boundary.
 */
function clampPlayedQuartersToJumpBoundary(
  playedQuarters: number,
  attackOnsetQuarters: number,
  boundaryQuarters: number,
): number {
  if (!Number.isFinite(boundaryQuarters)) {
    return playedQuarters;
  }

  const maxPlayed =
    boundaryQuarters - attackOnsetQuarters - PLAYBACK_ARTICULATION_GAP_MIN_QUARTERS;
  if (playedQuarters <= maxPlayed) {
    return playedQuarters;
  }

  return Math.max(Math.min(playedQuarters, maxPlayed), 0.01);
}

function getTransport(): ReturnType<typeof Tone.getTransport> {
  return Tone.getTransport();
}

/**
 * Clamp a computed tick to a finite, non-decreasing integer before it reaches
 * Tone's Transport.
 *
 * scheduleFromEntry computes every event's tick synchronously from
 * playbackTiming's fermata/duration math and hands it straight to
 * transport.scheduleOnce as a "<ticks>i" string. A NaN/Infinity or
 * out-of-order tick breaks Tone's ordered Timeline silently. Tone's Clock also
 * advances one whole tick at a time, so fractional ticks are never matched and
 * their events are skipped forever.
 */
function safeTickTime(
  rawTicks: number,
  minTick: number,
  label: string,
  context: Record<string, unknown>,
): { text: string; tick: number } {
  const roundedTicks = Math.round(rawTicks);

  if (Number.isFinite(roundedTicks) && roundedTicks >= minTick) {
    return { text: `${roundedTicks}i`, tick: roundedTicks };
  }

  const fallbackTick = minTick + 1;
  console.error(
    `[PlaybackEngine] ${label} produced a non-finite/out-of-order tick - clamped to avoid corrupting Tone's Transport Timeline`,
    { ...context, rawTicks, minTick, fallbackTick },
  );
  return { text: `${fallbackTick}i`, tick: fallbackTick };
}

/** Visual-only delay before a same-pitch re-strike press paints (~2 frames). */
const PLAYBACK_CONSECUTIVE_VISUAL_PRESS_DELAY_MS = 40;

/**
 * Crushed grace-note length, a 32nd note's worth of time
 * (divisionsPerQuarter / 8 divisions = 1/8 quarter note). Graces play
 * back-to-back ending exactly at their main note's attack. The time is
 * borrowed from the preceding note's tail, never from the main note's own
 * onset or duration. As a v1 simplification, appoggiaturas use this same
 * crushed duration as acciaccaturas. Proper appoggiatura time-stealing from
 * the main note is a later refinement.
 */
const GRACE_NOTE_DURATION_QUARTERS = 1 / 8;

export {
  PLAYBACK_SCHEDULE_AHEAD_QUARTERS,
  PLAYBACK_SCHEDULE_EXTENSION_LEAD_QUARTERS,
  PLAYBACK_MAX_WINDOW_LAG_QUARTERS,
} from './playbackTiming.ts';

export class PlaybackEngine {
  private audioEngine: AudioEngine | null = null;
  private scheduledEventIds: number[] = [];
  private pendingPressTimeouts = new Set<ReturnType<typeof setTimeout>>();
  private playingPressTracker = new PlayingMidiPressTracker();
  private readonly scheduledReleaseTickByPressId = new Map<number, number>();
  private isPlaying = false;
  private isPaused = false;
  private hasFinishedPiece = false;
  private storeSubscriptionInitialized = false;
  private nextUnscheduledEntryIndex = 0;
  private lastScheduledAttackTick = -1;
  /** PlaybackOrder entry whose attack must fire after a sheet seek (Tone skips same-tick events). */
  private seekTargetEntryIndex: number | null = null;
  private scheduleDerivedData: ScheduleDerivedData | null = null;
  /**
   * Pending rAF that coalesces Zustand visual writes (step + keyboard highlights)
   * to one commit per frame during live playback. Dense bars otherwise drive
   * dozens of 88-key PianoKeyboard re-renders inside Tone transport callbacks
   * and starve the audio lookahead.
   */
  private visualStoreSyncFrame: number | null = null;
  private pendingStepVisual: { stepIndex: number; entryIndex: number } | null =
    null;
  /** Bumped by every play() and every cancel, so a superseded start never runs. */
  private startRequestId = 0;
  /** Settles a play() held for the sheet's first render (false = cancelled). */
  private settlePendingStart: ((ready: boolean) => void) | null = null;
  /** True while dropping a stalled backlog, so the warning logs once per stall. */
  private inClockStall = false;

  /** Subscribe to store changes once. Safe to call repeatedly (StrictMode, HMR). */
  ensureStoreSubscription(): void {
    if (this.storeSubscriptionInitialized) {
      return;
    }

    this.storeSubscriptionInitialized = true;

    useEngineStore.subscribe((state, prevState) => {
      if (
        state.script !== prevState.script ||
        state.scoreTiming !== prevState.scoreTiming
      ) {
        this.stop();
        return;
      }

      if (state.playMode !== prevState.playMode) {
        this.syncAfterPlayModeChange(state.playMode);
      }
    });
  }

  attachAudioEngine(audioEngine: AudioEngine): void {
    this.audioEngine = audioEngine;
  }

  async play(): Promise<void> {
    const { script, scoreTiming } = useEngineStore.getState();
    if (!script || !scoreTiming || script.length === 0) {
      return;
    }

    const engine = this.audioEngine;
    if (!engine) {
      return;
    }

    this.cancelPendingStart();
    const requestId = this.startRequestId;
    // Kick audio off now, inside the user gesture, so a held start does not
    // outlive the gesture's activation and so samples load during the render.
    const audioReady = engine.warm().then(() => engine.init());
    // A cancelled start returns without awaiting it; the await below still throws.
    audioReady.catch(() => undefined);

    // Hold the transport start until the sheet's first render is done. That
    // render is synchronous (seconds on large scores) and blocks the main
    // thread, where Tone's clock runs: started under it, the opening plays as
    // silence followed by a burst of late attacks.
    if (useEngineStore.getState().sheetRenderPending) {
      const ready = await this.waitForSheetRender(script);
      if (!ready || requestId !== this.startRequestId) {
        return;
      }
    }

    await audioReady;
    if (requestId !== this.startRequestId || useEngineStore.getState().script !== script) {
      return;
    }

    const restartingFromEnd = this.hasFinishedPiece;
    if (restartingFromEnd) {
      this.hasFinishedPiece = false;
      useEngineStore.getState().actions.setStepIndex(0);
    }

    const { currentStepIndex } = useEngineStore.getState();
    const startIndex = restartingFromEnd
      ? 0
      : Math.min(Math.max(currentStepIndex, 0), script.length - 1);
    const derived = this.getScheduleDerivedData(
      script,
      scoreTiming.divisionsPerQuarter,
    );
    // Start from the step's FIRST pass on the unrolled timeline.
    const startEntryIndex = restartingFromEnd
      ? 0
      : derived.firstEntryIndexByStep[startIndex];
    const startOnsetQuarters = derived.entryAttackQuarters[startEntryIndex];

    this.clearScheduledEvents();
    const transport = getTransport();
    transport.stop();
    this.applyTempoForDocumentOnset(script[startIndex]?.onset ?? 0, scoreTiming);
    transport.ticks = Math.round(quartersToTicks(startOnsetQuarters, this.transportPpq()));
    this.applyStepVisual(
      derived.playbackOrder[startEntryIndex].stepIndex,
      startEntryIndex,
    );
    this.scheduleFromEntry(startEntryIndex);

    const { actions } = useEngineStore.getState();
    actions.setPlaybackActive(true);
    actions.setPlaybackFinished(false);
    actions.setPlaybackPaused(false);

    this.isPlaying = true;
    this.isPaused = false;
    this.inClockStall = false;
    transport.start();
  }

  /**
   * Resolve true once the sheet's first render finishes, or false if the start
   * is cancelled (pause/stop/new play) or the score changes first. Sets
   * isPlaybackStartPending meanwhile so the Play control can say it is waiting.
   */
  private waitForSheetRender(script: PlaybackScript): Promise<boolean> {
    const { actions } = useEngineStore.getState();
    actions.setPlaybackStartPending(true);
    return new Promise<boolean>((resolve) => {
      let unsubscribe: (() => void) | null = null;
      const settle = (ready: boolean) => {
        if (this.settlePendingStart !== settle) {
          return;
        }
        this.settlePendingStart = null;
        unsubscribe?.();
        useEngineStore.getState().actions.setPlaybackStartPending(false);
        resolve(ready);
      };
      this.settlePendingStart = settle;
      unsubscribe = useEngineStore.subscribe((state) => {
        if (state.script !== script) {
          settle(false);
        } else if (!state.sheetRenderPending) {
          settle(true);
        }
      });
    });
  }

  /** Abandon a play() still held for the sheet render. No-op otherwise. */
  cancelPendingStart(): void {
    this.startRequestId += 1;
    this.settlePendingStart?.(false);
  }

  pause(): void {
    this.cancelPendingStart();
    if (!this.isPlaying || this.isPaused) {
      return;
    }

    getTransport().pause();
    this.isPaused = true;
    this.clearPlayingNotes();
    // Transport.pause() only stops the tick clock. Voices already handed to
    // WebAudio keep sounding on the audio clock until their own scheduled
    // stop, so without this a pause left notes ringing while clearPlayingNotes
    // had already told the keyboard nothing was held.
    this.audioEngine?.releaseAll();
    useEngineStore.getState().actions.setPlaybackPaused(true);
  }

  resume(): void {
    // Nothing to resume unless the engine is paused. This intentionally allows
    // the restart-armed state (isPaused=true, isPlaying=false) through, which
    // the old `!this.isPlaying` guard rejected, silently breaking Restart→Play.
    if (!this.isPaused) {
      return;
    }

    // For an end-of-piece replay, play() resets to step 0 and reschedules everything.
    if (this.hasFinishedPiece) {
      void this.play();
      return;
    }

    // Reschedule only when no events remain. A mid-piece pause keeps its
    // scheduled events, so it resumes in place. restart() clears them (and
    // resets the step to 0), so this rebuilds the schedule from the current
    // step, a fresh start from wherever the step index now points.
    if (this.scheduledEventIds.length === 0) {
      const { currentStepIndex, script, scoreTiming } = useEngineStore.getState();
      if (script && scoreTiming) {
        const resumeIndex = Math.min(
          Math.max(currentStepIndex, 0),
          script.length - 1,
        );
        const derived = this.getScheduleDerivedData(
          script,
          scoreTiming.divisionsPerQuarter,
        );
        this.scheduleFromEntry(derived.firstEntryIndexByStep[resumeIndex]);
      }
    }

    getTransport().start();
    this.isPlaying = true;
    this.isPaused = false;
    useEngineStore.getState().actions.setPlaybackPaused(false);
  }

  async restart(): Promise<void> {
    const { script, scoreTiming, actions } = useEngineStore.getState();
    if (!script || !scoreTiming) {
      return;
    }

    this.cancelPendingStart();
    this.clearScheduledEvents();
    getTransport().stop();
    this.isPlaying = false;
    this.isPaused = true;
    this.hasFinishedPiece = false;

    this.applyTempoForDocumentOnset(0, scoreTiming);
    getTransport().ticks = 0;
    this.applyStepVisual(0, 0);
    this.audioEngine?.releaseAll();

    actions.setPlaybackActive(true);
    actions.setPlaybackFinished(false);
    actions.setPlaybackPaused(true);
  }

  stop(): void {
    this.cancelPendingStart();
    this.clearScheduledEvents();
    getTransport().stop();
    this.isPlaying = false;
    this.isPaused = false;
    this.hasFinishedPiece = false;
    this.cancelVisualStoreSyncFrame();
    this.pendingStepVisual = null;
    const { actions } = useEngineStore.getState();
    actions.setPlaybackActive(false);
    actions.setPlaybackFinished(false);
    actions.setPlaybackPaused(false);

    actions.setStepIndex(0);
    actions.setPlaybackOrderIndex(0);
    actions.setExpectedNotes([]);
    actions.setPlayingMidiNotes([]);
    actions.setPlayingPlaybackNotes([]);
    getTransport().ticks = 0;
    this.audioEngine?.releaseAll();
  }

  seekToStep(stepIndex: number): void {
    const { script, scoreTiming } = useEngineStore.getState();
    if (!script || !scoreTiming || stepIndex < 0 || stepIndex >= script.length) {
      return;
    }

    const derived = this.getScheduleDerivedData(
      script,
      scoreTiming.divisionsPerQuarter,
    );
    // A clicked document step maps to its FIRST pass on the unrolled timeline.
    this.seekToPlaybackOrderIndex(derived.firstEntryIndexByStep[stepIndex]);
  }

  /**
   * Seek to an exact PlaybackOrder entry (including second+ passes through a
   * repeated region). Used by play-mode sheet sync and E2E repeat-jump seeks.
   */
  seekToPlaybackOrderIndex(entryIndex: number): void {
    const { script, scoreTiming, actions } = useEngineStore.getState();
    if (!script || !scoreTiming) {
      return;
    }

    const derived = this.getScheduleDerivedData(
      script,
      scoreTiming.divisionsPerQuarter,
    );
    if (entryIndex < 0 || entryIndex >= derived.playbackOrder.length) {
      return;
    }

    const entry = derived.playbackOrder[entryIndex];
    const stepIndex = entry.stepIndex;
    const onsetQuarters = derived.entryAttackQuarters[entryIndex];
    const wasPlaying = this.isPlaying && !this.isPaused;

    this.clearScheduledEvents();
    this.audioEngine?.releaseAll();
    const transport = getTransport();
    if (wasPlaying) {
      transport.pause();
    }
    this.applyTempoForDocumentOnset(script[stepIndex].onset, scoreTiming);
    transport.ticks = Math.round(quartersToTicks(onsetQuarters, this.transportPpq()));
    this.hasFinishedPiece = false;
    this.seekTargetEntryIndex = entryIndex;
    // Seek must paint immediately; do not wait for a coalesced playback frame.
    this.applyStepVisual(stepIndex, entryIndex, { immediate: true });
    this.scheduleFromEntry(entryIndex);
    this.seekTargetEntryIndex = null;

    if (wasPlaying) {
      transport.start();
      this.isPlaying = true;
      this.isPaused = false;
      actions.setPlaybackPaused(false);
      return;
    }

    if (this.isPlaying) {
      // scheduleFromEntry already ran above for paused mid-piece seeks.
    }

    transport.pause();
    this.isPaused = true;
    actions.setPlaybackPaused(true);
  }

  setTempoFactor(factor: number): void {
    const { script, scoreTiming } = useEngineStore.getState();
    if (!scoreTiming) {
      return;
    }

    const transport = getTransport();
    const divisionsPerQuarter = scoreTiming.divisionsPerQuarter;
    const documentOnset =
      script && script.length > 0
        ? this.documentOnsetNearTransportQuarters(
            script,
            transport.ticks / this.transportPpq(),
            divisionsPerQuarter,
          )
        : 0;
    getTransport().bpm.value =
      tempoBpmAtOnset(scoreTiming.tempoMap, documentOnset, scoreTiming.tempoBpm) *
      factor;
  }

  /** Re-push active note highlights after layout changes (e.g. header toggle). */
  refreshPlayingVisuals(): void {
    if (!this.isPlaying || this.isPaused) {
      return;
    }

    this.syncPlayingNotes();
  }

  /**
   * Re-drive the rolling window after the transport clock may have stalled
   * (tab backgrounded, AudioContext suspended/resumed, long GC pause).
   *
   * The catch-up path inside extendScheduleWindow normally repairs a stall on
   * its own, but only if the window's extension trigger event survived. A
   * stall long enough to strand that trigger in the past leaves nothing to
   * ever call extendScheduleWindow again, so playback would stay silent
   * forever. This is the outside kick for that case.
   *
   * Safe to call at any time and as often as needed: entries are scheduled
   * from the monotonically advancing nextUnscheduledEntryIndex, so a spurious
   * call can only schedule the next window slightly early - it can never
   * re-schedule an entry that already fired, and never double-fires anything.
   */
  resyncAfterInterruption(): void {
    if (!this.isPlaying || this.isPaused) {
      return;
    }

    this.extendScheduleWindow();
  }

  dispose(): void {
    this.stop();
    this.audioEngine = null;
    this.storeSubscriptionInitialized = false;
    this.scheduleDerivedData = null;
  }

  private syncAfterPlayModeChange(playMode: boolean): void {
    this.clearScheduledEvents();
    getTransport().stop();
    this.isPlaying = false;
    this.isPaused = false;
    this.hasFinishedPiece = false;
    this.clearPlayingNotes();
    getTransport().ticks = 0;
    this.audioEngine?.releaseAll();

    if (!playMode) {
      const { actions } = useEngineStore.getState();
      actions.setPlaybackActive(false);
      actions.setPlaybackFinished(false);
      actions.setPlaybackPaused(false);
    }
  }

  private transportPpq(): number {
    return getTransport().PPQ;
  }

  private applyTempoForDocumentOnset(
    documentOnset: number,
    scoreTiming: {
      tempoBpm: number;
      tempoMap: { onset: number; bpm: number }[];
    },
  ): void {
    const { tempoFactor } = useEngineStore.getState();
    getTransport().bpm.value =
      tempoBpmAtOnset(scoreTiming.tempoMap, documentOnset, scoreTiming.tempoBpm) *
      tempoFactor;
  }

  /**
   * Best-effort document onset for the current transport position when only
   * tick time is known (tempo-factor slider mid-playback). Prefers the latest
   * step whose musical onset is at or before the transport quarter position.
   */
  private documentOnsetNearTransportQuarters(
    script: PlaybackScript,
    transportQuarters: number,
    divisionsPerQuarter: number,
  ): number {
    const targetDivisions = transportQuarters * divisionsPerQuarter;
    let best = script[0]?.onset ?? 0;
    for (const step of script) {
      if (step.onset > targetDivisions) {
        break;
      }
      best = step.onset;
    }
    return best;
  }

  /** Compute (or reuse) whole-script timing data; see ScheduleDerivedData for why this is cached. */
  private getScheduleDerivedData(
    script: PlaybackScript,
    divisionsPerQuarter: number,
  ): ScheduleDerivedData {
    const pedalSpans = useEngineStore.getState().scoreTiming?.pedalSpans ?? [];
    const cached = this.scheduleDerivedData;
    if (
      cached &&
      cached.script === script &&
      cached.divisionsPerQuarter === divisionsPerQuarter &&
      cached.pedalSpans === pedalSpans
    ) {
      return cached;
    }

    // Resolve the R1 playback order (identity when absent). A stale or
    // corrupt order must never crash scheduling, so fall back to identity.
    const storeOrder = useEngineStore.getState().playbackOrder;
    let playbackOrder: PlaybackOrder;
    if (
      storeOrder &&
      storeOrder.length > 0 &&
      storeOrder.every((entry) => entry.stepIndex >= 0 && entry.stepIndex < script.length)
    ) {
      playbackOrder = storeOrder;
    } else {
      if (storeOrder) {
        console.error(
          '[DIAG:playback-order] store playbackOrder is inconsistent with the script - falling back to document order',
          { orderLength: storeOrder.length, scriptLength: script.length },
        );
      }
      playbackOrder = script.map((step, stepIndex) => ({
        stepIndex,
        playbackOnset: step.onset,
        passIndex: 0,
      }));
    }

    const isIdentityOrder =
      playbackOrder.length === script.length &&
      playbackOrder.every(
        (entry, entryIndex) =>
          entry.stepIndex === entryIndex &&
          entry.passIndex === 0 &&
          entry.playbackOnset === script[entryIndex].onset,
      );

    const finalNoteKeys = buildFinalNoteKeySet(script, divisionsPerQuarter);
    const fermataContext = buildFermataPlaybackContext(script, divisionsPerQuarter);
    const fermataOffsets = buildPlaybackFermataOffsetsByStep(
      script,
      divisionsPerQuarter,
      finalNoteKeys,
      fermataContext,
    );
    const consecutiveSameNoteKeys = buildConsecutiveSameNoteKeySet(script);
    const stepDurations = buildStepPlaybackDurationQuarterNotesByStep(
      script,
      divisionsPerQuarter,
      finalNoteKeys,
      consecutiveSameNoteKeys,
      fermataContext,
    );

    // Pass-dependent tables over ENTRY adjacency. For identity orders these
    // alias the document tables outright (equal by construction), so
    // non-repeat scores compute and schedule exactly as before R1.
    let entryScript: PlaybackScript;
    let entryFinalNoteKeys: Set<string>;
    let entryFermataOffsets: number[];
    if (isIdentityOrder) {
      entryScript = script;
      entryFinalNoteKeys = finalNoteKeys;
      entryFermataOffsets = fermataOffsets;
    } else {
      entryScript = playbackOrder.map((entry, entryIndex) => ({
        ...script[entry.stepIndex],
        order: entryIndex,
        onset: entry.playbackOnset,
      }));
      entryFinalNoteKeys = buildFinalNoteKeySet(entryScript, divisionsPerQuarter);
      const entryFermataContext = buildFermataPlaybackContext(
        entryScript,
        divisionsPerQuarter,
      );
      // Sounded durations stay pass-invariant, so reuse the per-step values.
      const entryDurations = playbackOrder.map(
        (entry) => stepDurations[entry.stepIndex],
      );
      entryFermataOffsets = buildPlaybackFermataOffsetsByStep(
        entryScript,
        divisionsPerQuarter,
        entryFinalNoteKeys,
        entryFermataContext,
        entryDurations,
      );
    }

    const entryAttackQuarters = entryScript.map((entryStep, entryIndex) =>
      scheduledPlaybackAttackQuarterNotes(
        entryStep.onset,
        divisionsPerQuarter,
        entryFermataOffsets[entryIndex],
      ),
    );

    // A discontinuity between entry k and k+1 (backward jump or volta skip)
    // is any break in document-step contiguity.
    const jumpBoundaryAfterEntry = playbackOrder.map((entry, entryIndex) => {
      const next = playbackOrder[entryIndex + 1];
      return next !== undefined && next.stepIndex !== entry.stepIndex + 1;
    });

    const nextJumpBoundaryQuarters = new Array<number>(playbackOrder.length).fill(
      Infinity,
    );
    let upcomingBoundary = Infinity;
    for (let entryIndex = playbackOrder.length - 1; entryIndex >= 0; entryIndex -= 1) {
      if (jumpBoundaryAfterEntry[entryIndex]) {
        upcomingBoundary = entryAttackQuarters[entryIndex + 1];
      }
      nextJumpBoundaryQuarters[entryIndex] = upcomingBoundary;
    }

    const firstEntryIndexByStep = new Array<number>(script.length).fill(-1);
    playbackOrder.forEach((entry, entryIndex) => {
      if (firstEntryIndexByStep[entry.stepIndex] === -1) {
        firstEntryIndexByStep[entry.stepIndex] = entryIndex;
      }
    });
    for (let stepIndex = 0; stepIndex < firstEntryIndexByStep.length; stepIndex += 1) {
      if (firstEntryIndexByStep[stepIndex] === -1) {
        console.error(
          '[DIAG:playback-order] document step is never visited by playbackOrder - seeking maps it to a clamped entry',
          { stepIndex },
        );
        firstEntryIndexByStep[stepIndex] = Math.min(
          stepIndex,
          playbackOrder.length - 1,
        );
      }
    }

    const { entryNoteLengths, pieceEndQuarters } = this.buildEntryNoteLengths({
      script,
      divisionsPerQuarter,
      playbackOrder,
      entryScript,
      entryAttackQuarters,
      jumpBoundaryAfterEntry,
      nextJumpBoundaryQuarters,
      stepDurations,
      finalNoteKeys,
      consecutiveSameNoteKeys,
      fermataContext,
      pedalSpans,
    });

    const data: ScheduleDerivedData = {
      script,
      divisionsPerQuarter,
      playbackOrder,
      isIdentityOrder,
      entryScript,
      finalNoteKeys,
      fermataContext,
      consecutiveSameNoteKeys,
      stepDurations,
      entryFinalNoteKeys,
      entryFermataOffsets,
      entryAttackQuarters,
      jumpBoundaryAfterEntry,
      nextJumpBoundaryQuarters,
      firstEntryIndexByStep,
      pieceEndQuarters,
      pedalSpans,
      entryNoteLengths,
    };
    this.scheduleDerivedData = data;
    return data;
  }

  /**
   * Played length of every attacked note on the unrolled timeline, and the
   * latest release. Key lengths take every per-note duration effect, then the
   * grace-window trim and the jump-boundary clamp. The pedal is planned on top
   * for the whole piece at once, since the voice budget is about overlap.
   */
  private buildEntryNoteLengths(
    data: Pick<
      ScheduleDerivedData,
      | 'script'
      | 'divisionsPerQuarter'
      | 'playbackOrder'
      | 'entryScript'
      | 'entryAttackQuarters'
      | 'jumpBoundaryAfterEntry'
      | 'nextJumpBoundaryQuarters'
      | 'stepDurations'
      | 'finalNoteKeys'
      | 'consecutiveSameNoteKeys'
      | 'fermataContext'
      | 'pedalSpans'
    >,
  ): Pick<ScheduleDerivedData, 'entryNoteLengths' | 'pieceEndQuarters'> {
    const {
      script,
      divisionsPerQuarter,
      playbackOrder,
      entryScript,
      entryAttackQuarters,
      jumpBoundaryAfterEntry,
      nextJumpBoundaryQuarters,
      fermataContext,
      pedalSpans,
    } = data;
    const hasPedal = pedalSpans.length > 0;
    const nextSameMidiAttackOnsets = hasPedal
      ? buildNextSameMidiAttackOnsets(script, divisionsPerQuarter, GRACE_NOTE_DURATION_QUARTERS)
      : new Map<string, number>();

    /**
     * Playback quarters of a document onset at or after an entry's own, along
     * the contiguous run that entry sits in. Fermata holds in between push it back.
     */
    const playbackQuartersOf = (entryIndex: number, documentOnset: number): number => {
      let at = entryIndex;
      while (
        !jumpBoundaryAfterEntry[at] &&
        at + 1 < playbackOrder.length &&
        script[playbackOrder[at + 1].stepIndex].onset <= documentOnset
      ) {
        at += 1;
      }
      return (
        entryAttackQuarters[at] +
        (documentOnset - script[playbackOrder[at].stepIndex].onset) / divisionsPerQuarter
      );
    };

    const voices: PedalVoice[] = [];
    /** Parallel to `voices`; null for grace notes, which only occupy the budget. */
    const voiceKeys: Array<string | null> = [];
    let pieceEndQuarters = 0;

    playbackOrder.forEach(({ stepIndex }, entryIndex) => {
      const step = script[stepIndex];
      const attackQuarters = entryAttackQuarters[entryIndex];
      const boundaryQuarters = nextJumpBoundaryQuarters[entryIndex];

      const graceCount = step.graceBefore?.length ?? 0;
      const graceWindowStart = Math.max(
        0,
        attackQuarters - graceCount * GRACE_NOTE_DURATION_QUARTERS,
      );
      const graceQuarters = (attackQuarters - graceWindowStart) / Math.max(1, graceCount);
      for (let grace = 0; graceQuarters > 0 && grace < graceCount; grace += 1) {
        const graceAttack = graceWindowStart + grace * graceQuarters;
        voices.push({
          attackQuarters: graceAttack,
          keyReleaseQuarters: graceAttack + graceQuarters,
          ringEndQuarters: graceAttack + graceQuarters,
        });
        voiceKeys.push(null);
      }

      // Acciaccatura time is borrowed from the preceding note's tail, so when
      // the NEXT entry opens with graces, any of this entry's releases that
      // would land inside that grace window release early to make room.
      // Notes intentionally sustaining past the next attack (other voices,
      // long holds) are left alone. Adjacency is by entry, so after a backward
      // jump the "next" step is the repeat target, not the document successor.
      const nextAttackQuarters = entryAttackQuarters[entryIndex + 1] ?? Infinity;
      const nextGraceWindowStart =
        nextAttackQuarters -
        (entryScript[entryIndex + 1]?.graceBefore?.length ?? 0) * GRACE_NOTE_DURATION_QUARTERS;

      for (const note of step.notes) {
        const baseQuarters = resolveNotePlaybackDurationQuarterNotes(
          stepIndex,
          note,
          script,
          data.stepDurations,
          divisionsPerQuarter,
          data.finalNoteKeys,
          data.consecutiveSameNoteKeys,
          fermataContext,
        );
        let keyQuarters = baseQuarters;
        if (
          nextGraceWindowStart > attackQuarters &&
          attackQuarters + keyQuarters > nextGraceWindowStart &&
          attackQuarters + keyQuarters <= nextAttackQuarters
        ) {
          keyQuarters = nextGraceWindowStart - attackQuarters;
        }
        keyQuarters = clampPlayedQuartersToJumpBoundary(
          keyQuarters,
          attackQuarters,
          boundaryQuarters,
        );

        const documentRingEnd =
          hasPedal && noteTakesPedalSustain(stepIndex, note, step, fermataContext)
            ? pedalRingEndOnset(
                baseQuarters,
                step.onset,
                divisionsPerQuarter,
                pedalSpans,
                nextSameMidiAttackOnsets.get(playbackNoteKey(stepIndex, note.hand, note.midi)),
              )
            : null;
        const ringQuarters =
          documentRingEnd === null
            ? keyQuarters
            : clampPlayedQuartersToJumpBoundary(
                playbackQuartersOf(entryIndex, documentRingEnd) - attackQuarters,
                attackQuarters,
                boundaryQuarters,
              );

        // A tie continuation sounds within the note it continues: no new voice.
        if (isPlaybackTieContinuation(entryScript, entryIndex, note)) {
          pieceEndQuarters = Math.max(pieceEndQuarters, attackQuarters + keyQuarters);
          continue;
        }
        voices.push({
          attackQuarters,
          keyReleaseQuarters: attackQuarters + keyQuarters,
          ringEndQuarters: attackQuarters + Math.max(keyQuarters, ringQuarters),
        });
        voiceKeys.push(playbackNoteKey(entryIndex, note.hand, note.midi));
      }
    });

    const timing = useEngineStore.getState().scoreTiming;
    const clock = new TempoClock(
      playbackOrder.map(({ stepIndex }, entryIndex) => ({
        quarters: entryAttackQuarters[entryIndex],
        bpm: timing
          ? tempoBpmAtOnset(timing.tempoMap, script[stepIndex].onset, timing.tempoBpm)
          : 120,
      })),
    );
    const ends = hasPedal
      ? planPedalVoiceEnds(
          voices,
          clock,
          PLAYBACK_VOICE_BUDGET,
          // The clock runs at the notated tempo, but the tail lasts as long at
          // any speed, so it overlaps more music the faster the piece is played.
          // Planning for the fastest speed keeps the budget at every slider setting.
          PLAYBACK_RELEASE_TAIL_SECONDS * TEMPO_FACTOR_MAX,
        )
      : voices.map((voice) => voice.ringEndQuarters);

    const entryNoteLengths = new Map<string, EntryNoteLength>();
    voices.forEach((voice, index) => {
      pieceEndQuarters = Math.max(pieceEndQuarters, ends[index]);
      const key = voiceKeys[index];
      if (key === null) {
        return;
      }
      const keyQuarters = voice.keyReleaseQuarters - voice.attackQuarters;
      let soundQuarters = ends[index] - voice.attackQuarters;
      if (ends[index] > voice.keyReleaseQuarters) {
        const seconds = clock.toSeconds(ends[index]) - clock.toSeconds(voice.attackQuarters);
        soundQuarters = Math.max(keyQuarters, (seconds * clock.bpmAt(voice.attackQuarters)) / 60);
      }
      entryNoteLengths.set(key, { keyQuarters, soundQuarters });
    });

    return { entryNoteLengths, pieceEndQuarters };
  }

  /**
   * True while Tone is advancing and visual store writes should ride the next
   * animation frame instead of committing synchronously inside transport work.
   */
  private shouldCoalesceVisualStoreSync(): boolean {
    return (
      this.isPlaying &&
      !this.isPaused &&
      typeof requestAnimationFrame === 'function'
    );
  }

  private scheduleVisualStoreSync(): void {
    if (this.visualStoreSyncFrame !== null) {
      return;
    }

    this.visualStoreSyncFrame = requestAnimationFrame(() => {
      this.visualStoreSyncFrame = null;
      this.flushVisualStoreSync();
    });
  }

  private cancelVisualStoreSyncFrame(): void {
    if (this.visualStoreSyncFrame === null) {
      return;
    }

    cancelAnimationFrame(this.visualStoreSyncFrame);
    this.visualStoreSyncFrame = null;
  }

  /** Apply any pending step visual + current press-tracker highlights to the store. */
  private flushVisualStoreSync(): void {
    if (this.pendingStepVisual) {
      const { stepIndex, entryIndex } = this.pendingStepVisual;
      this.pendingStepVisual = null;
      this.writeStepVisual(stepIndex, entryIndex);
    }

    const activeNotes = this.playingPressTracker.activeNotes();
    const { actions } = useEngineStore.getState();
    actions.setPlayingMidiNotes(this.playingPressTracker.activeMidis());
    actions.setPlayingPlaybackNotes(activeNotes);
  }

  /**
   * Cancel a pending coalesced frame and flush now so pause/stop/seek never
   * leave the keyboard or step cursor a frame behind (or overwrite empties).
   */
  private flushVisualStoreSyncImmediate(): void {
    this.cancelVisualStoreSyncFrame();
    this.flushVisualStoreSync();
  }

  private syncPlayingNotes(): void {
    if (this.shouldCoalesceVisualStoreSync()) {
      this.scheduleVisualStoreSync();
      return;
    }

    this.flushVisualStoreSyncImmediate();
  }

  private pressPlayingNote(
    stepIndex: number,
    midi: number,
    hand: Hand,
    pressId: number,
  ): void {
    this.playingPressTracker.press({ pressId, stepIndex, midi, hand });
    this.syncPlayingNotes();
  }

  private releasePlayingNote(pressId: number): void {
    this.scheduledReleaseTickByPressId.delete(pressId);
    this.playingPressTracker.release(pressId);
    // Releases must paint before a deferred same-pitch re-press. rAF coalescing
    // can merge release+press into one frame and erase the key-up that is the
    // re-press indication (regression from play-mode visual coalesce).
    this.flushVisualStoreSyncImmediate();
  }

  /**
   * Defer a same-pitch re-strike's highlight press so the prior note's release
   * paints first. Audio fires at the written attack time. Only the visual press
   * is delayed slightly so the key visibly lifts between strikes.
   */
  private deferRepeatedPress(
    stepIndex: number,
    midi: number,
    hand: Hand,
    pressId: number,
  ): void {
    // Commit any pending release (same transport tick) before the delay so the
    // lift cannot be overwritten by a coalesced re-press flush.
    this.flushVisualStoreSyncImmediate();
    // Open the release-tombstone window before anything can release this id.
    this.playingPressTracker.beginDeferredPress(pressId);
    const timeoutId = setTimeout(() => {
      this.pendingPressTimeouts.delete(timeoutId);
      // The note's release can beat this deferred press (fast re-strike under
      // jank, or a short played duration). Pressing after release would light
      // a highlight with no release event left to ever turn it back off.
      const wasReleased = this.playingPressTracker.wasReleased(pressId);
      this.playingPressTracker.endDeferredPress(pressId);
      if (!this.isPlaying || this.isPaused || wasReleased) {
        return;
      }
      this.pressPlayingNote(stepIndex, midi, hand, pressId);
    }, PLAYBACK_CONSECUTIVE_VISUAL_PRESS_DELAY_MS);
    this.pendingPressTimeouts.add(timeoutId);
  }

  private cancelPendingPressTimeouts(): void {
    for (const timeoutId of this.pendingPressTimeouts) {
      clearTimeout(timeoutId);
    }
    this.pendingPressTimeouts.clear();
  }

  /** Fallback when an absolute release event was skipped during transport catch-up. */
  private releaseOverduePresses(transportTick: number): void {
    let changed = false;

    for (const [pressId, releaseTick] of this.scheduledReleaseTickByPressId) {
      if (releaseTick <= transportTick) {
        this.scheduledReleaseTickByPressId.delete(pressId);
        this.playingPressTracker.release(pressId);
        changed = true;
      }
    }

    if (changed) {
      this.syncPlayingNotes();
    }
  }

  private scheduleTieEndRelease(
    entryIndex: number,
    stepIndex: number,
    note: ScriptNote,
    attackOnsetQuarters: number,
    attackTick: number,
    divisionsPerQuarter: number,
    ppq: number,
    entryFinalNoteKeys: Set<string>,
    windowLagTicks: number,
    jumpBoundaryQuarters: number,
  ): void {
    const durationDivisions = note.durationDivisions ?? divisionsPerQuarter;
    const writtenQuarters = noteDurationQuarterNotes(
      durationDivisions,
      divisionsPerQuarter,
    );
    // Final-note detection is pass-dependent (entry adjacency), since a step
    // that ends the document can still be mid-piece on an earlier repeat pass.
    const isFinalNote = entryFinalNoteKeys.has(
      `${entryIndex}:${note.hand}:${note.midi}`,
    );
    const durationOptions = {
      isFinalNote,
      hasFermata: note.hasFermata ?? false,
    };
    const releaseOnset = Math.min(
      playbackReleaseOnsetQuarterNotes(
        attackOnsetQuarters,
        writtenQuarters,
        false,
        durationOptions,
      ),
      // Never let a tie release outlive the next backward-jump boundary.
      jumpBoundaryQuarters,
    );
    const { text: releaseTime } = safeTickTime(
      quartersToTicks(releaseOnset, ppq) + windowLagTicks,
      attackTick,
      'tie-end release',
      { entryIndex, stepIndex, midi: note.midi, hand: note.hand },
    );
    const releaseEventId = getTransport().scheduleOnce(() => {
      try {
        this.playingPressTracker.releaseMatching(
          (active) =>
            active.midi === note.midi &&
            active.hand === note.hand &&
            active.stepIndex < stepIndex,
        );
        this.syncPlayingNotes();
      } catch (err) {
        console.error('[PlaybackEngine] tie-end release callback failed (skipped):', err);
      }
    }, releaseTime);
    this.scheduledEventIds.push(releaseEventId);
  }

  private clearPlayingNotes(): void {
    this.cancelPendingPressTimeouts();
    this.scheduledReleaseTickByPressId.clear();
    this.playingPressTracker.clear();
    // Drop a pending coalesced flush so it cannot re-light keys after clear.
    this.cancelVisualStoreSyncFrame();
    this.pendingStepVisual = null;
    const { actions } = useEngineStore.getState();
    actions.setPlayingMidiNotes([]);
    actions.setPlayingPlaybackNotes([]);
  }

  /**
   * Since R2, every visual step update also records its PlaybackOrder position so
   * the sheet cursor can be keyed per-pass (a repeated step's second pass maps
   * to different cursor-walk offsets than its first). Every caller knows the
   * entry index natively (play/seek/replay resolve it, the attack callback
   * closes over it), so no reverse lookup is ever needed.
   *
   * During live playback, store writes are coalesced onto the next animation
   * frame (with press highlights) so dense bars do not sync-commit React on
   * every Tone callback. Seek/restart/play-start pass `{ immediate: true }`.
   */
  private applyStepVisual(
    stepIndex: number,
    entryIndex: number,
    options?: { immediate?: boolean },
  ): void {
    const { script } = useEngineStore.getState();
    if (!script || stepIndex < 0 || stepIndex >= script.length) {
      return;
    }

    if (!options?.immediate && this.shouldCoalesceVisualStoreSync()) {
      this.pendingStepVisual = { stepIndex, entryIndex };
      this.scheduleVisualStoreSync();
      return;
    }

    this.cancelVisualStoreSyncFrame();
    this.pendingStepVisual = null;
    this.writeStepVisual(stepIndex, entryIndex);
  }

  private writeStepVisual(stepIndex: number, entryIndex: number): void {
    const { script, engineMode, activeHand, playMode, actions } =
      useEngineStore.getState();
    if (!script || stepIndex < 0 || stepIndex >= script.length) {
      return;
    }

    const displayNotes = getDisplayNotesForStep(
      script[stepIndex],
      playMode,
      engineMode,
      activeHand,
    );

    actions.setStepIndex(stepIndex);
    actions.setPlaybackOrderIndex(entryIndex);
    actions.setExpectedNotes(displayNotes.map((note) => note.midi));
  }

  /**
   * Schedule a step's graceBefore notes back-to-back so the last grace ends
   * exactly at the main attack. The main note's own attack time and duration
   * are never moved. When the main attack sits too close to the timeline
   * start for the full window, the graces compress into whatever room exists
   * (and are skipped entirely at onset 0, where there is none).
   */
  private scheduleGraceNotes(
    stepIndex: number,
    graceNotes: GraceNoteInfo[],
    mainAttackQuarters: number,
    minTick: number,
    ppq: number,
    engine: AudioEngine,
    windowLagTicks: number,
  ): void {
    const transport = getTransport();
    const windowStartQuarters = Math.max(
      0,
      mainAttackQuarters - graceNotes.length * GRACE_NOTE_DURATION_QUARTERS,
    );
    const perGraceQuarters =
      (mainAttackQuarters - windowStartQuarters) / graceNotes.length;
    if (perGraceQuarters <= 0) {
      return;
    }

    const graceDuration = quarterNotesToTickDuration(perGraceQuarters, ppq);
    let previousGraceTick = minTick;

    graceNotes.forEach((grace, graceIndex) => {
      const graceAttackQuarters = windowStartQuarters + graceIndex * perGraceQuarters;
      const { text: graceAttackTime, tick: graceAttackTick } = safeTickTime(
        quartersToTicks(graceAttackQuarters, ppq) + windowLagTicks,
        previousGraceTick,
        'grace attack',
        { stepIndex, graceIndex, midi: grace.midi },
      );
      previousGraceTick = graceAttackTick;

      const pressId = this.playingPressTracker.allocatePressId();
      const attackEventId = transport.scheduleOnce((time) => {
        try {
          if (!this.isStalledAttack(time)) {
            engine.scheduleAttackRelease(grace.midi, graceDuration, time);
          }
          this.pressPlayingNote(stepIndex, grace.midi, grace.hand, pressId);
        } catch (err) {
          console.error('[PlaybackEngine] grace attack callback failed (skipped):', err);
        }
      }, graceAttackTime);
      this.scheduledEventIds.push(attackEventId);

      const { text: graceReleaseTime, tick: graceReleaseTick } = safeTickTime(
        quartersToTicks(graceAttackQuarters + perGraceQuarters, ppq) + windowLagTicks,
        graceAttackTick,
        'grace release',
        { stepIndex, graceIndex, midi: grace.midi },
      );
      this.scheduledReleaseTickByPressId.set(pressId, graceReleaseTick);
      const releaseEventId = transport.scheduleOnce(() => {
        try {
          this.releasePlayingNote(pressId);
        } catch (err) {
          console.error('[PlaybackEngine] grace release callback failed (skipped):', err);
        }
      }, graceReleaseTime);
      this.scheduledEventIds.push(releaseEventId);
    });
  }

  private scheduleFromEntry(fromEntryIndex: number): void {
    this.nextUnscheduledEntryIndex = fromEntryIndex;
    this.lastScheduledAttackTick = -1;
    this.extendScheduleWindow();
    // Prime a second window while transport is still at the seek/start point.
    // The first mid-piece extension then isn't the first heavy schedule burst,
    // and early-lead extensions keep ~1.5 windows buffered thereafter.
    const derived = this.scheduleDerivedData;
    if (
      derived &&
      this.nextUnscheduledEntryIndex > fromEntryIndex &&
      this.nextUnscheduledEntryIndex < derived.playbackOrder.length
    ) {
      this.extendScheduleWindow();
    }
  }

  /**
   * Explicit release-all at a repeat jump boundary. Any pending note-off or
   * tie-release from before the jump must fire or be cleared here, never
   * orphaned across the jump. Scheduled while processing the pre-jump entry,
   * so at an equal tick it dispatches BEFORE the post-jump attack (Tone fires
   * equal-tick events in insertion order) and cannot cut the incoming notes.
   */
  private scheduleJumpBoundaryRelease(
    entryIndex: number,
    boundaryQuarters: number,
    minTick: number,
    ppq: number,
    windowLagTicks: number,
  ): void {
    const { text: boundaryTime, tick: boundaryTick } = safeTickTime(
      quartersToTicks(boundaryQuarters, ppq) + windowLagTicks,
      minTick,
      'jump-boundary release',
      { entryIndex, boundaryQuarters },
    );
    const eventId = getTransport().scheduleOnce(() => {
      try {
        console.debug(
          '[DIAG:jump-boundary] repeat jump boundary reached - releasing all pre-jump notes',
          { entryIndex, boundaryTick },
        );
        // Sweep releases whose events were skipped during transport catch-up,
        // then force-release anything still held from before the jump (e.g. a
        // dangling tie start with no release event of its own).
        this.releaseOverduePresses(Math.round(getTransport().ticks));
        const changed = this.playingPressTracker.releaseMatching(() => true);
        if (changed) {
          this.syncPlayingNotes();
        }
        // This is an audio safety net. Sounded durations are already clamped
        // to end before the boundary, so this only catches voices that slipped
        // through. Post-jump attacks at this same tick fire after this
        // callback and are unaffected.
        this.audioEngine?.releaseAll();
      } catch (err) {
        console.error(
          '[DIAG:jump-boundary] release-all callback failed (skipped):',
          err,
        );
      }
    }, boundaryTime);
    this.scheduledEventIds.push(eventId);
  }

  /** Schedule the next window of PlaybackOrder entries so the Tone timeline stays bounded. */
  private extendScheduleWindow(): void {
    const { script, scoreTiming } = useEngineStore.getState();
    const engine = this.audioEngine;
    if (!script || !scoreTiming || !engine) {
      return;
    }

    const transport = getTransport();
    const { divisionsPerQuarter } = scoreTiming;
    const ppq = this.transportPpq();
    // Snapshot transport.ticks BEFORE any script-derived recomputation below.
    // These structures are pure functions of (script, divisionsPerQuarter)
    // and get cached by getScheduleDerivedData, but even a cache miss must
    // not delay this read, because reading ticks after doing that work would
    // make the windowLagTicks lag detector further down partly measure this
    // callback's own computation time instead of genuine external jank,
    // baking a phantom seam into every window boundary.
    const transportTicksAtEntry = transport.ticks;
    const derived = this.getScheduleDerivedData(script, divisionsPerQuarter);
    const {
      playbackOrder,
      entryScript,
      entryFinalNoteKeys,
      entryAttackQuarters,
      jumpBoundaryAfterEntry,
      nextJumpBoundaryQuarters,
      entryNoteLengths,
      pieceEndQuarters,
    } = derived;

    const totalEntries = playbackOrder.length;
    if (this.nextUnscheduledEntryIndex >= totalEntries) {
      return;
    }

    const transportNow = Math.round(transportTicksAtEntry);
    const maxWindowLagTicks = Math.round(
      quartersToTicks(PLAYBACK_MAX_WINDOW_LAG_QUARTERS, ppq),
    );

    // Resynchronize when the transport clock has jumped past this window's
    // anchor by more than the lag shift can absorb.
    //
    // Tone drives Transport from a setTimeout chain inside a Web Worker, and
    // its Clock._loop processes the whole ELAPSED REAL-TIME range on each
    // wake-up. A backgrounded tab (browsers clamp background timers to ~1s,
    // and to ~1/min after a few minutes hidden), a suspended/resumed
    // AudioContext, or a long GC pause on slow hardware therefore does not
    // drop ticks - it delivers them in one late batch, and every callback in
    // that batch reads transport.ticks as the END of the range. The rolling
    // window's extension callback then computes a window whose events all sit
    // BEHIND the transport. Tone's Timeline dispatches on exact tick equality
    // (Timeline.forEachAtTime), so past-tick events are never dispatched:
    // they are silently stranded forever. That is the "audio cuts out and
    // later cuts back in" symptom - and when the window's own extension
    // trigger is stranded too, the rolling window stops advancing entirely
    // and playback goes permanently silent.
    //
    // windowLagTicks deliberately cannot rescue this: it is capped at
    // PLAYBACK_MAX_WINDOW_LAG_QUARTERS to stop small recurring lag from
    // compounding into wall-clock tempo crawl. A stall this large is a
    // different event - the music has genuinely lost that time, so replaying
    // it as a burst would be wrong. The transport position is the truth, so
    // skip to the entry the clock has actually reached and resume there.
    let fromEntryIndex = this.nextUnscheduledEntryIndex;
    if (this.lastScheduledAttackTick >= 0 && fromEntryIndex > 0) {
      const pendingAnchorTick = Math.round(
        quartersToTicks(entryAttackQuarters[fromEntryIndex], ppq),
      );
      if (transportNow > pendingAnchorTick + maxWindowLagTicks) {
        const resumeTick =
          transportNow +
          Math.round(quartersToTicks(PLAYBACK_CATCHUP_RESYNC_LEAD_QUARTERS, ppq));
        let resyncEntryIndex = fromEntryIndex;
        while (
          resyncEntryIndex < totalEntries &&
          Math.round(quartersToTicks(entryAttackQuarters[resyncEntryIndex], ppq)) <=
            resumeTick
        ) {
          resyncEntryIndex += 1;
        }

        console.warn(
          '[PlaybackEngine] transport clock stalled past the schedule window - resynchronizing',
          {
            transportNow,
            pendingAnchorTick,
            skippedEntries: resyncEntryIndex - fromEntryIndex,
            resyncEntryIndex,
            totalEntries,
          },
        );

        // Nothing from before the stall may keep sounding across the resync.
        this.clearPlayingNotes();
        this.audioEngine?.releaseAll();

        if (resyncEntryIndex >= totalEntries) {
          // The clock ran past the end of the piece while stalled.
          this.nextUnscheduledEntryIndex = totalEntries;
          this.completePlayback();
          return;
        }

        fromEntryIndex = resyncEntryIndex;
        this.nextUnscheduledEntryIndex = resyncEntryIndex;
        // Rebase the monotonic floor onto the transport (as a seek does), so
        // the shift below computes zero lag and safeTickTime's floor becomes
        // transportNow - 1 rather than a stranded past attack.
        this.lastScheduledAttackTick = -1;
      }
    }

    const currentQuarters = transportTicksAtEntry / ppq;
    const anchorQuarters =
      fromEntryIndex > 0 ? entryAttackQuarters[fromEntryIndex] : currentQuarters;
    const windowEndQuarters = anchorQuarters + PLAYBACK_SCHEDULE_AHEAD_QUARTERS;

    const anchorTick = Math.round(quartersToTicks(anchorQuarters, ppq));
    // When a rolling-window extension fires slightly late, shift this window's
    // events forward together so inter-attack gaps stay at score tempo instead
    // of past-due attacks firing in a burst (audible speed-up/slow-down wobble).
    // Cap the shift so sustained main-thread load cannot compound into a
    // permanently slower wall-clock tempo across many windows.
    const rawWindowLagTicks =
      this.lastScheduledAttackTick < 0
        ? 0
        : Math.max(0, transportNow - anchorTick);
    const windowLagTicks = Math.min(rawWindowLagTicks, maxWindowLagTicks);
    const laggedTicksFromQuarters = (quarterNotes: number): number =>
      quartersToTicks(quarterNotes, ppq) + windowLagTicks;

    let lastScheduledEntry = fromEntryIndex;
    // Monotonic floor comes from the last scheduled *musical* attack. Only fall
    // back to transport.ticks when seeking mid-piece (lastScheduledAttackTick
    // reset to -1). Blending transport into every rolling-window extension
    // caused clamps when the clock ran slightly ahead of the next chunk's
    // anchor (extension fires at musical time, but transport.ticks can be a
    // few ticks ahead under load, seen at tetoris step 639 et al.).
    let lastSafeAttackTick = this.lastScheduledAttackTick;
    if (lastSafeAttackTick < 0) {
      lastSafeAttackTick = Math.max(-1, transportNow - 1);
    }

    for (let entryIndex = fromEntryIndex; entryIndex < totalEntries; entryIndex += 1) {
      const stepIndex = playbackOrder[entryIndex].stepIndex;
      try {
        const step = script[stepIndex];
        const attackOnsetQuarters = entryAttackQuarters[entryIndex];

        if (entryIndex > fromEntryIndex && attackOnsetQuarters > windowEndQuarters) {
          break;
        }

        const { text: attackTime, tick: attackTickRaw } = safeTickTime(
          laggedTicksFromQuarters(attackOnsetQuarters),
          lastSafeAttackTick,
          'step attack',
          {
            entryIndex,
            stepIndex,
            passIndex: playbackOrder[entryIndex].passIndex,
            attackOnsetQuarters,
          },
        );
        let attackTick = attackTickRaw;
        let attackTimeText = attackTime;
        // After a backward (or any) sheet seek the transport is parked exactly on
        // the target attack tick, and Tone's timeline often will not dispatch an
        // event scheduled at the current tick, so bump the seek entry one tick
        // forward so the jump is audible and visuals stay in sync.
        if (entryIndex === this.seekTargetEntryIndex) {
          if (attackTick <= transportNow) {
            attackTick = transportNow + 1;
            attackTimeText = `${attackTick}i`;
          }
        }

        // Mid-score tempo map handling. When this entry's document-onset BPM
        // differs from the previous entry's, retarget Transport.bpm at the attack
        // tick so subsequent tick-to-wall-clock conversion follows the new marking.
        // tempoFactor is read inside the callback so the settings slider stays live.
        if (entryIndex > 0) {
          const entryBpm = tempoBpmAtOnset(
            scoreTiming.tempoMap,
            step.onset,
            scoreTiming.tempoBpm,
          );
          const previousBpm = tempoBpmAtOnset(
            scoreTiming.tempoMap,
            script[playbackOrder[entryIndex - 1].stepIndex].onset,
            scoreTiming.tempoBpm,
          );
          if (entryBpm !== previousBpm) {
            const tempoEventId = transport.scheduleOnce(() => {
              try {
                const { tempoFactor } = useEngineStore.getState();
                transport.bpm.value = entryBpm * tempoFactor;
              } catch (err) {
                console.error('[PlaybackEngine] tempo-map callback failed (skipped):', err);
              }
            }, attackTimeText);
            this.scheduledEventIds.push(tempoEventId);
          }
        }

        // Graces are scheduled before this step's attack/release events so
        // that, at the shared main-attack tick, the last grace's release
        // fires ahead of the main press (Tone dispatches equal-tick events
        // in insertion order). The tick floor is the previous entry's attack,
        // since all grace events land between the two attacks.
        if (step.graceBefore && step.graceBefore.length > 0) {
          this.scheduleGraceNotes(
            stepIndex,
            step.graceBefore,
            attackOnsetQuarters,
            lastSafeAttackTick,
            ppq,
            engine,
            windowLagTicks,
          );
        }
        lastSafeAttackTick = attackTick;

        const boundaryQuarters = nextJumpBoundaryQuarters[entryIndex];

        const stepPresses: Array<{
          pressId: number;
          note: ScriptNote;
          playedDuration: string;
        }> = [];

        for (const note of step.notes) {
          // Tie continuation is pass-dependent. Consult ENTRY adjacency, so a
          // backward jump breaks any tie written across the jump boundary
          // instead of silently swallowing the post-jump attack.
          if (isPlaybackTieContinuation(entryScript, entryIndex, note)) {
            if (!note.tiedToNext) {
              this.scheduleTieEndRelease(
                entryIndex,
                stepIndex,
                note,
                attackOnsetQuarters,
                attackTick,
                divisionsPerQuarter,
                ppq,
                entryFinalNoteKeys,
                windowLagTicks,
                boundaryQuarters,
              );
            }
            continue;
          }

          const { keyQuarters, soundQuarters } = entryNoteLengths.get(
            playbackNoteKey(entryIndex, note.hand, note.midi),
          )!;
          const playedDuration = quarterNotesToTickDuration(soundQuarters, ppq);
          const pressId = this.playingPressTracker.allocatePressId();

          stepPresses.push({ pressId, note, playedDuration });

          if (!note.tiedToNext) {
            const releaseOnset = attackOnsetQuarters + keyQuarters;
            const { text: releaseTime, tick: releaseTick } = safeTickTime(
              laggedTicksFromQuarters(releaseOnset),
              attackTick,
              'note release',
              { entryIndex, stepIndex, midi: note.midi, hand: note.hand },
            );
            this.scheduledReleaseTickByPressId.set(pressId, releaseTick);
            const releaseEventId = transport.scheduleOnce(() => {
              try {
                this.releasePlayingNote(pressId);
              } catch (err) {
                console.error('[PlaybackEngine] note release callback failed (skipped):', err);
              }
            }, releaseTime);
            this.scheduledEventIds.push(releaseEventId);
          }
        }

        const stepEventId = transport.scheduleOnce((time) => {
          try {
            this.releaseOverduePresses(Math.round(getTransport().ticks));
            this.applyStepVisual(stepIndex, entryIndex);
            // Visual and press bookkeeping still run for a dropped attack, so
            // releases and highlights stay consistent; only the sound is skipped.
            const stalled = this.isStalledAttack(time);

            for (const { pressId, note, playedDuration } of stepPresses) {
              // note.hasAccent and note.hasMarcato are deferred velocity/loudness emphasis
              // only. AudioEngine already threads velocity through Sampler.triggerAttack,
              // but it is not wired here. Marcato's duration shortening IS applied - it's baked into
              // playedDuration via playbackTiming's resolveNotePlaybackDurationQuarterNotes.
              if (!stalled) {
                engine.scheduleAttackRelease(note.midi, playedDuration, time);
              }

              // Repeated-attack detection consults ENTRY adjacency. A backward
              // jump makes the repeat target's first note a real re-strike when
              // the pre-jump entry ended on the same pitch.
              if (isRepeatedPlaybackAttack(entryScript, entryIndex, note)) {
                this.deferRepeatedPress(stepIndex, note.midi, note.hand, pressId);
              } else {
                this.pressPlayingNote(stepIndex, note.midi, note.hand, pressId);
              }
            }
          } catch (err) {
            console.error('[PlaybackEngine] step attack callback failed (skipped):', err);
          }
        }, attackTimeText);

        this.scheduledEventIds.push(stepEventId);

        // When a backward jump / volta skip sits directly after this entry,
        // nothing may keep sounding across it.
        if (jumpBoundaryAfterEntry[entryIndex] && entryIndex + 1 < totalEntries) {
          this.scheduleJumpBoundaryRelease(
            entryIndex,
            nextJumpBoundaryQuarters[entryIndex],
            attackTick,
            ppq,
            windowLagTicks,
          );
        }

        lastScheduledEntry = entryIndex + 1;
      } catch (err) {
        console.error(
          '[PlaybackEngine] scheduleFromEntry entry scheduling failed (entry skipped, continuing)',
          {
            entryIndex,
            stepIndex,
            errorMessage: err instanceof Error ? err.message : String(err),
            errorStack: err instanceof Error ? err.stack : undefined,
          },
        );
        lastScheduledEntry = entryIndex + 1;
      }
    }

    this.nextUnscheduledEntryIndex = lastScheduledEntry;
    this.lastScheduledAttackTick = lastSafeAttackTick;

    if (lastScheduledEntry < totalEntries) {
      // Fire the extension LEAD quarters before the next unscheduled attack so
      // the scheduleOnce storm runs while a buffer of audio is still covered,
      // instead of at the moment those notes become due.
      const nextWindowStartQuarters = entryAttackQuarters[lastScheduledEntry];
      const triggerQuarters = Math.max(
        anchorQuarters,
        nextWindowStartQuarters - PLAYBACK_SCHEDULE_EXTENSION_LEAD_QUARTERS,
      );
      const { text: extensionTime } = safeTickTime(
        laggedTicksFromQuarters(triggerQuarters),
        // Extension may sit before the last attack of this window (by design);
        // allow that without clamping up to lastSafeAttackTick.
        Math.min(lastSafeAttackTick, Math.round(laggedTicksFromQuarters(triggerQuarters)) - 1),
        'schedule extension',
        {
          fromEntryIndex: lastScheduledEntry,
          nextWindowStartQuarters,
          triggerQuarters,
        },
      );
      const extensionEventId = transport.scheduleOnce((_time) => {
        try {
          if (!this.isPlaying || this.isPaused) {
            return;
          }
          if (this.nextUnscheduledEntryIndex >= totalEntries) {
            return;
          }
          this.extendScheduleWindow();
        } catch (err) {
          console.error('[PlaybackEngine] schedule extension callback failed (skipped):', err);
        }
      }, extensionTime);
      this.scheduledEventIds.push(extensionEventId);
      return;
    }

    const { text: pieceEndTime } = safeTickTime(
      laggedTicksFromQuarters(pieceEndQuarters),
      lastSafeAttackTick,
      'piece end',
      { totalEntries },
    );
    const endEventId = transport.scheduleOnce((time) => {
      try {
        this.completePlayback(time);
      } catch (err) {
        console.error('[PlaybackEngine] piece-end callback failed (skipped):', err);
      }
    }, pieceEndTime);
    this.scheduledEventIds.push(endEventId);
  }

  /**
   * True when a scheduled attack callback is running so far past its audio
   * time that the clock must have stalled (see PLAYBACK_STALL_DROP_SECONDS).
   * The caller skips the sound; the warning logs once per stall.
   */
  private isStalledAttack(time: number): boolean {
    let now: number;
    try {
      now = Tone.getContext().currentTime;
    } catch {
      return false;
    }
    const lateSeconds = now - time;
    if (!Number.isFinite(lateSeconds) || lateSeconds <= PLAYBACK_STALL_DROP_SECONDS) {
      this.inClockStall = false;
      return false;
    }
    if (!this.inClockStall) {
      this.inClockStall = true;
      console.warn(
        '[PlaybackEngine] transport clock stalled - dropping late attacks instead of bursting them',
        { lateSeconds: Math.round(lateSeconds * 1000) / 1000 },
      );
    }
    return true;
  }

  private completePlayback(time?: number): void {
    if (!this.isPlaying || this.isPaused) {
      return;
    }

    if (time !== undefined) {
      getTransport().pause(time);
    } else {
      getTransport().pause();
    }
    this.isPaused = true;
    this.hasFinishedPiece = true;
    this.clearPlayingNotes();
    const { actions } = useEngineStore.getState();
    actions.setPlaybackFinished(true);
    actions.setPlaybackPaused(true);
  }

  private clearScheduledEvents(): void {
    const transport = getTransport();

    for (const eventId of this.scheduledEventIds) {
      transport.clear(eventId);
    }

    this.scheduledEventIds = [];
    this.nextUnscheduledEntryIndex = 0;
    this.lastScheduledAttackTick = -1;
    this.clearPlayingNotes();
    transport.cancel(0);
  }
}

export const playbackEngine = new PlaybackEngine();
