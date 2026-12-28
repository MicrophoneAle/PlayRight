import { useEffect, useLayoutEffect, useRef } from "react";
import {
  CursorType,
  OpenSheetMusicDisplay,
  unitInPixels,
  VexFlowMeasure,
} from "opensheetmusicdisplay";
import {
  buildPracticeVisualIndex,
  type PracticeScrollState,
  type PracticeVisualIndex,
  resolveStepIndexFromPointer,
  resetSheetMusicPlaybackVisualCache,
  syncSheetMusicPlaybackVisuals,
  syncSheetMusicPracticeVisuals,
} from "../core/sheetMusicPracticeSync.ts";
import type { GraphicalNote } from "opensheetmusicdisplay";
import { practiceEngine } from "../core/PracticeEngine.ts";
import { playbackEngine } from "../core/PlaybackEngine.ts";
import { fingeringProgramEngine } from "../core/FingeringProgramEngine.ts";
import { getDisplayEngineMode, getDisplayNotesForStep, getPlayablePracticeNotesForPosition, practicePositionFromGraceCursor, programActiveTarget, programStepExpectedMidis } from "../core/practiceSteps.ts";
import type { ScriptNote } from "../types/index.ts";
import { useEngineStore } from "../store/useEngineStore.ts";

interface SheetMusicDisplayProps {
  musicXml: string | null;
}

const OSMD_CURSOR_OPTIONS = {
  type: CursorType.CurrentArea,
  color: "#7c3aed",
  alpha: 0.2,
  follow: false,
} as const;

function screenDeltaToSvgUnits(svg: SVGSVGElement, deltaY: number): number {
  const ctm = svg.getScreenCTM();
  if (!ctm) {
    return deltaY;
  }

  const scaleY = Math.hypot(ctm.c, ctm.d);
  return scaleY > 0 ? deltaY / scaleY : deltaY;
}

function translateSvgElement(
  element: SVGGraphicsElement,
  deltaX: number,
  deltaY: number,
): void {
  const existing = element.getAttribute('transform') ?? '';
  const match = existing.match(
    /translate\(\s*([-\d.]+)(?:[,\s]+([-\d.]+))?\s*\)/,
  );

  if (match) {
    const x = parseFloat(match[1]);
    const y = parseFloat(match[2] ?? '0');
    const remainder = existing.replace(match[0], '').trim();
    const next = `translate(${x + deltaX}, ${y + deltaY})`;
    element.setAttribute(
      'transform',
      remainder ? `${next} ${remainder}` : next,
    );
    return;
  }

  element.setAttribute(
    'transform',
    `${existing} translate(${deltaX}, ${deltaY})`.trim(),
  );
}

/** Anchor measure numbers a fixed distance above the staff instead of the skyline. */
function normalizeMeasureNumberPositions(container: HTMLElement): void {
  const OFFSET_ABOVE_STAFF_PX = 10;
  const svg = container.querySelector('svg');
  if (!svg) {
    return;
  }

  const labels = container.querySelectorAll<SVGGraphicsElement>('.measure-number');
  const staves = [...container.querySelectorAll<SVGGraphicsElement>('.vf-stave')];

  if (labels.length === 0 || staves.length === 0) {
    return;
  }

  for (const label of labels) {
    const labelRect = label.getBoundingClientRect();
    if (labelRect.width === 0 && labelRect.height === 0) {
      continue;
    }

    const anchorX = labelRect.left + Math.min(labelRect.width * 0.2, 8);
    let topStaveTop = Infinity;

    for (const stave of staves) {
      const staveRect = stave.getBoundingClientRect();
      if (anchorX < staveRect.left - 4 || anchorX > staveRect.right + 4) {
        continue;
      }

      if (staveRect.top < topStaveTop) {
        topStaveTop = staveRect.top;
      }
    }

    if (!Number.isFinite(topStaveTop)) {
      continue;
    }

    const targetBottom = topStaveTop - OFFSET_ABOVE_STAFF_PX;
    const deltaScreenY = targetBottom - labelRect.bottom;

    if (Math.abs(deltaScreenY) < 0.5) {
      continue;
    }

    const deltaSvgY = screenDeltaToSvgUnits(svg, deltaScreenY);
    translateSvgElement(label, 0, deltaSvgY);
  }
}

let repeatBarlineLayoutPatched = false;

/**
 * OSMD places repeat-end SystemLines at `BorderRight - getLineWidth(...)`, and
 * its `formatVoices` ignores the width argument, so it always `formatToStave`s
 * to the full VF stave. Inflating end instruction width therefore cancels out.
 *
 * Wrap assigned `formatVoices` for measures that end with a line-repetition.
 * Temporarily shrink the stave while formatting so notes finish earlier, then
 * restore width so the system line still sits at the real measure end.
 */
