import { create } from 'zustand';
import { positionNeedsFingering } from '../core/practiceSteps.ts';
import { getLastMlFingeringFallbackReason } from '../core/aiFingeringInference.ts';
import { applyFingeringSettings, prepareScriptWithFingering } from '../core/fingeringPredictor.ts';
import { parseMusicXmlToScript } from '../core/parser/index.ts';
import { updateScoreManualFingerings } from '../core/scoreLibrary.ts';
import { cycleShiftMode as cycleShiftModeValue } from '../core/shiftMode.ts';
import { shiftScopeStart } from '../core/scopeShift.ts';
import { fingeringProgramEngine } from '../core/FingeringProgramEngine.ts';
import { canWriteProgramStepIndex } from '../core/programStepGuard.ts';
import { practiceEngine } from '../core/PracticeEngine.ts';
import {
  createPracticePositionRecords,
  summarizePracticeScoring,
  type PracticeAttemptOutcome,
  type PracticePositionRecord,
  type PracticeScoringSummary,
} from '../core/practiceScoring.ts';
import type {
  EngineMode,
  Finger,
  FingeringMode,
  Hand,
  ManualFingeringMap,
  PlaybackOrder,
  PlaybackScript,
  PlayingPlaybackNote,
  ScoreTiming,
  SelectedFingeringNote,
} from '../types/index.ts';
import { fingeringKey, graceFingeringKey } from '../types/index.ts';
import {
  DEFAULT_TWO_HAND_KEY_BINDINGS,
  cloneTwoHandKeyBindings,
  readTwoHandKeyBindingsFromStorage,
  writeTwoHandKeyBindingsToStorage,
  type TwoHandKeyBindings,
} from '../core/twoHandMapping.ts';

export type ShiftMode = 'octave' | 'semitone' | 'full-range';
export type SheetScrollMode = 'smooth' | 'instant';

const SHEET_SCROLL_MODE_STORAGE_KEY = 'playright-sheet-scroll-mode';
const AUTO_FINGERING_STORAGE_KEY = 'playright-auto-fingering';
const HAND_SPAN_STORAGE_KEY = 'playright-hand-span';
const OVERRIDE_SCORE_FINGERINGS_STORAGE_KEY = 'playright-override-score-fingerings';
const FINGERING_MODE_STORAGE_KEY = 'playright-fingering-mode';
const PLAY_MODE_STORAGE_KEY = 'playright-play-mode';
const TEMPO_FACTOR_STORAGE_KEY = 'playright-tempo-factor';
const SCORING_STORAGE_KEY = 'playright-scoring';

export const TEMPO_FACTOR_MIN = 0.5;
export const TEMPO_FACTOR_MAX = 1.5;
export const TEMPO_FACTOR_STEP = 0.05;
export const TEMPO_FACTOR_DEFAULT = 1;

export const HAND_SPAN_PRESETS = [0.85, 1, 1.15] as const;
export type HandSpanPreset = (typeof HAND_SPAN_PRESETS)[number];

function readStoredSheetScrollMode(): SheetScrollMode {
  if (typeof window === 'undefined') {
    return 'smooth';
  }

  const stored = window.localStorage.getItem(SHEET_SCROLL_MODE_STORAGE_KEY);
  return stored === 'instant' ? 'instant' : 'smooth';
}

function readStoredAutoFingering(): boolean {
  if (typeof window === 'undefined') {
    return true;
  }

  const stored = window.localStorage.getItem(AUTO_FINGERING_STORAGE_KEY);
  return stored !== 'false';
}

function readStoredHandSpan(): HandSpanPreset {
  if (typeof window === 'undefined') {
    return 1;
  }

  const stored = window.localStorage.getItem(HAND_SPAN_STORAGE_KEY);
  const parsed = stored !== null ? Number(stored) : 1;

  return HAND_SPAN_PRESETS.includes(parsed as HandSpanPreset)
    ? (parsed as HandSpanPreset)
    : 1;
}

function readStoredOverrideScoreFingerings(): boolean {
  if (typeof window === 'undefined') {
    return false;
  }

  return window.localStorage.getItem(OVERRIDE_SCORE_FINGERINGS_STORAGE_KEY) === 'true';
}

/** Scoring is opt-out: an existing user with no stored value keeps it on. */
function readStoredScoringEnabled(): boolean {
  if (typeof window === 'undefined') {
    return true;
  }

  return window.localStorage.getItem(SCORING_STORAGE_KEY) !== 'false';
}

function readStoredPlayMode(): boolean {
  return false;
}

function clampTempoFactor(value: number): number {
  const rounded = Math.round(value / TEMPO_FACTOR_STEP) * TEMPO_FACTOR_STEP;
  return Math.min(TEMPO_FACTOR_MAX, Math.max(TEMPO_FACTOR_MIN, rounded));
}

function readStoredTempoFactor(): number {
  if (typeof window === 'undefined') {
    return TEMPO_FACTOR_DEFAULT;
  }

  const stored = window.localStorage.getItem(TEMPO_FACTOR_STORAGE_KEY);
  const parsed = stored !== null ? Number(stored) : TEMPO_FACTOR_DEFAULT;

  if (!Number.isFinite(parsed)) {
    return TEMPO_FACTOR_DEFAULT;
  }

  return clampTempoFactor(parsed);
}

function syncPlaybackTempoFactor(factor: number): void {
  void import('../core/PlaybackEngine.ts').then(({ playbackEngine }) => {
    playbackEngine.setTempoFactor(factor);
  });
}

function stopPlaybackSession(): void {
  const state = useEngineStore.getState();
  if (
    !state.isPlaybackActive &&
    !state.isPlaybackPaused &&
    !state.isPlaybackStartPending
  ) {
    return;
  }

  void import('../core/PlaybackEngine.ts').then(({ playbackEngine }) => {
    playbackEngine.stop();
  });
}

