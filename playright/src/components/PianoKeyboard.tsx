import { useEffect, useMemo, useState } from 'react';
import { flushSync } from 'react-dom';
import { keyboardBelongsToFocusedControl } from '../core/focusedControlInput.ts';
import { useAuth } from '@clerk/react';
import {
  getLabelForKeyMapMidi,
  getScopeKeyMap,
  expectedMidisMissingPhysicalKey,
  expectedMidisOutsideDisplayScope,
  isMidiInDisplayScope,
  resolveNoteMidiFromKeyboard,
} from '../core/InputManager.ts';
import {
  buildTwoHandExpectedMidis,
  buildTwoHandExpectedMidisForPosition,
  buildTwoHandPhysicalKeysByMidi,
  buildTwoHandPhysicalKeysByMidiForPosition,
  buildTwoHandPhysicalKeysByMidiForProgram,
  buildTwoHandPhysicalKeysByMidiFromPlayback,
  buildTwoHandStepNotesByMidi,
  buildTwoHandStepNotesByMidiForPosition,
  buildTwoHandStepNotesByMidiForProgram,
  buildTwoHandStepNotesByMidiFromPlayback,
  practicePositionFromGraceCursor,
  buildProgramAssignedKeys,
  programActiveTarget,
  programAssignmentProgress,
  type TwoHandStepNoteInfo,
} from '../core/practiceSteps.ts';
import { getFingerMappingFromKeyboard } from '../core/twoHandMapping.ts';
import { selectInputBlocked, useEngineStore } from '../store/useEngineStore.ts';
import type { Finger, Hand, ScriptNote } from '../types/index.ts';
import { fingeringKey } from '../types/index.ts';

const START_MIDI = 21;
const END_MIDI = 108;
const FINGER_OPTIONS: Finger[] = [1, 2, 3, 4, 5];
const isBlackKey = (midi: number) => [1, 3, 6, 8, 10].includes(midi % 12);

interface SelectedStepNote {
  onset: number;
  hand: Hand;
  midi: number;
}

function shiftScope(direction: 'up' | 'down'): void {
  useEngineStore.getState().actions.nudgeScope(direction);
}

interface KeyLayout {
  midi: number;
  offsetIndex: number;
}

function isMidiActive(
  midi: number,
  keyMap: Record<string, number>,
  activePhysicalKeys: ReadonlySet<string>,
): boolean {
  return Object.entries(keyMap).some(
    ([code, mappedMidi]) => mappedMidi === midi && activePhysicalKeys.has(code),
  );
}

function twoHandFingerKey(hand: Hand, finger: Finger): string {
  return `${hand}:${finger}`;
}

function isTwoHandMidiHeld(
  midi: number,
  stepNotesByMidi: Map<number, TwoHandStepNoteInfo[]> | null,
  activeTwoHandFingers: ReadonlySet<string>,
): boolean {
  if (!stepNotesByMidi) {
    return false;
  }

  const notes = stepNotesByMidi.get(midi) ?? [];
  return notes.some(
    (note) =>
      note.finger !== null &&
      activeTwoHandFingers.has(twoHandFingerKey(note.hand, note.finger)),
  );
}

function formatTwoHandKeyLabel(physicalKey: string): string {
  if (physicalKey === '[') {
    return '[';
  }

  return physicalKey.toUpperCase();
}

function oneHandKeyLabelClass(onBlackKey: boolean): string {
  return `text-xs font-bold ${onBlackKey ? 'text-zinc-200' : 'text-zinc-800'}`;
}

function twoHandFingerLabelClass(
  source: ScriptNote['fingerSource'] | undefined,
  onBlackKey: boolean,
): string {
  if (source === 'predicted') {
    return `text-xs font-normal italic ${onBlackKey ? 'text-zinc-300' : 'text-zinc-600'}`;
  }

  if (source === 'manual') {
    return `text-xs font-bold ${onBlackKey ? 'text-violet-300' : 'text-violet-700'}`;
  }

  return oneHandKeyLabelClass(onBlackKey);
}