function ensureRepeatEndNoteClearance(): void {
  if (repeatBarlineLayoutPatched) {
    return;
  }
  repeatBarlineLayoutPatched = true;

  type FormatVoicesFn = (width: number, parent: unknown) => void;
  type MeasureSlot = {
    endsWithLineRepetition(): boolean;
    getVFStave(): { getWidth(): number; setWidth(w: number): unknown };
    rules: { RepeatEndStartPadding: number };
    _playrightFormatVoices?: FormatVoicesFn | undefined;
  };

  Object.defineProperty(VexFlowMeasure.prototype, 'formatVoices', {
    configurable: true,
    enumerable: true,
    get(this: MeasureSlot) {
      return this._playrightFormatVoices;
    },
    set(this: MeasureSlot, fn: FormatVoicesFn | undefined) {
      if (typeof fn !== 'function') {
        this._playrightFormatVoices = fn;
        return;
      }
      this._playrightFormatVoices = (width: number, parent: unknown) => {
        if (!this.endsWithLineRepetition()) {
          return fn.call(this, width, parent);
        }
        const clearancePx = this.rules.RepeatEndStartPadding * unitInPixels;
        if (!(clearancePx > 0)) {
          return fn.call(this, width, parent);
        }
        const stave = this.getVFStave();
        const savedWidth = stave.getWidth();
        // Early formatMeasures passes can run before the stave has a real width.
        if (!(savedWidth > clearancePx + 1)) {
          return fn.call(this, width, parent);
        }
        stave.setWidth(savedWidth - clearancePx);
        try {
          return fn.call(this, width, parent);
        } finally {
          stave.setWidth(savedWidth);
        }
      };
    },
  });
}

function applyCompactSheetLayout(osmd: OpenSheetMusicDisplay): void {
  ensureRepeatEndNoteClearance();

  const rules = osmd.EngravingRules;
  rules.PageTopMargin = 6;
  rules.TitleTopDistance = 0;
  rules.SheetCopyrightMargin = 0;
  rules.SystemComposerDistance = 0;
  rules.SystemLyricistDistance = 0;
  rules.MeasureNumberLabelOffset = 2;

  // compacttight defaults MeasureRightMargin=0 and VoiceSpacing to (0.65, 2),
  // which packs the last beat (and staccato/accent glyphs) against barlines.
  // Nudge VoiceSpacing toward OSMD's non-tight defaults (0.85 / 3.0).
  rules.MeasureRightMargin = 1.0;
  rules.VoiceSpacingMultiplierVexflow = 0.78;
  rules.VoiceSpacingAddendVexflow = 2.75;
  // Format-time stave shrink before repeat-end (see patch above). The 2.0
  // default suits :||:, while 8 OSMD units (~80px) leave a clearly visible
  // note→dot buffer.
  rules.RepeatEndStartPadding = 8.0;
}

const SHEET_TOP_CLEARANCE_EXPANDED_PX = 16;
const SHEET_TOP_CLEARANCE_COLLAPSED_PX = 8;

function getSheetTopClearancePx(headerCollapsed: boolean): number {
  return headerCollapsed
    ? SHEET_TOP_CLEARANCE_COLLAPSED_PX
    : SHEET_TOP_CLEARANCE_EXPANDED_PX;
}

const SCORE_CONTENT_TOP_SELECTORS = [
  '.vf-stave',
  '.vf-notehead',
  '.vf-stem',
  '.vf-flag',
  '.vf-ledger-line',
  '.vf-beam',
  '.vf-tuplet',
  '.measure-number',
  'text',
].join(', ');

function getScoreContentTop(svg: SVGSVGElement): number {
  let top = Infinity;

  for (const element of svg.querySelectorAll<SVGGraphicsElement>(
    SCORE_CONTENT_TOP_SELECTORS,
  )) {
    if (element.closest('[id^="cursorImg-"]')) {
      continue;
    }

    const rect = element.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) {
      continue;
    }

    top = Math.min(top, rect.top);
  }

  if (!Number.isFinite(top)) {
    return svg.getBoundingClientRect().top;
  }

  return top;
}