/** Restored when leaving program fingering mode. */
let engineModeBeforeFingering: EngineMode | null = null;

function stopPracticeSession(): void {
  practiceEngine.stop();
}

/** Pause practice without resetting the step. Used when entering fingering program mode. */
function suspendPracticeForFingeringMode(): void {
  practiceEngine.suspendForFingeringMode();
}

function stopFingeringProgramSession(): void {
  fingeringProgramEngine.stop();
}

/**
 * Bumped on every {@link loadScript} / {@link clearScript}. Async re-parse and
 * re-finger paths capture this before awaiting and refuse to write if it
 * changed, so a slow ONNX pass cannot overwrite a newly loaded score (or graft
 * its fingerings onto another scoreId).
 *
 * Why a generation counter rather than rawXml / script / scoreId alone:
 * - `scoreId` is null for unsaved imports, so two local loads are indistinguishable.
 * - `rawXml` compares by value: identical MusicXML under two scoreIds would
 *   look "current" and still corrupt.
 * - `script` reference works for applyFingeringSettings callers but
 *   reprocessScriptFromRaw builds a fresh script from rawXml and never holds
 *   the post-load script ref.
 * A monotonic generation covers all three cases. In-flight ONNX work is not
 * cancelled (ORT has no AbortSignal here); its result is discarded. Settings
 * that the UI already applied synchronously (autoFingering, handSpan,
 * overrideScoreFingerings) stay as the user left them — only the computed
 * script/timing patch is skipped, so there is no stuck spinner (none of these
 * paths show one) and no pending persist from the discarded result (persists
 * fire at call time with the then-current scoreId).
 */
let scriptGeneration = 0;

function bumpScriptGeneration(): void {
  scriptGeneration += 1;
}

function captureScriptGeneration(): number {
  return scriptGeneration;
}

function isScriptGenerationCurrent(generation: number): boolean {
  return generation === scriptGeneration;
}

/**
 * Run an async script recompute and apply its result only if the loaded score
 * has not changed since `generation` was captured. Future async paths should
 * go through this helper rather than ad-hoc `.then` guards.
 */
function commitScriptAsyncResult<T>(
  generation: number,
  work: Promise<T>,
  apply: (result: T) => void,
): void {
  void work.then((result) => {
    if (!isScriptGenerationCurrent(generation)) {
      return;
    }
    apply(result);
  });
}

/** Test-only: reset the generation counter between suites. */
export function resetScriptGenerationForTests(): void {
  scriptGeneration = 0;
}

/**
 * Precedence between "preserve the reading position" and
 * "skip forward to the first incomplete step".
 *
 * Both a mode switch from practice and a fresh entry (score load, then select
 * program mode) reach the engine through this same path, so the call site
 * cannot tell them apart. The discriminator is whether a reading position
 * actually exists: a freshly loaded score sits at step 0, whereas a user who
 * navigated mid-score does not. So step 0 keeps the convenience of skipping
 * past already-fingered steps, and any other step is treated as a deliberate
 * position that wins.
 */
function startFingeringProgramSession(): void {
  const { currentStepIndex } = useEngineStore.getState();
  fingeringProgramEngine.start({ preserveStepIndex: currentStepIndex > 0 });
}

const ML_FINGERING_FALLBACK_WARNING =
  'Auto-fingering AI model failed to load - using rule-based fingering instead.';

/**
 * Non-blocking visibility for a silent ML fingering degradation (the DP
 * fallback itself is intentional and reasonable, but the bug was that it
 * previously had zero user-facing signal). Reuses the existing parse-warnings
 * toast rather than a new bespoke indicator, keeping the same non-blocking,
 * dismissible severity as a parse notice while leaving
 * fingeringPredictor.ts/aiFingeringInference.ts store-agnostic (only this
 * call site touches both). Call after any auto-fingering attempt. It is a
 * no-op when ML is disabled or the attempt succeeded, and clears the message
 * again once ML recovers.
 */
export function surfaceMlFingeringFallbackWarning(autoFingeringWasRequested: boolean): void {
  if (!autoFingeringWasRequested) {
    return;
  }

  const failed = getLastMlFingeringFallbackReason() !== null;
  const { parseWarnings, actions } = useEngineStore.getState();
  const alreadyShown = parseWarnings.includes(ML_FINGERING_FALLBACK_WARNING);

  if (failed && !alreadyShown) {
    actions.setParseWarnings([...parseWarnings, ML_FINGERING_FALLBACK_WARNING]);
  } else if (!failed && alreadyShown) {
    actions.setParseWarnings(
      parseWarnings.filter((warning) => warning !== ML_FINGERING_FALLBACK_WARNING),
    );
  }
}

/**
 * Publish a freshly opened piece's parse warnings, then the ML fallback notice.
 * Order matters: setParseWarnings replaces the whole list, and the open paths
 * used to surface the notice first, so it was erased on every piece open and
 * the dev-only ONNX 403 went unnoticed (only a console.warn survived).
 */
export function showLoadedPieceWarnings(
  warnings: string[],
  autoFingeringWasRequested: boolean,
): void {
  useEngineStore.getState().actions.setParseWarnings(warnings);
  surfaceMlFingeringFallbackWarning(autoFingeringWasRequested);
}

async function reprocessScriptFromRaw(
  rawXml: string | null,
  manualFingerings: ManualFingeringMap,
  autoFingering: boolean,
  handSpan: HandSpanPreset,
  overrideScoreFingerings: boolean,
): Promise<{
  script: PlaybackScript;
  scoreTiming: ScoreTiming;
  playbackOrder: PlaybackOrder;
} | null> {
  if (!rawXml) {
    return null;
  }

  const { script: parsed, scoreTiming, playbackOrder } = parseMusicXmlToScript(rawXml);
  const script = await prepareScriptWithFingering(
    parsed,
    manualFingerings,
    autoFingering,
    handSpan,
    overrideScoreFingerings,
    scoreTiming,
  );
  surfaceMlFingeringFallbackWarning(autoFingering);

  return { script, scoreTiming, playbackOrder };
}