function getWhiteKeyClasses(
  inScope: boolean,
  isExpected: boolean,
  isActive: boolean,
  isSelected: boolean,
): string {
  // Deliberately NO transition. Keys previously carried
  // `transition-[transform,box-shadow,background-color] duration-75`. None of
  // those three can be promoted off the main thread, so each 75ms press or
  // release animation repainted the FULL VIEWPORT root layer once per frame.
  // In play mode (~20 press/release events per second) that held the root layer
  // painting ~49x/s for the entire piece and was the largest single render cost
  // outside OSMD's own sheet layer.
  //
  // Measured on a full unwelcome-school playthrough, removing it cut paint
  // events 78%, root-layer paint frequency 51% (49/s -> 24/s), Layerize 58%,
  // UpdateLayer 62%, style recalc 77%, and CSS animation events to zero.
  //
  // Narrowing to `transition-colors` is NOT sufficient and was measured too:
  // background-color is itself a paint property, so animating it kept the
  // per-frame repaint stream almost fully intact (root-layer paint frequency
  // unchanged at ~56/s). A physical piano key is instant anyway, so snapping
  // reads as more responsive rather than broken.
  const base = 'relative z-0 flex-1 border-r border-zinc-300 last:border-r-0';

  const selectedRing = isSelected ? ' ring-2 ring-inset ring-amber-400' : '';

  if (isActive && isExpected) {
    return `${base} translate-y-[3px] bg-emerald-300 shadow-[inset_0_3px_6px_rgba(5,150,105,0.45)] ring-2 ring-inset ring-emerald-500`;
  }
  if (isActive) {
    return `${base} translate-y-[3px] bg-zinc-300 shadow-inner`;
  }
  if (isExpected) {
    return `${base} bg-emerald-100 ring-2 ring-inset ring-emerald-400${selectedRing}`;
  }
  if (inScope) {
    return `${base} bg-violet-100`;
  }
  return `${base} bg-white`;
}

function getBlackKeyClasses(
  inScope: boolean,
  isExpected: boolean,
  isActive: boolean,
  isSelected: boolean,
): string {
  // No transition, for the reasons documented on getWhiteKeyClasses.
  const base = 'absolute z-10 rounded-b-sm shadow-md';

  const selectedRing = isSelected ? ' ring-2 ring-inset ring-amber-300' : '';

  if (isActive && isExpected) {
    return `${base} translate-y-[2px] bg-emerald-950 shadow-[inset_0_4px_8px_rgba(6,78,59,0.8)] ring-2 ring-inset ring-emerald-400`;
  }
  if (isActive) {
    return `${base} translate-y-[2px] bg-zinc-600 shadow-inner`;
  }
  if (isExpected) {
    return `${base} bg-emerald-800 ring-2 ring-inset ring-emerald-400${selectedRing}`;
  }
  if (inScope) {
    return `${base} bg-violet-900`;
  }
  return `${base} bg-zinc-900`;
}

function getKeyHighlightState(
  midi: number,
  options: {
    playMode: boolean;
    isPlaybackActive: boolean;
    isPracticeActive: boolean;
    isTwoHand: boolean;
    playingMidiCounts: Map<number, number>;
    expectedMidiSet: Set<number>;
    showStepKeyHighlight: boolean;
    isKeyInDisplayRange: (midi: number) => boolean;
    twoHandExpectedMidis: Set<number> | null;
    isPhysicallyActive: boolean;
  },
): { isExpected: boolean; isPressed: boolean } {
  const {
    playMode,
    isPlaybackActive,
    isTwoHand,
    playingMidiCounts,
    expectedMidiSet,
    showStepKeyHighlight,
    twoHandExpectedMidis,
    isPhysicallyActive,
  } = options;

  if (playMode && isPlaybackActive) {
    const isSounding = (playingMidiCounts.get(midi) ?? 0) > 0;
    return { isExpected: isSounding, isPressed: isSounding };
  }

  if (isTwoHand) {
    const isExpected = twoHandExpectedMidis?.has(midi) ?? false;
    return { isExpected, isPressed: isPhysicallyActive };
  }

  const isExpected = showStepKeyHighlight && expectedMidiSet.has(midi);

  return { isExpected, isPressed: isPhysicallyActive };
}

/**
 * The key-highlight listeners run in the bubble phase so the audio path always
 * attacks first. InputManager listens on window in the capture phase, and every
 * capture listener on window runs before any bubble listener, whatever order
 * they were registered in. These handlers flushSync a keyboard render (~5-10ms),
 * and they used to be capture listeners too, so that render ran in front of the
 * attack whenever this effect had registered before App's InputManager: on
 * every fresh load, until a mode switch or scope shift re-registered it behind.
 */
const KEY_HIGHLIGHT_LISTENER_PHASE = { capture: false } as const;