/** Keep the topmost engraved content (stems, fingerings, measure numbers) inside view. */
function ensureSheetTopClearance(
  container: HTMLElement,
  headerCollapsed: boolean,
): void {
  const svg = container.querySelector('svg');
  if (!svg) {
    return;
  }

  svg.style.marginTop = '0';

  const containerTop = container.getBoundingClientRect().top;
  const contentTop = getScoreContentTop(svg);
  const gap = contentTop - containerTop;
  const clearancePx = getSheetTopClearancePx(headerCollapsed);

  svg.style.marginTop = `${clearancePx - gap}px`;
}

/**
 * Strip pedal markings from the display copy when OSMD cannot lay them out.
 * OSMD can throw while calculating pedal brackets that span certain measure
 * boundaries (calculateSinglePedal reading undefined staffEntries), which
 * half-completes rendering and leaves everything after the crash without
 * graphical notes. PlayRight does not use pedal markings in playback, so this
 * is a display-only fallback after a failed render, not the default path.
 */
function stripPedalDirections(xml: string): string {
  return xml.replace(/<direction\b[^>]*>[\s\S]*?<\/direction>/g, (block) =>
    block.includes('<pedal') ? '' : block,
  );
}

/** Merge MusicXML alternate fingerings into one label, e.g. 2 + alt 3 → "2 (3)". */
function prepareMusicXmlForDisplay(xml: string, stripPedals = false): string {
  const base = stripPedals ? stripPedalDirections(xml) : xml;
  return base.replace(
    /<technical>([\s\S]*?)<\/technical>/g,
    (block, inner) => {
      const fingeringPattern = /<fingering(\s[^>]*)?>([^<]*)<\/fingering>/g;
      const matches = [...inner.matchAll(fingeringPattern)];

      if (matches.length <= 1) {
        return block;
      }

      const primary =
        matches.find((match) => !match[1]?.includes('alternate="yes"')) ??
        matches[0];
      const alternates = matches.filter(
        (match) =>
          match !== primary && match[1]?.includes('alternate="yes"'),
      );

      if (alternates.length === 0) {
        return block;
      }

      const primaryValue = primary[2].trim();
      const alternateValues = alternates.map((match) => match[2].trim()).join(", ");
      return `<technical><fingering>${primaryValue} (${alternateValues})</fingering></technical>`;
    },
  );
}