function persistManualFingerings(
  scoreId: string | null,
  manualFingerings: ManualFingeringMap,
  userId: string | null | undefined,
): void {
  if (!scoreId || !userId) {
    return;
  }

  void updateScoreManualFingerings(scoreId, userId, manualFingerings).then(
    (result) => {
      if (!result.ok) {
        console.error(
          '[scoreLibrary] Failed to persist manual fingerings:',
          result.reason,
        );
      }
    },
  );
}

export interface LoadScriptLibraryMeta {
  scoreId?: string | null;
  manualFingerings?: ManualFingeringMap;
}

interface EngineState {
  script: PlaybackScript | null;
  rawXml: string | null;
  songTitle: string | null;
  scoreId: string | null;
  scoreTiming: ScoreTiming | null;
  /** Unrolled repeat/ending playback sequence (R0), where null means identity (no repeats). */
  playbackOrder: PlaybackOrder | null;
  manualFingerings: ManualFingeringMap;
  fingeringMode: FingeringMode;
  selectedFingeringNote: SelectedFingeringNote | null;
  /** Keys `${hand}:${midi}` assigned in the current program step (transient UI). */
  programAssignedKeys: string[];
  /** Score-order note index to (re)assign after a sheet click-jump. Null means normal capture. */
  programRefingerNoteIndex: number | null;
  scopeStartMidi: number;
  scopeTranspose: number;
  shiftMode: ShiftMode;
  sheetScrollMode: SheetScrollMode;
  autoFingering: boolean;
  handSpan: HandSpanPreset;
  overrideScoreFingerings: boolean;
  engineMode: EngineMode;
  activeHand: Hand;
  /** Set by PracticeEngine. False when paused, stopped, or not yet started. */
  isPracticeActive: boolean;
  /** Index into the current step's graceBefore array. Null means at the main note or none. */
  practiceGraceCursor: number | null;
  /** True after Start is pressed for the current piece (enables Restart). */
  hasPracticeStarted: boolean;
  /** True while a playback session is active (playing or paused). */
  isPlaybackActive: boolean;
  /** True when play mode reached the end of the piece and is paused awaiting replay. */
  isPlaybackFinished: boolean;
  /** True when playback is paused mid-session. */
  isPlaybackPaused: boolean;
  /**
   * True from loading a new score until SheetMusicDisplay finishes its first
   * OSMD render and visual index. That work is synchronous and blocks the main
   * thread for seconds on large scores, which is also where Tone's transport
   * clock runs, so PlaybackEngine holds the transport start until it clears.
   */
  sheetRenderPending: boolean;
  /** True while Play was pressed and the start is held for sheetRenderPending. */
  isPlaybackStartPending: boolean;
  playMode: boolean;
  /** Runtime: show two-hand fingering labels on the keyboard during play mode. */
  playModeFingeringsVisible: boolean;
  tempoFactor: number;
  headerCollapsed: boolean;
  /** True while the saved scores library modal is open. */
  scoreLibraryOpen: boolean;
  /** True while the onboarding tutorial overlay is open. */
  tutorialOpen: boolean;
  /** True while the two-hand key-bindings editor is open. */
  keyBindingEditorOpen: boolean;
  /**
   * Number of mounted ModalOverlay instances. Input gating reads this through
   * selectInputBlocked, never the per-modal open flags, so a new modal is gated
   * by being rendered through ModalOverlay rather than by updating gate sites.
   */
  blockingOverlayCount: number;
  /** Active QWERTY→finger map for two-hand practice (persisted). */
  twoHandKeyBindings: TwoHandKeyBindings;
  /** Non-fatal parse notices for the current piece, shown in a dismissible panel. */
  parseWarnings: string[];
  currentStepIndex: number;
  /**
   * Play mode's position in playbackOrder (R2). Monotonic while playing, and
   * distinct passes of a repeated step get distinct positions. Practice-mode
   * consumers never read this and follow currentStepIndex only.
   */
  currentPlaybackOrderIndex: number;
  totalSteps: number;
  expectedMidiNotes: number[];
  playingMidiNotes: number[];
  /** Notes currently sounding during play mode (includes step index for sheet sync). */
  playingPlaybackNotes: PlayingPlaybackNote[];
  /**
   * Master switch for the whole scoring feature (persisted): counters, the
   * live status figures, the completion modal, and the wrong-note clash
   * feedback. Off means no judgment at all, not just hidden numbers.
   */
  scoringEnabled: boolean;
  /**
   * Per-position scoring records for the active practice session, indexed
   * identically to buildPracticePositions(script). Empty when no session.
   */
  practicePositionRecords: PracticePositionRecord[];
  /** Running session totals. Raw counts only - SC1 derives the ratio. */
  practiceCorrectNotes: number;
  practiceWrongNotes: number;
  /** Mode/hand-filtered scoreable position count for the active session. */
  practiceScoreablePositions: number;
  /**
   * Running streak counters, maintained at press time rather than derived by
   * scanning practicePositionRecords, so nothing on the render path iterates.
   */
  practiceCurrentStreak: number;
  practiceLongestStreak: number;
  /** True when the user seeked during the active session. */
  practiceNavigated: boolean;
  /** Set once at piece completion (release-gated), and null until then. */
  practiceSummary: PracticeScoringSummary | null;
  /** True while the run-summary modal is open. */
  scoreSummaryOpen: boolean;
  actions: {
    loadScript: (
      script: PlaybackScript,
      rawXml: string,
      title?: string,
      library?: LoadScriptLibraryMeta,
      scoreTiming?: ScoreTiming,
      playbackOrder?: PlaybackOrder,
    ) => void;
    clearScript: () => void;
    setManualFinger: (
      onset: number,
      hand: Hand,
      midi: number,
      finger: Finger,
      userId?: string | null,
    ) => void;
    setManualFingerInProgram: (
      onset: number,
      hand: Hand,
      midi: number,
      finger: Finger,
      physicalHand: Hand,
      userId?: string | null,
      graceIndex?: number,
    ) => void;
    clearManualFinger: (
      onset: number,
      hand: Hand,
      midi: number,
      userId?: string | null,
    ) => void;
    setFingeringMode: (mode: FingeringMode) => void;
    setSelectedFingeringNote: (note: SelectedFingeringNote | null) => void;
    setProgramAssignedKeys: (keys: string[]) => void;
    setProgramRefingerNoteIndex: (index: number | null) => void;
    setScopeStart: (midi: number | ((prev: number) => number)) => void;
    nudgeScope: (direction: 'up' | 'down') => void;
    setShiftMode: (mode: ShiftMode) => void;
    setSheetScrollMode: (mode: SheetScrollMode) => void;
    setAutoFingering: (enabled: boolean) => void;
    setHandSpan: (span: HandSpanPreset) => void;
    setOverrideScoreFingerings: (enabled: boolean) => void;
    setScoringEnabled: (enabled: boolean) => void;
    cycleShiftMode: (direction: 'up' | 'down') => void;
    setEngineMode: (mode: EngineMode) => void;
    setActiveHand: (hand: Hand) => void;
    setPracticeActive: (isActive: boolean) => void;
    setPracticeGraceCursor: (index: number | null) => void;
    setHasPracticeStarted: (started: boolean) => void;
    setPlaybackActive: (active: boolean) => void;
    setPlaybackFinished: (finished: boolean) => void;
    setPlaybackPaused: (paused: boolean) => void;
    setSheetRenderPending: (pending: boolean) => void;
    setPlaybackStartPending: (pending: boolean) => void;
    setPlayMode: (enabled: boolean) => void;
    setPlayModeFingeringsVisible: (visible: boolean) => void;
    togglePlayModeFingeringsVisible: () => void;
    setTempoFactor: (factor: number) => void;
    toggleHeaderCollapsed: () => void;
    setScoreLibraryOpen: (open: boolean) => void;
    setTutorialOpen: (open: boolean) => void;
    setKeyBindingEditorOpen: (open: boolean) => void;
    /** Registers a mounted blocking overlay; returns its (idempotent) release. */
    acquireBlockingOverlay: () => () => void;
    setTwoHandKeyBindings: (bindings: TwoHandKeyBindings) => void;
    resetTwoHandKeyBindings: () => void;
    setParseWarnings: (warnings: string[]) => void;
    setStepIndex: (index: number) => void;
    setPlaybackOrderIndex: (index: number) => void;
    setExpectedNotes: (notes: number[]) => void;
    setPlayingMidiNotes: (notes: number[]) => void;
    setPlayingPlaybackNotes: (notes: PlayingPlaybackNote[]) => void;
    startPracticeScoring: (positionCount: number, scoreablePositions: number) => void;
    resetPracticeScoring: () => void;
    recordPracticeAttempt: (
      positionIndex: number,
      outcome: PracticeAttemptOutcome,
    ) => void;
    markPracticePositionCorrect: (positionIndex: number) => void;
    markPracticeNavigated: () => void;
    finalizePracticeScoring: () => void;
    setScoreSummaryOpen: (open: boolean) => void;
  };
}

