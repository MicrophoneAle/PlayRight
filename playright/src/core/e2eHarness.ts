/**
 * Browser E2E control surface. Attached to window only when VITE_E2E=1 so
 * Playwright can load scores without Clerk sign-in and drive step/seek state.
 */
import { parseMusicXmlToScript } from './parser/index.ts';
import { prepareScriptWithFingering } from './fingeringPredictor.ts';
import { practiceEngine } from './PracticeEngine.ts';
import { playbackEngine } from './PlaybackEngine.ts';
import { getScopeKeyMap } from './InputManager.ts';
import { AudioEngine } from './AudioEngine.ts';
import {
  playbackDurationQuarterNotes,
  buildFermataPlaybackContext,
} from './playbackTiming.ts';
import { useEngineStore } from '../store/useEngineStore.ts';

export const SHEET_HIGHLIGHT_COLOR = '#10b981';

export interface PlayRightE2EHarness {
  loadXml: (xml: string, title?: string) => Promise<void>;
  startPractice: () => void;
  getStepIndex: () => number;
  getTotalSteps: () => number;
  seekPractice: (stepIndex: number) => void;
  setPlayMode: (enabled: boolean) => void;
  setEngineMode: (mode: 'one-hand' | 'two-hand') => void;
  seekPlayback: (stepIndex: number) => void;
  /** Seek to an exact unrolled PlaybackOrder entry (incl. second+ passes). */
  seekPlaybackOrderIndex: (entryIndex: number) => void;
  startPlayback: () => Promise<void>;
  stopPlayback: () => void;
  pausePlayback: () => void;
  isPlaybackFinished: () => boolean;
  isPlaybackActive: () => boolean;
  isPlaybackPaused: () => boolean;
  getPlaybackOrderIndex: () => number;
  getPlaybackOrder: () => Array<{
    stepIndex: number;
    passIndex: number;
    measureNumber: number;
  }>;
  /**
   * Record, from now, how a Play press interacts with the sheet's first render.
   * The returned getter reports whether the start was held (startPendingSeen)
   * and whether playback ever went active while that render was still pending.
   */
  recordPlaybackStartGate: () => () => {
    sheetPendingAtRecordStart: boolean;
    startPendingSeen: boolean;
    activeWhileSheetPending: boolean;
  };
  /** True while SheetMusicDisplay has deferred a mid-playback container resize. */
  isPendingPlaybackResize: () => boolean;
  getSheetRenderedSize: () => { width: number; height: number } | null;
  /** Union client bounds of currently highlighted (green) SVG nodes. */
  getHighlightBounds: () => {
    x: number;
    y: number;
    width: number;
    height: number;
  } | null;
  /** Per-step played duration (quarter notes) using the live store script. */
  probePlayedDurations: () => Array<{
    pitch: string;
    playedQn: number;
    hasTenuto?: boolean;
    hasStaccatissimo?: boolean;
    hasDetachedLegato?: boolean;
    hasMarcato?: boolean;
    hasStaccato?: boolean;
    hasAccent?: boolean;
    hasFermata?: boolean;
  }>;
  getSheetScrollTop: () => number;
  getSheetOverflow: () => {
    scrollTop: number;
    scrollHeight: number;
    clientHeight: number;
  };
  countHighlightedSvgNodes: () => number;
  /** Center of an engraved notehead, or null if none. */
  getNoteheadClientPoint: (indexFromEnd?: number) => { x: number; y: number } | null;
  /**
   * E2E-only Clerk stand-in for the scores panel. Lid passes this as
   * ScoreLibraryPanel's userId so the personal section mounts without a
   * real signed-in session (same VITE_E2E gate as the rest of the harness).
   */
  setLibraryUserId: (userId: string | null) => void;
  getLibraryUserId: () => string | null;
  /** Open the scores library dialog via the engine store. */
  openScoreLibrary: () => void;
  closeScoreLibrary: () => void;
  /** MIDIs required at the current practice position. */
  getExpectedMidis: () => number[];
  /**
   * Physical key code (KeyA, KeyS, …) currently bound to a MIDI in one-hand
   * mode. Lets an E2E press the REAL key for a note after practice start has
   * recentered the scope, instead of assuming a fixed scope offset.
   */
  getPhysicalKeyForMidi: (midi: number) => string | null;
  /**
   * Physical key codes bound (two-hand bindings) to the fingers of the notes
   * at the current step, so an E2E can press a finger that actually sounds.
   */
  getExpectedFingerKeyCodes: () => string[];
  /** Live-input attacks (AudioEngine.noteOn) since page load. */
  getAudioNoteOnCount: () => number;
  /** MIDIs attacked through AudioEngine.noteOn and not yet released. */
  getSoundingAudioMidis: () => number[];
  setTutorialOpen: (open: boolean) => void;
  setKeyBindingEditorOpen: (open: boolean) => void;
  getBlockingOverlayCount: () => number;
  isPracticeActive: () => boolean;
}