export function SheetMusicDisplay({ musicXml }: SheetMusicDisplayProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const osmdRef = useRef<OpenSheetMusicDisplay | null>(null);
  const osmdReadyRef = useRef(false);
  const cursorsEnabledRef = useRef(false);
  const visualIndexRef = useRef<PracticeVisualIndex | null>(null);
  /** Hand-independent index for line scroll anchoring (always two-hand). */
  const scrollVisualIndexRef = useRef<PracticeVisualIndex | null>(null);
  const visualIndexGenerationRef = useRef(0);
  const highlightedNotesRef = useRef<GraphicalNote[]>([]);
  const cursorOffsetRef = useRef(-1);
  const lastRenderedSizeRef = useRef<{ width: number; height: number } | null>(null);
  /** A genuine container resize arrived mid-playback, so re-render once playback stops. */
  const pendingPlaybackResizeRef = useRef(false);
  /** Lets effects outside the OSMD-lifecycle effect trigger a render. */
  const safeRenderRef = useRef<((rebuildIndex: boolean) => void) | null>(null);
  const scrollStateRef = useRef<PracticeScrollState>({
    systemKey: null,
    lineScrollTop: null,
  });
  /** Pending rAF that coalesces playback visual syncs to one per frame. */
  const playbackSyncFrameRef = useRef<number | null>(null);
  /** When true, display XML strips pedal directions after an OSMD render crash. */
  const stripPedalsForDisplayRef = useRef(false);
  const sheetPointerStartRef = useRef<{
    x: number;
    y: number;
    noteStepIndex: number | null;
  } | null>(null);
  const script = useEngineStore((state) => state.script);
  const playMode = useEngineStore((state) => state.playMode);
  const engineMode = useEngineStore((state) => state.engineMode);
  const activeHand = useEngineStore((state) => state.activeHand);
  const currentStepIndex = useEngineStore((state) => state.currentStepIndex);
  const practiceGraceCursor = useEngineStore((state) => state.practiceGraceCursor);
  const expectedMidiNotes = useEngineStore((state) => state.expectedMidiNotes);
  const playingPlaybackNotes = useEngineStore((state) => state.playingPlaybackNotes);
  const isPlaybackActive = useEngineStore((state) => state.isPlaybackActive);
  const isPlaybackPaused = useEngineStore((state) => state.isPlaybackPaused);
  const currentPlaybackOrderIndex = useEngineStore(
    (state) => state.currentPlaybackOrderIndex,
  );
  const sheetScrollMode = useEngineStore((state) => state.sheetScrollMode);
  const fingeringMode = useEngineStore((state) => state.fingeringMode);
  const headerCollapsed = useEngineStore((state) => state.headerCollapsed);

  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!container || !osmdReadyRef.current) {
      return;
    }

    ensureSheetTopClearance(container, headerCollapsed);
  }, [headerCollapsed]);

  // This runs inside zustand subscribers and React effects, which in play
  // mode execute synchronously inside PlaybackEngine's Tone.js transport
  // callbacks (setStepIndex/setPlayingPlaybackNotes -> subscriber -> here).
  // It must NEVER throw, because an escaping exception propagates into Tone's
  // event-draining loop and permanently freezes step advancement. A failed
  // sync costs one skipped visual frame, and the next store change retries.
  //
  // During live playback the sync is COALESCED onto animation frames instead
  // of running synchronously. Dense bars fire dozens of press/release store
  // updates per second, and doing OSMD/DOM work (setColor, cursor moves,
  // layout reads for scroll) inside each transport callback starved Tone's
  // scheduling lookahead, causing the audible "piece suddenly slows down"
  // bug. One sync per frame reads the latest store state, so nothing is lost.
  const syncPracticeVisuals = () => {
    const state = useEngineStore.getState();
    if (state.playMode && state.isPlaybackActive && !state.isPlaybackPaused) {
      if (playbackSyncFrameRef.current !== null) {
        return;
      }
      playbackSyncFrameRef.current = requestAnimationFrame(() => {
        playbackSyncFrameRef.current = null;
        try {
          syncPracticeVisualsUnsafe();
        } catch (err) {
          console.warn('[SheetMusicDisplay] visual sync failed (frame skipped):', err);
        }
      });
      return;
    }

    if (playbackSyncFrameRef.current !== null) {
      cancelAnimationFrame(playbackSyncFrameRef.current);
      playbackSyncFrameRef.current = null;
    }

    try {
      syncPracticeVisualsUnsafe();
    } catch (err) {
      console.warn('[SheetMusicDisplay] visual sync failed (frame skipped):', err);
    }
  };

  const syncPracticeVisualsUnsafe = () => {
    const osmd = osmdRef.current;
    const container = containerRef.current;
    if (!osmd || !container || !osmdReadyRef.current) {
      return;
    }

    const state = useEngineStore.getState();
    const displayEngineMode = getDisplayEngineMode(
      state.playMode,
      state.engineMode,
    );

    if (state.playMode && state.isPlaybackActive) {
      // Include paused play-mode seeks: empty sounding notes still need the
      // per-pass cursor offset (repeat second passes) and step highlights.
      let activeNotes = state.playingPlaybackNotes;
      if (activeNotes.length === 0 && state.script) {
        const step = state.script[state.currentStepIndex];
        if (step) {
          const displayNotes = getDisplayNotesForStep(
            step,
            true,
            displayEngineMode,
            state.activeHand,
          );
          activeNotes = displayNotes.map((note, pressId) => ({
            pressId,
            stepIndex: state.currentStepIndex,
            midi: note.midi,
            hand: note.playingHand ?? note.hand,
          }));
        }
      }

      highlightedNotesRef.current = syncSheetMusicPlaybackVisuals(osmd, {
        visualIndex: visualIndexRef.current,
        scrollStepIndex: state.currentStepIndex,
        scrollPlaybackOrderIndex: state.currentPlaybackOrderIndex,
        activeNotes,
        container,
        highlightedNotes: highlightedNotesRef.current,
        cursorOffsetRef,
        scrollStateRef,
        scrollMode: state.sheetScrollMode,
        scrollVisualIndex: scrollVisualIndexRef.current,
        activeHand: state.activeHand,
        engineMode: displayEngineMode,
      });
      return;
    }

    const step = state.script?.[state.currentStepIndex];
    let practiceNotes: ScriptNote[] = [];
    if (
      state.isPracticeActive &&
      !state.playMode &&
      state.fingeringMode !== 'program' &&
      state.script
    ) {
      practiceNotes = getPlayablePracticeNotesForPosition(
        state.script,
        practicePositionFromGraceCursor(
          state.currentStepIndex,
          state.practiceGraceCursor,
        ),
        state.engineMode,
        state.activeHand,
      );
    } else if (step) {
      practiceNotes = getDisplayNotesForStep(
        step,
        state.playMode,
        state.engineMode,
        state.activeHand,
      );
    }

    // In program mode, mirror the keyboard and derive highlights from the current
    // step directly so the staff stays green even when store expectedMidiNotes is
    // stale.
    let expectedMidiNotes = state.expectedMidiNotes;
    // Program mode's capture target (grace or main) drives which glyph the
    // sheet highlights, reusing the same stepGraceGraphicalNotes lookup
    // practice mode uses. A grace target lights only its own glyph, and a
    // main target falls back to the step's main-glyph highlight below.
    let programGraceCursor: number | null = null;
    if (state.fingeringMode === 'program' && step) {
      practiceNotes = getDisplayNotesForStep(step, false, 'two-hand', state.activeHand);
      expectedMidiNotes = programStepExpectedMidis(step);
      const target = programActiveTarget(step, state.manualFingerings, state.programRefingerNoteIndex);
      programGraceCursor = target?.kind === 'grace' ? target.graceIndex : null;
    }

    highlightedNotesRef.current = syncSheetMusicPracticeVisuals(osmd, {
      stepIndex: state.currentStepIndex,
      graceCursor: state.fingeringMode === 'program' ? programGraceCursor : state.practiceGraceCursor,
      visualIndex: visualIndexRef.current,
      expectedMidiNotes,
      practiceNotes,
      container,
      highlightedNotes: highlightedNotesRef.current,
      cursorOffsetRef,
      scrollStateRef,
      scrollMode: state.sheetScrollMode,
      scrollVisualIndex: scrollVisualIndexRef.current,
      activeHand: state.activeHand,
      engineMode: displayEngineMode,
    });
  };

  const scheduleVisualIndexBuild = () => {
    const generation = visualIndexGenerationRef.current + 1;
    visualIndexGenerationRef.current = generation;
    cursorOffsetRef.current = -1;

    requestAnimationFrame(() => {
      if (generation !== visualIndexGenerationRef.current) {
        return;
      }

      const osmd = osmdRef.current;
      const state = useEngineStore.getState();
      if (!osmd || !osmdReadyRef.current || !state.script) {
        visualIndexRef.current = null;
        scrollVisualIndexRef.current = null;
        return;
      }

      try {
        const displayEngineMode = getDisplayEngineMode(
          state.playMode,
          state.engineMode,
        );
        visualIndexRef.current = buildPracticeVisualIndex(
          osmd,
          state.script,
          displayEngineMode,
          state.activeHand,
          state.playbackOrder,
        );
        scrollVisualIndexRef.current = buildPracticeVisualIndex(
          osmd,
          state.script,
          'two-hand',
          state.activeHand,
          state.playbackOrder,
        );

        if (generation !== visualIndexGenerationRef.current) {
          return;
        }

        syncPracticeVisuals();
      } catch (err) {
        console.error("[SheetMusicDisplay] Practice visual index build failed:", err);
        visualIndexRef.current = null;
        scrollVisualIndexRef.current = null;
      }
      releaseHeldPlaybackStart();
    });
  };

  /**
   * The first render and its visual index are the synchronous main-thread work
   * a held Play waits for (see sheetRenderPending). Called once that work is
   * done, and from every path that ends without it, so Play never waits forever.
   */
  const releaseHeldPlaybackStart = () => {
    if (useEngineStore.getState().sheetRenderPending) {
      useEngineStore.getState().actions.setSheetRenderPending(false);
    }
  };

  const resolveSheetStepAtPointer = (
    clientX: number,
    clientY: number,
    allowBoundingBoxFallback = true,
  ) => {
    try {
      return resolveStepIndexFromPointer(
        visualIndexRef.current,
        clientX,
        clientY,
        containerRef.current,
        { allowBoundingBoxFallback },
      );
    } catch (err) {
      // Stale GraphicalNote DOM references (post re-render) must not break
      // click handling, so treat this as "no note here" and let the index rebuild.
      console.warn('[SheetMusicDisplay] pointer step resolve failed:', err);
      return null;
    }
  };

  const handleSheetPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) {
      return;
    }

    const isProgram = useEngineStore.getState().fingeringMode === 'program';
    sheetPointerStartRef.current = {
      x: event.clientX,
      y: event.clientY,
      noteStepIndex: resolveSheetStepAtPointer(
        event.clientX,
        event.clientY,
        !isProgram,
      ),
    };
  };

  const clearSheetPointerStart = () => {
    sheetPointerStartRef.current = null;
  };

  const handleSheetPointerSeek = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) {
      return;
    }

    const start = sheetPointerStartRef.current;
    clearSheetPointerStart();
    if (!start) {
      return;
    }

    const dx = event.clientX - start.x;
    const dy = event.clientY - start.y;
    if (dx * dx + dy * dy > 100) {
      return;
    }

    const state = useEngineStore.getState();
    const isProgram = state.fingeringMode === 'program';
    const upStepIndex = resolveSheetStepAtPointer(
      event.clientX,
      event.clientY,
      !isProgram,
    );

    if (isProgram) {
      if (start.noteStepIndex === null || upStepIndex === null) {
        return;
      }
      if (upStepIndex !== start.noteStepIndex) {
        return;
      }

      scrollStateRef.current = { systemKey: null, lineScrollTop: null };
      fingeringProgramEngine.seekToStep(upStepIndex);
      return;
    }

    const stepIndex = upStepIndex ?? start.noteStepIndex;

    if (stepIndex === null) {
      return;
    }

    if (stepIndex === state.currentStepIndex) {
      return;
    }

    scrollStateRef.current = {
      systemKey: null,
      lineScrollTop: null,
      previousSystemKey: null,
      switchedAt: undefined,
    };
    resetSheetMusicPlaybackVisualCache();

    if (state.isPlaybackActive) {
      playbackEngine.seekToStep(stepIndex);
      return;
    }

    practiceEngine.seekToStep(stepIndex);
  };

  useEffect(() => {
    const container = containerRef.current;
    if (!container || !musicXml) {
      osmdReadyRef.current = false;
      cursorsEnabledRef.current = false;
      visualIndexRef.current = null;
      scrollVisualIndexRef.current = null;
      highlightedNotesRef.current = [];
      cursorOffsetRef.current = -1;
      lastRenderedSizeRef.current = null;
      pendingPlaybackResizeRef.current = false;
      scrollStateRef.current = { systemKey: null, lineScrollTop: null };
      return;
    }

    let cancelled = false;
    let resizeObserver: ResizeObserver | null = null;
    pendingPlaybackResizeRef.current = false;
    osmdReadyRef.current = false;
    cursorsEnabledRef.current = false;
    visualIndexRef.current = null;
    scrollVisualIndexRef.current = null;
    highlightedNotesRef.current = [];
    cursorOffsetRef.current = -1;
    lastRenderedSizeRef.current = null;
    scrollStateRef.current = { systemKey: null, lineScrollTop: null };
    visualIndexGenerationRef.current += 1;
    stripPedalsForDisplayRef.current = false;

    // autoResize is off so that this component's ResizeObserver is the ONLY
    // render authority. OSMD's internal window-resize handler re-renders
    // behind our back, replacing the SVG and orphaning every GraphicalNote
    // held by the visual index / highlight refs mid-playback, which was the
    // root of the "deferred DOM Node" freeze at the measure 8-9 fermata.
    const osmd = new OpenSheetMusicDisplay(container, {
      autoResize: false,
      backend: "svg",
      drawingParameters: "compacttight",
      drawTitle: false,
      fingeringPosition: "aboveorbelow",
      cursorsOptions: [OSMD_CURSOR_OPTIONS],
    });
    // EngravingRules + formatVoices wrap must be active before load/calculate.
    applyCompactSheetLayout(osmd);

    osmdRef.current = osmd;
    osmd.OnXMLRead = (xml) =>
      prepareMusicXmlForDisplay(xml, stripPedalsForDisplayRef.current);

    const completeAfterRender = (_rebuildIndex: boolean) => {
      osmdReadyRef.current = true;

      if (!cursorsEnabledRef.current) {
        osmd.enableOrDisableCursors(true);
        cursorsEnabledRef.current = true;
        osmd.render();
      }

      normalizeMeasureNumberPositions(container);
      ensureSheetTopClearance(
        container,
        useEngineStore.getState().headerCollapsed,
      );

      lastRenderedSizeRef.current = {
        width: container.clientWidth,
        height: container.clientHeight,
      };
      container.dataset.sheetRenderedWidth = String(container.clientWidth);
      container.dataset.sheetRenderedHeight = String(container.clientHeight);

      // osmd.render() rebuilds the SVG from scratch (setColor is attribute-only),
      // so every notehead is black again. Invalidate only the state that would
      // make the next incremental play-mode sync trust pre-render paint:
      // - highlightedNotesRef: orphaned GraphicalNotes; keeping them makes
      //   filter(!previouslyLit) skip recoloring held notes that still sound
      // - lastPlaybackVisualKey / lastPlaybackScrollKey: same content key would
      //   short-circuit the sync and never repaint
      // - scrollStateRef.lineScrollTop: pixel anchor from the old layout; systemKey
      //   can survive reflow (MusicSystem.Id), so same-line scroll would re-use a
      //   stale target
      // Do NOT reset-all/recolor-all here — play mode keeps incremental diffing;
      // we only force the next sync to treat the sheet as unlit.
      highlightedNotesRef.current = [];
      resetSheetMusicPlaybackVisualCache();
      scrollStateRef.current = { systemKey: null, lineScrollTop: null };

      // Always rebuild the visual index after render. Prior GraphicalNotes are
      // orphaned by the new SVG; syncing against them cannot recolor the live DOM
      // (paused resize used to skip rebuild and left highlights permanently black).
      scheduleVisualIndexBuild();
    };

    const attemptRender = (rebuildIndex: boolean) => {
      applyCompactSheetLayout(osmd);
      osmd.render();
      completeAfterRender(rebuildIndex);
    };

    const safeRender = (rebuildIndex: boolean) => {
      if (cancelled) {
        return;
      }
      if (container.clientWidth === 0) {
        // Nothing renders yet, so nothing can block a playback start. The
        // render that follows a real size arrives via the resize observer,
        // which defers itself while the transport is live.
        releaseHeldPlaybackStart();
        return;
      }

      try {
        attemptRender(rebuildIndex);
      } catch (err) {
        if (!stripPedalsForDisplayRef.current && musicXml) {
          console.warn(
            '[SheetMusicDisplay] OSMD render failed with pedal markings; retrying without pedals.',
            err,
          );
          stripPedalsForDisplayRef.current = true;
          void osmd
            .load(musicXml)
            .then(() => {
              if (cancelled) {
                return;
              }

              try {
                attemptRender(rebuildIndex);
              } catch (retryErr) {
                console.error('[SheetMusicDisplay] OSMD render failed:', retryErr);
                releaseHeldPlaybackStart();
              }
            })
            .catch((loadErr) => {
              console.error(
                '[SheetMusicDisplay] OSMD reload without pedals failed:',
                loadErr,
              );
              releaseHeldPlaybackStart();
            });
          return;
        }

        console.error('[SheetMusicDisplay] OSMD render failed:', err);
        releaseHeldPlaybackStart();
      }
    };

    safeRenderRef.current = safeRender;

    osmd
      .load(musicXml)
      .then(() => {
        if (cancelled) {
          return;
        }

        const RESIZE_EPSILON_PX = 1;

        resizeObserver = new ResizeObserver(() => {
          const width = container.clientWidth;
          const height = container.clientHeight;
          const lastRendered = lastRenderedSizeRef.current;
          const isSelfInducedResize =
            lastRendered !== null &&
            Math.abs(width - lastRendered.width) <= RESIZE_EPSILON_PX &&
            Math.abs(height - lastRendered.height) <= RESIZE_EPSILON_PX;

          const state = useEngineStore.getState();
          const playbackRunning =
            state.playMode && state.isPlaybackActive && !state.isPlaybackPaused;

          if (isSelfInducedResize) {
            // Our own render (osmd.render(), marginTop/measure-number
            // adjustments, scrollbar toggling) nudged the box back to the
            // size we just rendered at, which is not a genuine external
            // resize. Ignoring it breaks the render -> resize -> render loop.
            return;
          }

          if (playbackRunning) {
            // NEVER re-render while the transport is live. A render replaces
            // OSMD's SVG, orphaning every GraphicalNote the visual index and
            // highlight refs hold. The next sync then dies on stale deferred
            // DOM nodes and (before the engine callbacks were hardened) froze
            // step advancement permanently. The current layout's notes remain
            // valid at any container size, so highlights and scroll keep
            // working, and the reflow is deferred until playback pauses/stops.
            pendingPlaybackResizeRef.current = true;
            container.dataset.pendingPlaybackResize = 'true';
            syncPracticeVisuals();
            return;
          }

          safeRender(false);
        });
        resizeObserver.observe(container);
        container.dataset.pendingPlaybackResize = 'false';

        requestAnimationFrame(() => {
          requestAnimationFrame(() => {
            // The observer's initial callback usually did the first render
            // already, and a second at the same size is seconds of identical
            // work on large scores. This one covers the case where it did not
            // (it defers while the transport is live).
            if (lastRenderedSizeRef.current === null) {
              safeRender(true);
            }
          });
        });
      })
      .catch((err) => {
        if (!cancelled) {
          console.error("[SheetMusicDisplay] OSMD load failed:", err);
          releaseHeldPlaybackStart();
        }
      });

    return () => {
      cancelled = true;
      visualIndexGenerationRef.current += 1;
      osmdReadyRef.current = false;
      cursorsEnabledRef.current = false;
      visualIndexRef.current = null;
      scrollVisualIndexRef.current = null;
      highlightedNotesRef.current = [];
      cursorOffsetRef.current = -1;
      lastRenderedSizeRef.current = null;
      pendingPlaybackResizeRef.current = false;
      if (container) {
        container.dataset.pendingPlaybackResize = 'false';
        delete container.dataset.sheetRenderedWidth;
        delete container.dataset.sheetRenderedHeight;
      }
      safeRenderRef.current = null;
      scrollStateRef.current = { systemKey: null, lineScrollTop: null };
      if (playbackSyncFrameRef.current !== null) {
        cancelAnimationFrame(playbackSyncFrameRef.current);
        playbackSyncFrameRef.current = null;
      }
      resizeObserver?.disconnect();
      osmdRef.current = null;
      container.innerHTML = "";
    };
    // Keyed on `musicXml` only: this owns the full OSMD mount/teardown
    // lifecycle. Adding scheduleVisualIndexBuild/syncPracticeVisuals would
    // re-run it on every change of their identity, tearing down and remounting
    // the score and causing the highlight/scroll thrash e2e/sheet-sync.spec.ts
    // guards against.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [musicXml]);

  // Runs the reflow deferred from mid-playback. When a genuine container
  // resize arrived while the transport was live, the observer only flagged
  // it. Run the full render + index rebuild once playback pauses or stops.
  const playbackRunning = playMode && isPlaybackActive && !isPlaybackPaused;
  useEffect(() => {
    if (playbackRunning || !pendingPlaybackResizeRef.current) {
      return;
    }

    pendingPlaybackResizeRef.current = false;
    if (containerRef.current) {
      containerRef.current.dataset.pendingPlaybackResize = 'false';
    }
    safeRenderRef.current?.(true);
  }, [playbackRunning]);

  useEffect(() => {
    scheduleVisualIndexBuild();
    // Deliberately keyed on the mode/script inputs that invalidate the visual
    // index, not on scheduleVisualIndexBuild itself — including the callback
    // would rebuild the index on every render and thrash OSMD.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [engineMode, playMode, activeHand, fingeringMode, script]);

  useEffect(() => {
    scrollStateRef.current = { systemKey: null, lineScrollTop: null };
    resetSheetMusicPlaybackVisualCache();
  }, [activeHand, musicXml, script]);

  useEffect(() => {
    const state = useEngineStore.getState();
    if (state.playMode && state.isPlaybackActive && !state.isPlaybackPaused) {
      return;
    }
    syncPracticeVisuals();
    // Deliberately keyed on the practice/playback state that should move the
    // highlight, not on syncPracticeVisuals itself — including the callback
    // would re-sync on every render and cause highlight/scroll thrash.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    currentStepIndex,
    currentPlaybackOrderIndex,
    practiceGraceCursor,
    expectedMidiNotes,
    playingPlaybackNotes,
    playMode,
    isPlaybackActive,
    isPlaybackPaused,
    sheetScrollMode,
    fingeringMode,
  ]);

  useEffect(() => {
    return useEngineStore.subscribe((state, prevState) => {
      if (state.fingeringMode === 'program') {
        if (
          state.currentStepIndex !== prevState.currentStepIndex ||
          state.script !== prevState.script
        ) {
          syncPracticeVisuals();
        }
        return;
      }

      if (
        state.playMode &&
        state.isPlaybackActive &&
        !state.isPlaybackPaused &&
        (state.playingPlaybackNotes !== prevState.playingPlaybackNotes ||
          state.currentStepIndex !== prevState.currentStepIndex ||
          state.currentPlaybackOrderIndex !== prevState.currentPlaybackOrderIndex)
      ) {
        syncPracticeVisuals();
      }
    });
    // Mount-once store subscription: it reads fresh state from the callback on
    // every notification, so it never needs to re-subscribe. Adding
    // syncPracticeVisuals would tear down and rebuild the subscription on each
    // render and drop playback notifications mid-transport.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (!musicXml) {
    return null;
  }

  return (
    <div
      ref={containerRef}
      data-testid="sheet-music"
      onPointerDown={handleSheetPointerDown}
      onPointerUp={handleSheetPointerSeek}
      onPointerCancel={clearSheetPointerStart}
      className={`min-h-0 flex-1 w-full cursor-pointer overflow-auto rounded-lg bg-white px-4 pb-2 pt-0 [&_svg]:max-w-full [&_svg]:overflow-visible [&_[id^=cursorImg-]]:hidden [&_.measure-number>line]:hidden [&_.measure-number>path]:hidden`}
    />
  );
}