function emptyPracticeScoring(): {
  practicePositionRecords: PracticePositionRecord[];
  practiceCorrectNotes: number;
  practiceWrongNotes: number;
  practiceScoreablePositions: number;
  practiceCurrentStreak: number;
  practiceLongestStreak: number;
  practiceNavigated: boolean;
  practiceSummary: PracticeScoringSummary | null;
  scoreSummaryOpen: boolean;
} {
  return {
    practicePositionRecords: [],
    practiceCorrectNotes: 0,
    practiceWrongNotes: 0,
    practiceScoreablePositions: 0,
    practiceCurrentStreak: 0,
    practiceLongestStreak: 0,
    practiceNavigated: false,
    practiceSummary: null,
    scoreSummaryOpen: false,
  };
}

export const useEngineStore = create<EngineState>((set) => {
  return {
  script: null,
  rawXml: null,
  songTitle: null,
  scoreId: null,
  scoreTiming: null,
  playbackOrder: null,
  manualFingerings: {},
  fingeringMode: 'off',
  selectedFingeringNote: null,
  programAssignedKeys: [],
  programRefingerNoteIndex: null,
  scopeStartMidi: 60,
  scopeTranspose: 0,
  shiftMode: 'semitone',
  sheetScrollMode: readStoredSheetScrollMode(),
  autoFingering: readStoredAutoFingering(),
  handSpan: readStoredHandSpan(),
  overrideScoreFingerings: readStoredOverrideScoreFingerings(),
  scoringEnabled: readStoredScoringEnabled(),
  engineMode: 'two-hand',
  activeHand: 'R',
  isPracticeActive: false,
  practiceGraceCursor: null,
  hasPracticeStarted: false,
  isPlaybackActive: false,
  isPlaybackFinished: false,
  isPlaybackPaused: false,
  sheetRenderPending: false,
  isPlaybackStartPending: false,
  playMode: readStoredPlayMode(),
  playModeFingeringsVisible: false,
  tempoFactor: readStoredTempoFactor(),
  headerCollapsed: false,
  scoreLibraryOpen: false,
  tutorialOpen: false,
  keyBindingEditorOpen: false,
  blockingOverlayCount: 0,
  twoHandKeyBindings: readTwoHandKeyBindingsFromStorage(),
  parseWarnings: [],
  currentStepIndex: 0,
  currentPlaybackOrderIndex: 0,
  totalSteps: 0,
  expectedMidiNotes: [],
  playingMidiNotes: [],
  playingPlaybackNotes: [],
  ...emptyPracticeScoring(),
  actions: {
    loadScript: (script, rawXml, title, library, scoreTiming, playbackOrder) => {
      bumpScriptGeneration();
      stopPlaybackSession();
      if (useEngineStore.getState().fingeringMode === 'program') {
        stopFingeringProgramSession();
      }
      // Identical XML does not remount the sheet (its effect is keyed on the
      // string), so only a changed score has a first render to wait for.
      const previous = useEngineStore.getState();
      const sheetRenderPending =
        rawXml !== previous.rawXml || previous.sheetRenderPending;

      set({
        script,
        rawXml,
        sheetRenderPending,
        songTitle: title ?? null,
        scoreId: library?.scoreId ?? null,
        scoreTiming: scoreTiming ?? null,
        playbackOrder: playbackOrder ?? null,
        manualFingerings: library?.manualFingerings ?? {},
        currentStepIndex: 0,
        currentPlaybackOrderIndex: 0,
        totalSteps: script.length,
        isPracticeActive: false,
        practiceGraceCursor: null,
        hasPracticeStarted: false,
        isPlaybackActive: false,
        isPlaybackFinished: false,
        isPlaybackPaused: false,
        expectedMidiNotes: [],
        playingMidiNotes: [],
        playingPlaybackNotes: [],
        parseWarnings: [],
        ...emptyPracticeScoring(),
      });
    },
    clearScript: () => {
      bumpScriptGeneration();
      set({
        script: null,
        rawXml: null,
        sheetRenderPending: false,
        songTitle: null,
        scoreId: null,
        scoreTiming: null,
        playbackOrder: null,
        currentPlaybackOrderIndex: 0,
        manualFingerings: {},
        selectedFingeringNote: null,
        hasPracticeStarted: false,
        practiceGraceCursor: null,
        isPlaybackActive: false,
        isPlaybackFinished: false,
        isPlaybackPaused: false,
        expectedMidiNotes: [],
        playingMidiNotes: [],
        playingPlaybackNotes: [],
        parseWarnings: [],
        ...emptyPracticeScoring(),
      });
    },
    setManualFinger: (onset, hand, midi, finger, userId) => {
      const state = useEngineStore.getState();
      const manualFingerings = {
        ...state.manualFingerings,
        [fingeringKey(onset, hand, midi)]: finger,
      };

      // Persist against the score that is current NOW. A later loadScript must
      // not receive this map via a stale reprocess commit.
      persistManualFingerings(state.scoreId, manualFingerings, userId);

      const generation = captureScriptGeneration();
      commitScriptAsyncResult(
        generation,
        reprocessScriptFromRaw(
          state.rawXml,
          manualFingerings,
          state.autoFingering,
          state.handSpan,
          state.overrideScoreFingerings,
        ),
        (reprocessed) => {
          if (!reprocessed) {
            set({ manualFingerings });
            return;
          }

          set({
            manualFingerings,
            script: reprocessed.script,
            scoreTiming: reprocessed.scoreTiming,
            playbackOrder: reprocessed.playbackOrder,
            totalSteps: reprocessed.script.length,
          });
        },
      );
    },
    setManualFingerInProgram: (onset, hand, midi, finger, physicalHand, userId, graceIndex) => {
      set((state) => {
        const value =
          physicalHand === hand
            ? finger
            : { finger, physicalHand };
        const key =
          graceIndex !== undefined
            ? graceFingeringKey(onset, hand, midi, graceIndex)
            : fingeringKey(onset, hand, midi);
        const manualFingerings = {
          ...state.manualFingerings,
          [key]: value,
        };

        persistManualFingerings(state.scoreId, manualFingerings, userId);

        if (!state.script) {
          return { manualFingerings };
        }

        const script = state.script.map((step) => {
          if (step.onset !== onset) {
            return step;
          }

          if (graceIndex !== undefined) {
            if (!step.graceBefore) {
              return step;
            }

            return {
              ...step,
              graceBefore: step.graceBefore.map((grace, index) =>
                index === graceIndex && grace.hand === hand && grace.midi === midi
                  ? {
                      ...grace,
                      finger,
                      playingHand: physicalHand,
                      fingerSource: 'manual' as const,
                    }
                  : grace,
              ),
            };
          }

          return {
            ...step,
            notes: step.notes.map((note) =>
              note.hand === hand && note.midi === midi
                ? {
                    ...note,
                    finger,
                    playingHand: physicalHand,
                    fingerSource: 'manual' as const,
                  }
                : note,
            ),
          };
        });

        return { manualFingerings, script };
      });
    },
    clearManualFinger: (onset, hand, midi, userId) => {
      const state = useEngineStore.getState();
      const key = fingeringKey(onset, hand, midi);
      const manualFingerings = { ...state.manualFingerings };
      delete manualFingerings[key];

      persistManualFingerings(state.scoreId, manualFingerings, userId);

      const generation = captureScriptGeneration();
      commitScriptAsyncResult(
        generation,
        reprocessScriptFromRaw(
          state.rawXml,
          manualFingerings,
          state.autoFingering,
          state.handSpan,
          state.overrideScoreFingerings,
        ),
        (reprocessed) => {
          if (!reprocessed) {
            set({ manualFingerings });
            return;
          }

          set({
            manualFingerings,
            script: reprocessed.script,
            scoreTiming: reprocessed.scoreTiming,
            playbackOrder: reprocessed.playbackOrder,
            totalSteps: reprocessed.script.length,
          });
        },
      );
    },
    setFingeringMode: (mode) => {
      const prevMode = useEngineStore.getState().fingeringMode;
      if (mode === prevMode) {
        return;
      }

      window.localStorage.setItem(FINGERING_MODE_STORAGE_KEY, mode);

      if (mode === 'program') {
        stopPlaybackSession();
        suspendPracticeForFingeringMode();
      }
      if (mode !== 'program') {
        stopFingeringProgramSession();
      }

      set((state) => {
        const enteringFromOff = state.fingeringMode === 'off' && mode !== 'off';
        const leavingToOff = state.fingeringMode !== 'off' && mode === 'off';

        if (enteringFromOff) {
          engineModeBeforeFingering = state.engineMode;
        }

        const restoredEngineMode =
          mode === 'program'
            ? ('two-hand' as const)
            : leavingToOff
              ? (engineModeBeforeFingering ?? state.engineMode)
              : state.engineMode;

        if (leavingToOff) {
          engineModeBeforeFingering = null;
        }

        const base = {
          fingeringMode: mode,
          playMode: false,
          isPracticeActive: false,
          // Carried across the switch so a mid-score reading position (and a
          // grace sub-position within its step) survives in both directions.
          practiceGraceCursor: state.practiceGraceCursor,
          hasPracticeStarted: false,
          isPlaybackActive: false,
          isPlaybackFinished: false,
          isPlaybackPaused: false,
          expectedMidiNotes: [],
          playingMidiNotes: [],
          playingPlaybackNotes: [],
          selectedFingeringNote: null,
          // Never reset on a mode switch. Entering program mode used to zero
          // this, which is what made the piece jump to the top: the program
          // engine's skip-forward then started its scan from step 0, and on a
          // score with no saved fingerings step 0 is already incomplete, so it
          // stayed there. The engine's start() now preserves this position
          // when arriving from another mode (see FingeringProgramEngine.start).
          currentStepIndex: state.currentStepIndex,
          engineMode: restoredEngineMode,
        };

        return base;
      });

      if (mode === 'program' && prevMode !== 'program') {
        startFingeringProgramSession();
      }
    },
    setSelectedFingeringNote: (note) => {
      set({ selectedFingeringNote: note });
    },
    setProgramAssignedKeys: (keys) => {
      set({ programAssignedKeys: keys });
    },
    setProgramRefingerNoteIndex: (index) => {
      set({ programRefingerNoteIndex: index });
    },
    setScopeStart: (midi) => {
      set((state) => ({
        scopeStartMidi:
          typeof midi === 'function' ? midi(state.scopeStartMidi) : midi,
        scopeTranspose: 0,
      }));
    },
    nudgeScope: (direction) => {
      set((state) => ({
        scopeStartMidi: shiftScopeStart(
          state.scopeStartMidi,
          direction,
          state.shiftMode,
        ),
        scopeTranspose: 0,
      }));
    },
    setShiftMode: (mode) => {
      set({ shiftMode: mode });
    },
    setSheetScrollMode: (mode) => {
      window.localStorage.setItem(SHEET_SCROLL_MODE_STORAGE_KEY, mode);
      set({ sheetScrollMode: mode });
    },
    setAutoFingering: (enabled) => {
      window.localStorage.setItem(
        AUTO_FINGERING_STORAGE_KEY,
        enabled ? 'true' : 'false',
      );
      // Apply the setting immediately so UI/tests do not wait on ML recompute.
      set({ autoFingering: enabled });
      const state = useEngineStore.getState();
      if (!state.script) {
        return;
      }
      const generation = captureScriptGeneration();
      const scriptRef = state.script;
      commitScriptAsyncResult(
        generation,
        applyFingeringSettings(
          scriptRef,
          enabled,
          state.handSpan,
          state.overrideScoreFingerings,
          state.scoreTiming?.divisionsPerQuarter,
        ).then((script) => {
          surfaceMlFingeringFallbackWarning(enabled);
          return script;
        }),
        (script) => {
          // Drop stale recomputes if the user toggled again while ML was busy.
          if (useEngineStore.getState().autoFingering !== enabled) {
            return;
          }
          set({ script });
        },
      );
    },
    setHandSpan: (span) => {
      window.localStorage.setItem(HAND_SPAN_STORAGE_KEY, String(span));
      // Apply span immediately. ML-backed predictFingering can stall under load
      // and used to leave handSpan stuck at the previous preset until the await finished.
      set({ handSpan: span });
      const state = useEngineStore.getState();
      if (!state.script) {
        return;
      }
      const generation = captureScriptGeneration();
      const scriptRef = state.script;
      commitScriptAsyncResult(
        generation,
        applyFingeringSettings(
          scriptRef,
          state.autoFingering,
          span,
          state.overrideScoreFingerings,
          state.scoreTiming?.divisionsPerQuarter,
        ).then((script) => {
          surfaceMlFingeringFallbackWarning(state.autoFingering);
          return script;
        }),
        (script) => {
          if (useEngineStore.getState().handSpan !== span) {
            return;
          }
          set({ script });
        },
      );
    },
    setScoringEnabled: (enabled) => {
      window.localStorage.setItem(SCORING_STORAGE_KEY, enabled ? 'true' : 'false');
      // Close an open summary on the way out: it is a scoring surface.
      set(enabled ? { scoringEnabled: true } : { scoringEnabled: false, scoreSummaryOpen: false });
      // The engine owns session lifecycle, so it decides what happens to an
      // in-progress run (discarded when disabling, restarted-and-unranked when
      // enabling). Nothing partially counted may survive this toggle.
      practiceEngine.handleScoringEnabledChange(enabled);
    },
    setOverrideScoreFingerings: (enabled) => {
      window.localStorage.setItem(
        OVERRIDE_SCORE_FINGERINGS_STORAGE_KEY,
        enabled ? 'true' : 'false',
      );
      // Apply immediately (same pattern as autoFingering / handSpan) so a
      // discarded stale reprocess cannot leave the toggle half-applied.
      set({ overrideScoreFingerings: enabled });
      const state = useEngineStore.getState();
      const generation = captureScriptGeneration();

      commitScriptAsyncResult(
        generation,
        reprocessScriptFromRaw(
          state.rawXml,
          state.manualFingerings,
          state.autoFingering,
          state.handSpan,
          enabled,
        ),
        (reprocessed) => {
          if (reprocessed) {
            set({
              script: reprocessed.script,
              scoreTiming: reprocessed.scoreTiming,
              playbackOrder: reprocessed.playbackOrder,
              totalSteps: reprocessed.script.length,
            });
            return;
          }

          if (!state.script) {
            return;
          }
          const scriptRef = state.script;
          // Nested await: re-capture is unnecessary — commitScriptAsyncResult
          // already confirmed `generation` is current; check again after this await.
          commitScriptAsyncResult(
            generation,
            applyFingeringSettings(
              scriptRef,
              state.autoFingering,
              state.handSpan,
              enabled,
              state.scoreTiming?.divisionsPerQuarter,
            ).then((script) => {
              surfaceMlFingeringFallbackWarning(state.autoFingering);
              return script;
            }),
            (script) => {
              set({ script });
            },
          );
        },
      );
    },
    cycleShiftMode: (direction) => {
      set((state) => ({
        shiftMode: cycleShiftModeValue(state.shiftMode, direction),
      }));
    },
    setEngineMode: (mode) => {
      set((state) => {
        if (mode === state.engineMode) {
          return state;
        }

        if (mode === 'one-hand' && state.fingeringMode === 'program') {
          stopFingeringProgramSession();
          window.localStorage.setItem(FINGERING_MODE_STORAGE_KEY, 'off');
          return {
            engineMode: mode,
            fingeringMode: 'off' as const,
            isPracticeActive: false,
            practiceGraceCursor: null,
            hasPracticeStarted: false,
            expectedMidiNotes: [],
          };
        }

        return { engineMode: mode };
      });
    },
    setActiveHand: (hand) => {
      set({
        activeHand: hand,
        currentStepIndex: 0,
        currentPlaybackOrderIndex: 0,
        isPracticeActive: false,
        practiceGraceCursor: null,
        expectedMidiNotes: [],
      });
    },
    setPracticeActive: (isActive) => {
      set({ isPracticeActive: isActive });
    },
    setPracticeGraceCursor: (index) => {
      set({ practiceGraceCursor: index });
    },
    setHasPracticeStarted: (started) => {
      set({ hasPracticeStarted: started });
    },
    setPlaybackActive: (active) => {
      set({ isPlaybackActive: active });
    },
    setPlaybackFinished: (finished) => {
      set({ isPlaybackFinished: finished });
    },
    setPlaybackPaused: (paused) => {
      set({ isPlaybackPaused: paused });
    },
    setSheetRenderPending: (pending) => {
      set({ sheetRenderPending: pending });
    },
    setPlaybackStartPending: (pending) => {
      set({ isPlaybackStartPending: pending });
    },
    setPlayMode: (enabled) => {
      window.localStorage.setItem(
        PLAY_MODE_STORAGE_KEY,
        enabled ? 'true' : 'false',
      );

      set((state) => {
        if (state.playMode === enabled) {
          return state;
        }

        if (enabled) {
          stopPracticeSession();
          stopFingeringProgramSession();
        } else {
          stopPlaybackSession();
        }

        return {
          playMode: enabled,
          fingeringMode: enabled ? ('off' as const) : state.fingeringMode,
          currentStepIndex: 0,
          currentPlaybackOrderIndex: 0,
          practiceGraceCursor: null,
          expectedMidiNotes: [],
          playingMidiNotes: [],
          playingPlaybackNotes: [],
          selectedFingeringNote: enabled ? null : state.selectedFingeringNote,
          playModeFingeringsVisible: false,
          ...(enabled
            ? {
                isPracticeActive: false,
                hasPracticeStarted: false,
              }
            : {
                isPlaybackActive: false,
                isPlaybackFinished: false,
                isPlaybackPaused: false,
              }),
        };
      });
    },
    setPlayModeFingeringsVisible: (visible) => {
      set({ playModeFingeringsVisible: visible });
    },
    togglePlayModeFingeringsVisible: () => {
      set((state) => ({ playModeFingeringsVisible: !state.playModeFingeringsVisible }));
    },
    setTempoFactor: (factor) => {
      const tempoFactor = clampTempoFactor(factor);
      window.localStorage.setItem(TEMPO_FACTOR_STORAGE_KEY, String(tempoFactor));
      set({ tempoFactor });
      syncPlaybackTempoFactor(tempoFactor);
    },
    toggleHeaderCollapsed: () => {
      set((state) => ({ headerCollapsed: !state.headerCollapsed }));
    },
    setScoreLibraryOpen: (open) => {
      set({ scoreLibraryOpen: open });
    },
    setTutorialOpen: (open) => {
      set({ tutorialOpen: open });
    },
    setKeyBindingEditorOpen: (open) => {
      set({ keyBindingEditorOpen: open });
    },
    acquireBlockingOverlay: () => {
      set((state) => ({ blockingOverlayCount: state.blockingOverlayCount + 1 }));
      let released = false;
      return () => {
        if (released) {
          return;
        }

        released = true;
        set((state) => ({
          blockingOverlayCount: Math.max(0, state.blockingOverlayCount - 1),
        }));
      };
    },
    setTwoHandKeyBindings: (bindings) => {
      writeTwoHandKeyBindingsToStorage(bindings);
      set({ twoHandKeyBindings: cloneTwoHandKeyBindings(bindings) });
    },
    resetTwoHandKeyBindings: () => {
      const defaults = cloneTwoHandKeyBindings(DEFAULT_TWO_HAND_KEY_BINDINGS);
      writeTwoHandKeyBindingsToStorage(defaults);
      set({ twoHandKeyBindings: defaults });
    },
    setParseWarnings: (warnings) => {
      set({ parseWarnings: warnings });
    },
    setStepIndex: (index) => {
      const state = useEngineStore.getState();
      if (state.fingeringMode === 'program' && !canWriteProgramStepIndex()) {
        if (import.meta.env.DEV) {
          console.warn('[Program] Ignored external setStepIndex while in program mode', {
            requested: index,
            current: state.currentStepIndex,
          });
        }
        return;
      }

      set({ currentStepIndex: index });
    },
    setPlaybackOrderIndex: (index) => {
      set({ currentPlaybackOrderIndex: index });
    },
    setExpectedNotes: (notes) => {
      // Bail on no-op updates. Play mode rewrites expected midis on every
      // attack; identical chords would otherwise re-render the keyboard.
      set((state) =>
        state.expectedMidiNotes.length === notes.length &&
        state.expectedMidiNotes.every((midi, index) => midi === notes[index])
          ? state
          : { expectedMidiNotes: notes },
      );
    },
    setPlayingMidiNotes: (notes) => {
      // Bail on no-op updates. Play mode syncs after every transport event,
      // and a fresh-but-identical array would re-render the 88-key keyboard.
      set((state) =>
        state.playingMidiNotes.length === notes.length &&
        state.playingMidiNotes.every((midi, index) => midi === notes[index])
          ? state
          : { playingMidiNotes: notes },
      );
    },
    setPlayingPlaybackNotes: (notes) => {
      set((state) =>
        state.playingPlaybackNotes.length === notes.length &&
        state.playingPlaybackNotes.every((note, index) => note === notes[index])
          ? state
          : { playingPlaybackNotes: notes },
      );
    },
    startPracticeScoring: (positionCount, scoreablePositions) => {
      set({
        ...emptyPracticeScoring(),
        practicePositionRecords: createPracticePositionRecords(positionCount),
        practiceScoreablePositions: scoreablePositions,
      });
    },
    resetPracticeScoring: () => {
      set((state) =>
        state.practicePositionRecords.length === 0 &&
        state.practiceCorrectNotes === 0 &&
        state.practiceWrongNotes === 0 &&
        state.practiceLongestStreak === 0 &&
        state.practiceSummary === null &&
        !state.practiceNavigated &&
        !state.scoreSummaryOpen
          ? state
          : emptyPracticeScoring(),
      );
    },
    recordPracticeAttempt: (positionIndex, outcome) => {
      set((state) => {
        const existing = state.practicePositionRecords[positionIndex];
        if (!existing) {
          return state;
        }

        const records = [...state.practicePositionRecords];
        records[positionIndex] = {
          ...existing,
          attempted: true,
          wrongAttempts:
            outcome === 'wrong' ? existing.wrongAttempts + 1 : existing.wrongAttempts,
        };

        // Streaks are maintained here, at press time, so no render-path
        // consumer ever has to scan the record array to show one.
        if (outcome === 'wrong') {
          return {
            practicePositionRecords: records,
            practiceWrongNotes: state.practiceWrongNotes + 1,
            practiceCurrentStreak: 0,
          };
        }

        const practiceCurrentStreak = state.practiceCurrentStreak + 1;
        return {
          practicePositionRecords: records,
          practiceCorrectNotes: state.practiceCorrectNotes + 1,
          practiceCurrentStreak,
          practiceLongestStreak: Math.max(
            state.practiceLongestStreak,
            practiceCurrentStreak,
          ),
        };
      });
    },
    markPracticePositionCorrect: (positionIndex) => {
      set((state) => {
        const existing = state.practicePositionRecords[positionIndex];
        if (!existing || existing.correct) {
          return state;
        }

        const records = [...state.practicePositionRecords];
        records[positionIndex] = { ...existing, attempted: true, correct: true };
        return { practicePositionRecords: records };
      });
    },
    markPracticeNavigated: () => {
      set((state) =>
        state.practicePositionRecords.length === 0 || state.practiceNavigated
          ? state
          : { practiceNavigated: true },
      );
    },
    finalizePracticeScoring: () => {
      set((state) =>
        state.practicePositionRecords.length === 0 || !state.scoringEnabled
          ? state
          : {
              practiceSummary: summarizePracticeScoring(
                state.practicePositionRecords,
                state.practiceCorrectNotes,
                state.practiceWrongNotes,
                state.practiceScoreablePositions,
                state.practiceLongestStreak,
                state.practiceNavigated,
              ),
              scoreSummaryOpen: true,
            },
      );
    },
    setScoreSummaryOpen: (open) => {
      set({ scoreSummaryOpen: open });
    },
  },
};
});