declare global {
  interface Window {
    __playrightE2E?: PlayRightE2EHarness;
  }
}

function installE2EHarness(): void {
  if (typeof window === 'undefined') {
    return;
  }

  let libraryUserId: string | null = null;

  // Observe live-input audio without exposing the App-owned AudioEngine
  // instance: wrap the prototype methods every instance shares.
  let audioNoteOnCount = 0;
  const soundingAudioMidis = new Set<number>();
  const proto = AudioEngine.prototype;
  const { noteOn, noteOff, releaseAll } = proto;
  proto.noteOn = function (this: AudioEngine, midi, velocity) {
    audioNoteOnCount += 1;
    soundingAudioMidis.add(midi);
    noteOn.call(this, midi, velocity);
  };
  proto.noteOff = function (this: AudioEngine, midi) {
    soundingAudioMidis.delete(midi);
    noteOff.call(this, midi);
  };
  proto.releaseAll = function (this: AudioEngine) {
    soundingAudioMidis.clear();
    releaseAll.call(this);
  };

  const harness: PlayRightE2EHarness = {
    async loadXml(xml, title = 'e2e-score') {
      // Skip ONNX path for fast, deterministic sheet tests (score fingerings suffice).
      useEngineStore.setState({ autoFingering: false });
      const { script, scoreTiming, playbackOrder } = parseMusicXmlToScript(xml);
      const prepared = await prepareScriptWithFingering(
        script,
        {},
        false,
        useEngineStore.getState().handSpan,
        false,
        scoreTiming,
      );
      useEngineStore.getState().actions.loadScript(
        prepared,
        xml,
        title,
        { scoreId: null, manualFingerings: {} },
        scoreTiming,
        playbackOrder,
      );
    },

    startPractice() {
      practiceEngine.start();
    },

    getStepIndex() {
      return useEngineStore.getState().currentStepIndex;
    },

    getTotalSteps() {
      return useEngineStore.getState().totalSteps;
    },

    seekPractice(stepIndex) {
      practiceEngine.seekToStep(stepIndex);
    },

    setPlayMode(enabled) {
      useEngineStore.getState().actions.setPlayMode(enabled);
    },

    setEngineMode(mode) {
      useEngineStore.getState().actions.setEngineMode(mode);
    },

    seekPlayback(stepIndex) {
      playbackEngine.seekToStep(stepIndex);
    },

    seekPlaybackOrderIndex(entryIndex) {
      playbackEngine.seekToPlaybackOrderIndex(entryIndex);
    },

    async startPlayback() {
      const before = useEngineStore.getState();
      if (!before.script || !before.scoreTiming) {
        throw new Error(
          `cannot play: script=${Boolean(before.script)} scoreTiming=${Boolean(before.scoreTiming)}`,
        );
      }
      try {
        const tone = await import('tone');
        await Promise.race([
          tone.start(),
          new Promise<void>((resolve) => {
            window.setTimeout(resolve, 500);
          }),
        ]);
        const ctx = tone.getContext();
        if (ctx.state !== 'running') {
          void ctx.resume();
        }
      } catch {
        // Headless unlock best-effort.
      }
      await playbackEngine.play();
      const after = useEngineStore.getState();
      if (!after.isPlaybackActive) {
        throw new Error(
          'playbackEngine.play() returned without activating playback (audioEngine missing?)',
        );
      }
    },

    stopPlayback() {
      playbackEngine.stop();
    },

    pausePlayback() {
      playbackEngine.pause();
    },

    isPlaybackFinished() {
      return useEngineStore.getState().isPlaybackFinished;
    },

    isPlaybackActive() {
      return useEngineStore.getState().isPlaybackActive;
    },

    isPlaybackPaused() {
      return useEngineStore.getState().isPlaybackPaused;
    },

    getPlaybackOrderIndex() {
      return useEngineStore.getState().currentPlaybackOrderIndex;
    },

    getPlaybackOrder() {
      const state = useEngineStore.getState();
      const script = state.script;
      const order = state.playbackOrder;
      if (!script || !order) {
        return [];
      }
      return order.map((entry) => ({
        stepIndex: entry.stepIndex,
        passIndex: entry.passIndex,
        measureNumber: script[entry.stepIndex]?.measureNumber ?? -1,
      }));
    },

    recordPlaybackStartGate() {
      const sheetPendingAtRecordStart = useEngineStore.getState().sheetRenderPending;
      let startPendingSeen = false;
      let activeWhileSheetPending = false;
      const unsubscribe = useEngineStore.subscribe((state) => {
        startPendingSeen ||= state.isPlaybackStartPending;
        activeWhileSheetPending ||= state.isPlaybackActive && state.sheetRenderPending;
      });
      return () => {
        unsubscribe();
        return { sheetPendingAtRecordStart, startPendingSeen, activeWhileSheetPending };
      };
    },

    isPendingPlaybackResize() {
      const sheet = document.querySelector('[data-testid="sheet-music"]');
      return (
        sheet instanceof HTMLElement &&
        sheet.dataset.pendingPlaybackResize === 'true'
      );
    },

    getSheetRenderedSize() {
      const sheet = document.querySelector('[data-testid="sheet-music"]');
      if (!(sheet instanceof HTMLElement)) {
        return null;
      }
      const width = Number(sheet.dataset.sheetRenderedWidth);
      const height = Number(sheet.dataset.sheetRenderedHeight);
      if (!Number.isFinite(width) || !Number.isFinite(height)) {
        return null;
      }
      return { width, height };
    },

    getHighlightBounds() {
      const sheet = document.querySelector('[data-testid="sheet-music"]');
      if (!sheet) {
        return null;
      }

      let minX = Number.POSITIVE_INFINITY;
      let minY = Number.POSITIVE_INFINITY;
      let maxX = Number.NEGATIVE_INFINITY;
      let maxY = Number.NEGATIVE_INFINITY;
      let found = false;

      for (const el of sheet.querySelectorAll('*')) {
        const fill = (el.getAttribute('fill') ?? '').toLowerCase();
        const stroke = (el.getAttribute('stroke') ?? '').toLowerCase();
        const style = (el.getAttribute('style') ?? '').toLowerCase();
        const hit =
          fill.includes('10b981') ||
          stroke.includes('10b981') ||
          style.includes('10b981') ||
          style.includes('16, 185, 129') ||
          style.includes('16,185,129');
        if (!hit) {
          continue;
        }
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) {
          continue;
        }
        found = true;
        minX = Math.min(minX, rect.left);
        minY = Math.min(minY, rect.top);
        maxX = Math.max(maxX, rect.right);
        maxY = Math.max(maxY, rect.bottom);
      }

      if (!found) {
        return null;
      }
      return {
        x: minX,
        y: minY,
        width: maxX - minX,
        height: maxY - minY,
      };
    },

    probePlayedDurations() {
      const state = useEngineStore.getState();
      const script = state.script;
      const divisions = state.scoreTiming?.divisionsPerQuarter ?? 480;
      if (!script) {
        return [];
      }
      const fermataContext = buildFermataPlaybackContext(script, divisions);
      return script.map((step, stepIndex) => {
        const note = step.notes[0];
        const written =
          (note.durationDivisions ?? divisions) / divisions;
        const playedQn = playbackDurationQuarterNotes(written, note.tiedToNext ?? false, {
          isFinalNote: stepIndex === script.length - 1,
          hasFermata:
            (note.hasFermata ?? false) ||
            fermataContext.carryForwardSteps.has(stepIndex),
          hasStaccato: note.hasStaccato ?? false,
          hasStaccatissimo: note.hasStaccatissimo ?? false,
          hasTenuto: note.hasTenuto ?? false,
          hasDetachedLegato: note.hasDetachedLegato ?? false,
          hasMarcato: note.hasMarcato ?? false,
        });
        return {
          pitch: note.pitch,
          playedQn,
          ...(note.hasTenuto ? { hasTenuto: true } : {}),
          ...(note.hasStaccatissimo ? { hasStaccatissimo: true } : {}),
          ...(note.hasDetachedLegato ? { hasDetachedLegato: true } : {}),
          ...(note.hasMarcato ? { hasMarcato: true } : {}),
          ...(note.hasStaccato ? { hasStaccato: true } : {}),
          ...(note.hasAccent ? { hasAccent: true } : {}),
          ...(note.hasFermata ? { hasFermata: true } : {}),
        };
      });
    },

    getSheetScrollTop() {
      const sheet = document.querySelector('[data-testid="sheet-music"]');
      return sheet instanceof HTMLElement ? sheet.scrollTop : -1;
    },

    getSheetOverflow() {
      const sheet = document.querySelector('[data-testid="sheet-music"]');
      if (!(sheet instanceof HTMLElement)) {
        return { scrollTop: -1, scrollHeight: 0, clientHeight: 0 };
      }
      return {
        scrollTop: sheet.scrollTop,
        scrollHeight: sheet.scrollHeight,
        clientHeight: sheet.clientHeight,
      };
    },

    getNoteheadClientPoint(indexFromEnd = 2) {
      const sheet = document.querySelector('[data-testid="sheet-music"]');
      if (!sheet) {
        return null;
      }
      const heads = [...sheet.querySelectorAll('.vf-notehead')];
      if (heads.length === 0) {
        return null;
      }
      const index = Math.max(0, heads.length - 1 - Math.max(0, indexFromEnd));
      const rect = heads[index].getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) {
        return null;
      }
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    },

    countHighlightedSvgNodes() {
      const sheet = document.querySelector('[data-testid="sheet-music"]');
      if (!sheet) {
        return 0;
      }

      let count = 0;
      for (const el of sheet.querySelectorAll('*')) {
        const fill = (el.getAttribute('fill') ?? '').toLowerCase();
        const stroke = (el.getAttribute('stroke') ?? '').toLowerCase();
        const style = (el.getAttribute('style') ?? '').toLowerCase();
        const hit =
          fill.includes('10b981') ||
          stroke.includes('10b981') ||
          style.includes('10b981') ||
          style.includes('16, 185, 129') ||
          style.includes('16,185,129');
        if (hit) {
          count += 1;
        }
      }
      return count;
    },

    setLibraryUserId(userId) {
      libraryUserId = userId;
    },

    getLibraryUserId() {
      return libraryUserId;
    },

    openScoreLibrary() {
      useEngineStore.getState().actions.setScoreLibraryOpen(true);
    },

    closeScoreLibrary() {
      useEngineStore.getState().actions.setScoreLibraryOpen(false);
    },

    getExpectedMidis() {
      return [...useEngineStore.getState().expectedMidiNotes];
    },

    getPhysicalKeyForMidi(midi) {
      const { scopeStartMidi, scopeTranspose } = useEngineStore.getState();
      const keyMap = getScopeKeyMap(scopeStartMidi, scopeTranspose);
      for (const [code, mapped] of Object.entries(keyMap)) {
        if (mapped === midi) {
          return code;
        }
      }
      return null;
    },

    getExpectedFingerKeyCodes() {
      const { script, currentStepIndex, twoHandKeyBindings } = useEngineStore.getState();
      const step = script?.[currentStepIndex];
      if (!step) {
        return [];
      }
      return step.notes.flatMap((note) => {
        if (note.finger === null) {
          return [];
        }
        const hand = note.playingHand ?? note.hand;
        const binding = twoHandKeyBindings[`${hand}:${note.finger}`];
        return binding ? [binding.code] : [];
      });
    },

    getAudioNoteOnCount() {
      return audioNoteOnCount;
    },

    getSoundingAudioMidis() {
      return [...soundingAudioMidis];
    },

    setTutorialOpen(open) {
      useEngineStore.getState().actions.setTutorialOpen(open);
    },

    setKeyBindingEditorOpen(open) {
      useEngineStore.getState().actions.setKeyBindingEditorOpen(open);
    },

    getBlockingOverlayCount() {
      return useEngineStore.getState().blockingOverlayCount;
    },

    isPracticeActive() {
      return useEngineStore.getState().isPracticeActive;
    },
  };

  window.__playrightE2E = harness;
}

if (import.meta.env.VITE_E2E === '1') {
  installE2EHarness();
}