export function PianoKeyboard() {
  const scopeStartMidi = useEngineStore((state) => state.scopeStartMidi);
  const scopeTranspose = useEngineStore((state) => state.scopeTranspose);
  const expectedMidiNotes = useEngineStore((state) => state.expectedMidiNotes);
  const playingMidiNotes = useEngineStore((state) => state.playingMidiNotes);
  const isPracticeActive = useEngineStore((state) => state.isPracticeActive);
  const playMode = useEngineStore((state) => state.playMode);
  const playModeFingeringsVisible = useEngineStore(
    (state) => state.playModeFingeringsVisible,
  );
  const playingPlaybackNotes = useEngineStore((state) => state.playingPlaybackNotes);
  const isPlaybackActive = useEngineStore((state) => state.isPlaybackActive);
  const engineMode = useEngineStore((state) => state.engineMode);
  const fingeringMode = useEngineStore((state) => state.fingeringMode);
  const script = useEngineStore((state) => state.script);
  const currentStepIndex = useEngineStore((state) => state.currentStepIndex);
  const practiceGraceCursor = useEngineStore((state) => state.practiceGraceCursor);
  const twoHandKeyBindings = useEngineStore((state) => state.twoHandKeyBindings);
  const totalSteps = useEngineStore((state) => state.totalSteps);
  const manualFingerings = useEngineStore((state) => state.manualFingerings);
  const programRefingerNoteIndex = useEngineStore((state) => state.programRefingerNoteIndex);
  const setManualFinger = useEngineStore((state) => state.actions.setManualFinger);
  const clearManualFinger = useEngineStore(
    (state) => state.actions.clearManualFinger,
  );
  const { userId } = useAuth();
  const isTwoHandPractice = engineMode === 'two-hand' || fingeringMode !== 'off';
  const showPlayFingerings = playMode && playModeFingeringsVisible;
  const showFingeringHints = playMode ? showPlayFingerings : isTwoHandPractice;
  const isTwoHand = isTwoHandPractice;
  const isProgramMode = fingeringMode === 'program';
  const [activePhysicalKeys, setActivePhysicalKeys] = useState<Set<string>>(
    () => new Set(),
  );
  const [activeTwoHandFingers, setActiveTwoHandFingers] = useState<Set<string>>(
    () => new Set(),
  );
  const [selectedNote, setSelectedNote] = useState<SelectedStepNote | null>(
    null,
  );

  const keyMap = useMemo(
    () => getScopeKeyMap(scopeStartMidi, scopeTranspose),
    [scopeStartMidi, scopeTranspose],
  );

  const expectedMidiSet = useMemo(
    () => new Set(expectedMidiNotes),
    [expectedMidiNotes],
  );

  const playingMidiCounts = useMemo(() => {
    const counts = new Map<number, number>();
    for (const midi of playingMidiNotes) {
      counts.set(midi, (counts.get(midi) ?? 0) + 1);
    }
    return counts;
  }, [playingMidiNotes]);

  const showStepKeyHighlight =
    (!playMode && isPracticeActive) || (playMode && isPlaybackActive);

  const practiceSoundingActive =
    isPracticeActive && !playMode && !isProgramMode;

  const isKeyInDisplayRange = (midi: number) => {
    if (isTwoHand) {
      return false;
    }

    return isMidiInDisplayScope(midi, scopeStartMidi);
  };

  const programAssignedSet = useMemo(() => {
    if (!isProgramMode || !script || currentStepIndex < 0 || currentStepIndex >= script.length) {
      return new Set<string>();
    }

    return buildProgramAssignedKeys(script[currentStepIndex], manualFingerings);
  }, [isProgramMode, script, currentStepIndex, manualFingerings]);

  const programNextTarget = useMemo(() => {
    if (!isProgramMode || !script || currentStepIndex < 0 || currentStepIndex >= script.length) {
      return null;
    }

    const step = script[currentStepIndex];
    return programActiveTarget(step, manualFingerings, programRefingerNoteIndex);
  }, [isProgramMode, script, currentStepIndex, manualFingerings, programRefingerNoteIndex]);

  const programTargetMidiSet = useMemo(() => {
    return programNextTarget ? new Set([programNextTarget.note.midi]) : new Set<number>();
  }, [programNextTarget]);

  const inPositionAwarePractice =
    isPracticeActive && !playMode && !isProgramMode && script !== null;

  const twoHandExpectedMidis = useMemo(() => {
    if (!isTwoHand || !script) {
      return null;
    }

    if (inPositionAwarePractice) {
      return buildTwoHandExpectedMidisForPosition(
        script,
        practicePositionFromGraceCursor(currentStepIndex, practiceGraceCursor),
      );
    }

    return buildTwoHandExpectedMidis(script, currentStepIndex);
  }, [
    isTwoHand,
    script,
    inPositionAwarePractice,
    currentStepIndex,
    practiceGraceCursor,
  ]);

  const twoHandStepNotesByMidi = useMemo(() => {
    if (!showFingeringHints || !script) {
      return null;
    }

    if (showPlayFingerings) {
      return buildTwoHandStepNotesByMidiFromPlayback(
        script,
        playingPlaybackNotes,
        currentStepIndex,
      );
    }

    if (isProgramMode) {
      return buildTwoHandStepNotesByMidiForProgram(script, currentStepIndex);
    }

    if (inPositionAwarePractice) {
      if (playingPlaybackNotes.length > 0) {
        return buildTwoHandStepNotesByMidiFromPlayback(
          script,
          playingPlaybackNotes,
          currentStepIndex,
        );
      }

      return buildTwoHandStepNotesByMidiForPosition(
        script,
        practicePositionFromGraceCursor(currentStepIndex, practiceGraceCursor),
      );
    }

    return buildTwoHandStepNotesByMidi(script, currentStepIndex);
  }, [
    showFingeringHints,
    showPlayFingerings,
    isProgramMode,
    script,
    inPositionAwarePractice,
    currentStepIndex,
    practiceGraceCursor,
    playingPlaybackNotes,
  ]);

  const twoHandPhysicalKeysByMidi = useMemo(() => {
    if (!showFingeringHints || !script) {
      return null;
    }

    if (showPlayFingerings) {
      return buildTwoHandPhysicalKeysByMidiFromPlayback(
        script,
        playingPlaybackNotes,
        currentStepIndex,
        twoHandKeyBindings,
      );
    }

    if (isProgramMode) {
      return buildTwoHandPhysicalKeysByMidiForProgram(
        script,
        currentStepIndex,
        twoHandKeyBindings,
      );
    }

    if (inPositionAwarePractice) {
      if (playingPlaybackNotes.length > 0) {
        return buildTwoHandPhysicalKeysByMidiFromPlayback(
          script,
          playingPlaybackNotes,
          currentStepIndex,
          twoHandKeyBindings,
        );
      }

      return buildTwoHandPhysicalKeysByMidiForPosition(
        script,
        practicePositionFromGraceCursor(currentStepIndex, practiceGraceCursor),
        twoHandKeyBindings,
      );
    }

    return buildTwoHandPhysicalKeysByMidi(
      script,
      currentStepIndex,
      twoHandKeyBindings,
    );
  }, [
    showFingeringHints,
    showPlayFingerings,
    isProgramMode,
    script,
    inPositionAwarePractice,
    currentStepIndex,
    practiceGraceCursor,
    playingPlaybackNotes,
    twoHandKeyBindings,
  ]);

  const oneHandExpectedCoverage = useMemo(() => {
    if (isTwoHand || playMode || expectedMidiNotes.length === 0) {
      return { missingPhysicalKey: [] as number[], outsideDisplayScope: [] as number[] };
    }

    return {
      missingPhysicalKey: expectedMidisMissingPhysicalKey(
        expectedMidiNotes,
        scopeStartMidi,
        scopeTranspose,
      ),
      outsideDisplayScope: expectedMidisOutsideDisplayScope(
        expectedMidiNotes,
        scopeStartMidi,
      ),
    };
  }, [
    expectedMidiNotes,
    isTwoHand,
    playMode,
    scopeStartMidi,
    scopeTranspose,
  ]);

  const selectedHasManualOverride = useMemo(() => {
    if (!selectedNote) {
      return false;
    }

    return Object.prototype.hasOwnProperty.call(
      manualFingerings,
      fingeringKey(selectedNote.onset, selectedNote.hand, selectedNote.midi),
    );
  }, [manualFingerings, selectedNote]);

  const programProgress = useMemo(() => {
    if (!isProgramMode || !script || currentStepIndex < 0 || currentStepIndex >= script.length) {
      return null;
    }

    return programAssignmentProgress(script[currentStepIndex], manualFingerings);
  }, [isProgramMode, script, currentStepIndex, manualFingerings]);

  const mappedLabelForMidi = (midi: number, onBlackPianoKey: boolean) => {
    if (playMode || !isKeyInDisplayRange(midi)) {
      return undefined;
    }

    return isTwoHand
      ? twoHandPhysicalKeysByMidi?.get(midi)?.[0]
      : getLabelForKeyMapMidi(midi, onBlackPianoKey, keyMap);
  };

  const { whiteKeys, blackKeys } = useMemo(() => {
    const whiteKeys: KeyLayout[] = [];
    const blackKeys: KeyLayout[] = [];
    let whiteKeyCount = 0;

    for (let midi = START_MIDI; midi <= END_MIDI; midi += 1) {
      if (isBlackKey(midi)) {
        blackKeys.push({ midi, offsetIndex: whiteKeyCount });
      } else {
        whiteKeys.push({ midi, offsetIndex: whiteKeyCount });
        whiteKeyCount += 1;
      }
    }

    return { whiteKeys, blackKeys };
  }, []);

  // Clears the fingering-assignment selection when the step changes, so a
  // selection made on one step can never be applied to the next.
  //
  // Deliberately an effect, not derived state or a `key`. Deriving validity
  // (e.g. selectedNote.onset === script[currentStepIndex].onset) would make the
  // selection RESURRECT when the user navigates back to the same step, because
  // the underlying state was never destroyed - and destroying it is exactly the
  // intent. A `key` is not an option either: it would remount the whole
  // keyboard and drop held-key state (activePhysicalKeys/activeTwoHandFingers)
  // on every step advance.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setSelectedNote(null);
  }, [currentStepIndex]);

  // A modal opening releases every held key (InputManager), and keydowns are
  // ignored while it is open, so drop the held-key visuals to match. Keyups
  // during the modal then find nothing to remove.
  useEffect(
    () =>
      useEngineStore.subscribe((state, prevState) => {
        if (selectInputBlocked(state) && !selectInputBlocked(prevState)) {
          setActivePhysicalKeys(new Set());
          setActiveTwoHandFingers(new Set());
        }
      }),
    [],
  );

  useEffect(() => {
    if (isTwoHand) {
      const handleKeyDown = (event: KeyboardEvent) => {
        if (
          event.repeat ||
          selectInputBlocked(useEngineStore.getState()) ||
          keyboardBelongsToFocusedControl(event)
        ) {
          return;
        }

        const mapping = getFingerMappingFromKeyboard(
          event,
          useEngineStore.getState().twoHandKeyBindings,
        );
        if (mapping !== null) {
          flushSync(() => {
            setActiveTwoHandFingers((previous) => {
              const fingerKey = twoHandFingerKey(mapping.hand, mapping.finger);
              if (previous.has(fingerKey)) {
                return previous;
              }

              const next = new Set(previous);
              next.add(fingerKey);
              return next;
            });
          });
        }
      };

      const handleKeyUp = (event: KeyboardEvent) => {
        const mapping = getFingerMappingFromKeyboard(
          event,
          useEngineStore.getState().twoHandKeyBindings,
        );
        if (mapping === null) {
          return;
        }

        flushSync(() => {
          setActiveTwoHandFingers((previous) => {
            const fingerKey = twoHandFingerKey(mapping.hand, mapping.finger);
            if (!previous.has(fingerKey)) {
              return previous;
            }

            const next = new Set(previous);
            next.delete(fingerKey);
            return next;
          });
        });
      };

      // Bubble phase, never capture: see KEY_HIGHLIGHT_LISTENER_PHASE.
      window.addEventListener('keydown', handleKeyDown, KEY_HIGHLIGHT_LISTENER_PHASE);
      window.addEventListener('keyup', handleKeyUp, KEY_HIGHLIGHT_LISTENER_PHASE);

      return () => {
        window.removeEventListener('keydown', handleKeyDown, KEY_HIGHLIGHT_LISTENER_PHASE);
        window.removeEventListener('keyup', handleKeyUp, KEY_HIGHLIGHT_LISTENER_PHASE);
      };
    }

    // Leaving two-hand mode: drop any fingers still marked held, so re-entering
    // two-hand mode never starts with a stale held-finger highlight from keys
    // whose keyup landed in the other mode. activeTwoHandFingers is only read
    // under `isTwoHand` (see the key render paths), so this clears state that
    // is currently invisible - which is why it must destroy the state rather
    // than be derived: a derived `isTwoHand ? fingers : EMPTY` would leave the
    // stale set intact and show it again on re-entry.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setActiveTwoHandFingers(new Set());

    const handleKeyDown = (event: KeyboardEvent) => {
      // A focused control owns the key: arrows move a slider or select, not the scope.
      if (selectInputBlocked(useEngineStore.getState()) || keyboardBelongsToFocusedControl(event)) {
        return;
      }

      if (event.key === 'ArrowRight' || event.code === 'Digit2') {
        event.preventDefault();
        shiftScope('up');
        return;
      }

      if (event.key === 'ArrowLeft' || event.code === 'Digit1') {
        event.preventDefault();
        shiftScope('down');
        return;
      }

      if (event.key === 'ArrowUp' || event.code === 'Digit3') {
        event.preventDefault();
        useEngineStore.getState().actions.cycleShiftMode('up');
        return;
      }

      const midi = resolveNoteMidiFromKeyboard(event, keyMap);
      if (midi === undefined) {
        return;
      }

      const physicalCode =
        Object.entries(keyMap).find(([, mappedMidi]) => mappedMidi === midi)?.[0] ??
        event.code;

      flushSync(() => {
        setActivePhysicalKeys((previous) => {
          if (previous.has(physicalCode)) {
            return previous;
          }

          const next = new Set(previous);
          next.add(physicalCode);
          return next;
        });
      });
    };

    const handleKeyUp = (event: KeyboardEvent) => {
      const midi = resolveNoteMidiFromKeyboard(event, keyMap);
      const physicalCode =
        midi === undefined
          ? event.code
          : (Object.entries(keyMap).find(([, mappedMidi]) => mappedMidi === midi)?.[0] ??
            event.code);

      flushSync(() => {
        setActivePhysicalKeys((previous) => {
          if (!previous.has(physicalCode)) {
            return previous;
          }

          const next = new Set(previous);
          next.delete(physicalCode);
          return next;
        });
      });
    };

    // Bubble phase, never capture: see KEY_HIGHLIGHT_LISTENER_PHASE.
    window.addEventListener('keydown', handleKeyDown, KEY_HIGHLIGHT_LISTENER_PHASE);
    window.addEventListener('keyup', handleKeyUp, KEY_HIGHLIGHT_LISTENER_PHASE);

    return () => {
      window.removeEventListener('keydown', handleKeyDown, KEY_HIGHLIGHT_LISTENER_PHASE);
      window.removeEventListener('keyup', handleKeyUp, KEY_HIGHLIGHT_LISTENER_PHASE);
    };
  }, [isTwoHand, keyMap]);

  const handleTwoHandKeySelect = (midi: number, hand?: Hand) => {
    if (isProgramMode) {
      return;
    }

    const stepNotes = twoHandStepNotesByMidi?.get(midi);
    if (!stepNotes?.length) {
      return;
    }

    const step = script?.[currentStepIndex];
    if (!step) {
      return;
    }

    const note =
      hand !== undefined
        ? stepNotes.find((entry) => entry.hand === hand) ?? stepNotes[0]
        : stepNotes.length === 1
          ? stepNotes[0]
          : stepNotes[0];

    setSelectedNote({
      onset: step.onset,
      hand: note.hand,
      midi: note.midi,
    });
  };

  const handleAssignFinger = (finger: Finger) => {
    if (isProgramMode || !selectedNote) {
      return;
    }

    setManualFinger(selectedNote.onset, selectedNote.hand, selectedNote.midi, finger, userId);
  };

  const handleClearManualFinger = () => {
    if (!selectedNote) {
      return;
    }

    clearManualFinger(selectedNote.onset, selectedNote.hand, selectedNote.midi, userId);
  };

  const renderTwoHandHint = (midi: number, onBlack: boolean) => {
    const stepNotes = twoHandStepNotesByMidi?.get(midi) ?? [];
    const physicalKeys = twoHandPhysicalKeysByMidi?.get(midi) ?? [];

    if (stepNotes.length === 0) {
      return null;
    }

    return (
      <div className="absolute bottom-2 flex w-full flex-col items-center gap-px leading-none">
        {stepNotes.map((note, index) => {
          const showLabel = note.finger !== null || isProgramMode;
          if (!showLabel) {
            return null;
          }

          const step = script?.[currentStepIndex];
          const isProgramTarget = (() => {
            if (!isProgramMode || !step || !programNextTarget) {
              return false;
            }
            if (
              programNextTarget.note.midi !== midi ||
              note.hand !== programNextTarget.note.hand
            ) {
              return false;
            }
            if (programNextTarget.kind === 'grace') {
              return note.graceIndex === programNextTarget.graceIndex;
            }
            if (note.graceIndex !== undefined) {
              return false;
            }
            const noteKey = fingeringKey(
              step.onset,
              programNextTarget.note.hand,
              programNextTarget.note.midi,
            );
            return !programAssignedSet.has(noteKey);
          })();

          return (
            <button
              key={`${note.hand}:${note.graceIndex ?? 'main'}:${note.finger}:${index}`}
              type="button"
              onClick={(event) => {
                event.stopPropagation();
                handleTwoHandKeySelect(midi, note.hand);
              }}
              className={`rounded px-0.5 ${twoHandFingerLabelClass(note.fingerSource, onBlack)} ${
                selectedNote?.hand === note.hand && selectedNote?.midi === midi
                  ? 'ring-1 ring-violet-400'
                  : ''
              } ${isProgramTarget ? 'animate-pulse ring-2 ring-amber-400' : ''}`}
            >
              {note.graceIndex !== undefined ? 'g' : ''}
              {note.finger ?? (isProgramMode ? '•' : '?')}
            </button>
          );
        })}
        {physicalKeys.map((physicalKey) => (
          <span
            key={physicalKey}
            className={oneHandKeyLabelClass(onBlack)}
          >
            {formatTwoHandKeyLabel(physicalKey)}
          </span>
        ))}
      </div>
    );
  };

  const isNoteSelected = (midi: number, hand?: Hand) => {
    return (
      selectedNote !== null &&
      selectedNote.midi === midi &&
      script?.[currentStepIndex]?.onset === selectedNote.onset &&
      (hand === undefined || selectedNote.hand === hand)
    );
  };

  const highlightOptions = {
    playMode,
    isPlaybackActive,
    isPracticeActive,
    isTwoHand,
    playingMidiCounts,
    expectedMidiSet,
    showStepKeyHighlight,
    isKeyInDisplayRange,
    twoHandExpectedMidis,
  };

  const showOneHandCoverageNotice =
    !isTwoHand &&
    !playMode &&
    isPracticeActive &&
    (oneHandExpectedCoverage.outsideDisplayScope.length > 0 ||
      oneHandExpectedCoverage.missingPhysicalKey.length > 0);

  return (
    <div className="relative">
      {isProgramMode ? (
        <div
          className="mb-1 flex flex-wrap items-center justify-center gap-x-2 gap-y-0.5 rounded border border-amber-500/40 bg-amber-500/10 px-2 py-1 text-center text-[11px] text-amber-100"
          role="status"
        >
          Program step {currentStepIndex + 1} / {totalSteps}
          {programProgress ? (
            <span>
              LH {programProgress.assignedCounts.L}/{programProgress.needed.L} · RH{' '}
              {programProgress.assignedCounts.R}/{programProgress.needed.R}
            </span>
          ) : null}
          {programNextTarget ? (
            <span>
              Next: {programNextTarget.note.hand}{' '}
              {programNextTarget.kind === 'grace' ? '(grace) ' : ''}
              {programNextTarget.note.pitch ?? `MIDI ${programNextTarget.note.midi}`}
            </span>
          ) : null}
          {script && currentStepIndex + 1 < totalSteps ? (
            <span className="text-amber-200/70">
              Upcoming step {currentStepIndex + 2}
            </span>
          ) : null}
          <span className="text-amber-200/80">
            Assign each note in pitch order before advancing
          </span>
        </div>
      ) : null}
      {showOneHandCoverageNotice ? (
        <div
          className="mb-1 rounded border border-amber-500/40 bg-amber-500/10 px-2 py-1 text-center text-[11px] text-amber-200"
          role="status"
        >
          {oneHandExpectedCoverage.outsideDisplayScope.length > 0
            ? 'An expected note is outside the current scope window — use ← / → or 1 / 2 to shift.'
            : 'An expected note has no keyboard key in the current window — shift scope to reach it.'}
        </div>
      ) : null}
      {isTwoHand && !isProgramMode && selectedNote ? (
        <div
          className="absolute -top-10 left-1/2 z-20 flex -translate-x-1/2 items-center gap-1 rounded-md border border-zinc-700 bg-zinc-900 px-2 py-1 shadow-lg"
          onMouseDown={(event) => event.stopPropagation()}
        >
          <span className="mr-1 text-[10px] text-zinc-500">Finger</span>
          {FINGER_OPTIONS.map((finger) => (
            <button
              key={finger}
              type="button"
              onClick={() => handleAssignFinger(finger)}
              className="inline-flex h-6 w-6 items-center justify-center rounded border border-zinc-600 bg-zinc-800 text-xs font-medium text-zinc-200 transition-colors hover:border-violet-500 hover:bg-violet-600 hover:text-white"
            >
              {finger}
            </button>
          ))}
          {selectedHasManualOverride ? (
            <button
              type="button"
              onClick={handleClearManualFinger}
              className="ml-1 rounded border border-zinc-600 px-2 py-0.5 text-[10px] text-zinc-400 transition-colors hover:border-zinc-500 hover:text-zinc-200"
            >
              Clear
            </button>
          ) : null}
        </div>
      ) : null}

      <div
        className="relative flex h-32 w-full select-none overflow-hidden border-t border-zinc-800 shadow-2xl"
        aria-label="88-key piano keyboard"
      >
        {whiteKeys.map((key) => {
          const inScope = isKeyInDisplayRange(key.midi);
          const isPhysicallyActive =
            showPlayFingerings || practiceSoundingActive
              ? (playingMidiCounts.get(key.midi) ?? 0) > 0
              : isTwoHand
                ? isTwoHandMidiHeld(key.midi, twoHandStepNotesByMidi, activeTwoHandFingers)
                : isMidiActive(key.midi, keyMap, activePhysicalKeys);
          const { isExpected, isPressed } = getKeyHighlightState(key.midi, {
            ...highlightOptions,
            isPhysicallyActive,
          });
          const showScopeHighlight = !playMode && inScope;
          const mappedLetter = mappedLabelForMidi(key.midi, false);
          const isEditable =
            isTwoHand &&
            !showPlayFingerings &&
            (twoHandStepNotesByMidi?.has(key.midi) ?? false);
          const isSelected = isNoteSelected(key.midi);
          const isProgramTarget = isProgramMode && programTargetMidiSet.has(key.midi);

          return (
            <div
              key={key.midi}
              data-midi={key.midi}
              data-pressed={isPressed}
              role={isEditable ? 'button' : undefined}
              tabIndex={isEditable ? 0 : undefined}
              onClick={isEditable ? () => handleTwoHandKeySelect(key.midi) : undefined}
              onKeyDown={
                isEditable
                  ? (event) => {
                      if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault();
                        handleTwoHandKeySelect(key.midi);
                      }
                    }
                  : undefined
              }
              className={`${getWhiteKeyClasses(showScopeHighlight, isExpected, isPressed, isSelected)}${isEditable ? ' cursor-pointer' : ''}${isProgramTarget ? ' ring-2 ring-inset ring-amber-400' : ''}`}
            >
              {showFingeringHints ? renderTwoHandHint(key.midi, false) : null}
              {!showFingeringHints && mappedLetter ? (
                <span
                  className={`absolute bottom-2 w-full text-center ${oneHandKeyLabelClass(false)}`}
                >
                  {mappedLetter}
                </span>
              ) : null}
            </div>
          );
        })}
        {blackKeys.map((key) => {
          const inScope = isKeyInDisplayRange(key.midi);
          const isPhysicallyActive =
            showPlayFingerings || practiceSoundingActive
              ? (playingMidiCounts.get(key.midi) ?? 0) > 0
              : isTwoHand
                ? isTwoHandMidiHeld(key.midi, twoHandStepNotesByMidi, activeTwoHandFingers)
                : isMidiActive(key.midi, keyMap, activePhysicalKeys);
          const { isExpected, isPressed } = getKeyHighlightState(key.midi, {
            ...highlightOptions,
            isPhysicallyActive,
          });
          const showScopeHighlight = !playMode && inScope;
          const mappedLetter = mappedLabelForMidi(key.midi, true);
          const isEditable =
            isTwoHand &&
            !showPlayFingerings &&
            (twoHandStepNotesByMidi?.has(key.midi) ?? false);
          const isSelected = isNoteSelected(key.midi);
          const isProgramTarget = isProgramMode && programTargetMidiSet.has(key.midi);

          return (
            <div
              key={key.midi}
              data-midi={key.midi}
              data-pressed={isPressed}
              role={isEditable ? 'button' : undefined}
              tabIndex={isEditable ? 0 : undefined}
              onClick={isEditable ? () => handleTwoHandKeySelect(key.midi) : undefined}
              onKeyDown={
                isEditable
                  ? (event) => {
                      if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault();
                        handleTwoHandKeySelect(key.midi);
                      }
                    }
                  : undefined
              }
              className={`${getBlackKeyClasses(showScopeHighlight, isExpected, isPressed, isSelected)}${isEditable ? ' cursor-pointer' : ''}${isProgramTarget ? ' ring-2 ring-inset ring-amber-400' : ''}`}
              style={{
                left: `calc(${(key.offsetIndex / 52) * 100}%)`,
                transform: 'translateX(-50%)',
                width: 'calc(100% / 52 * 0.65)',
                height: '65%',
              }}
            >
              {showFingeringHints ? renderTwoHandHint(key.midi, true) : null}
              {!showFingeringHints && mappedLetter ? (
                <span
                  className={`absolute bottom-2 w-full text-center ${oneHandKeyLabelClass(true)}`}
                >
                  {mappedLetter}
                </span>
              ) : null}
            </div>
          );
        })}
      </div>
    </div>
  );
}