/** True when practice is actively running (started, not paused or stopped). */
export const selectIsPracticeActive = (state: EngineState): boolean =>
  state.isPracticeActive && state.hasPracticeStarted;

/**
 * True while any ModalOverlay is mounted. The single gate for app-level
 * keyboard input (notes, finger keys, scope shifts, practice shortcuts): the
 * open overlay owns the keyboard.
 */
export const selectInputBlocked = (state: EngineState): boolean =>
  state.blockingOverlayCount > 0;

/**
 * True when two-hand practice is parked on a step whose notes have no fingers
 * (auto-fingering off, no engraved fingerings). Derived on every read from the
 * walk position, so the notice cannot go stale: re-fingering the script (turning
 * auto-fingering on) reloads the step and clears it. Not shown in play mode or
 * program mode, where fingers are not what the user is pressing.
 */
export const selectPracticeNeedsFingering = (state: EngineState): boolean => {
  const { script, currentStepIndex, practiceGraceCursor, engineMode, activeHand } = state;
  if (
    !script ||
    state.playMode ||
    state.fingeringMode === 'program' ||
    currentStepIndex < 0 ||
    currentStepIndex >= script.length
  ) {
    return false;
  }

  return positionNeedsFingering(
    script,
    practiceGraceCursor === null
      ? { kind: 'main', stepIndex: currentStepIndex }
      : { kind: 'grace', stepIndex: currentStepIndex, graceIndex: practiceGraceCursor },
    engineMode,
    activeHand,
  );
};
