import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AudioEngine } from './AudioEngine.ts';
import { PracticeEngine } from './PracticeEngine.ts';
import { countScoreablePracticePositions } from './practiceScoring.ts';
import type { Finger, PlaybackScript } from '../types/index.ts';
import { selectPracticeNeedsFingering, useEngineStore } from '../store/useEngineStore.ts';

/**
 * Audit #11: two-hand mode on a score with no fingerings (auto-fingering off,
 * none engraved). The walk used to stop on the step while expecting nothing, so
 * it could never complete and every press was scored wrong
 * (probe: expected [] active true wrong 5).
 */

function script(fingers: Array<[Finger | null, Finger | null]>): PlaybackScript {
  return fingers.map(([right, left], index) => ({
    order: index,
    onset: index * 480,
    measureNumber: 1,
    notes: [
      { pitch: 'C4', midi: 60 + index, hand: 'R' as const, finger: right },
      { pitch: 'C3', midi: 48 + index, hand: 'L' as const, finger: left },
    ],
  }));
}

const UNFINGERED = script([[null, null], [null, null]]);
const FINGERED = script([[1, 5], [2, 4]]);
const FIRST_STEP_ONLY_FINGERED = script([[1, 5], [null, null], [3, 3]]);

const state = () => useEngineStore.getState();
const counters = () => ({ correct: state().practiceCorrectNotes, wrong: state().practiceWrongNotes });

describe('two-hand practice on unfingered steps', () => {
  let engine: PracticeEngine;
  let audio: AudioEngine;

  beforeEach(() => {
    state().actions.clearScript();
    state().actions.resetPracticeScoring();
    useEngineStore.setState({
      engineMode: 'two-hand',
      fingeringMode: 'off',
      playMode: false,
      isPracticeActive: false,
      hasPracticeStarted: false,
      currentStepIndex: 0,
      activeHand: 'R',
      expectedMidiNotes: [],
      scoringEnabled: true,
    });
    engine = new PracticeEngine();
    engine.ensureStoreSubscription();
    audio = { noteOn: vi.fn(), noteOff: vi.fn() } as unknown as AudioEngine;
    engine.attachAudioEngine(audio);
  });

  const pressAllFingers = () => {
    for (const hand of ['R', 'L'] as const) {
      for (const finger of [1, 2, 3, 4, 5] as const) {
        engine.handleFingerPress({ hand, finger });
        engine.handleFingerRelease({ hand, finger });
      }
    }
  };

  it('probe case: holds with the notice, and no press is scored or sounded as wrong', () => {
    state().actions.loadScript(UNFINGERED, '<score/>', 'unfingered');
    engine.start();
    pressAllFingers();

    expect(state().isPracticeActive).toBe(true);
    expect(state().currentStepIndex).toBe(0);
    expect(state().expectedMidiNotes).toEqual([]);
    expect(counters()).toEqual({ correct: 0, wrong: 0 });
    expect(audio.noteOn).not.toHaveBeenCalled();
    expect(selectPracticeNeedsFingering(state())).toBe(true);
  });

  it('does not count unfingered steps as scoreable positions', () => {
    expect(countScoreablePracticePositions(UNFINGERED, 'two-hand', 'R')).toBe(0);
    expect(countScoreablePracticePositions(FIRST_STEP_ONLY_FINGERED, 'two-hand', 'R')).toBe(2);
    // One-hand mode matches by pitch, so fingers do not matter there.
    expect(countScoreablePracticePositions(UNFINGERED, 'one-hand', 'R')).toBe(2);
  });

  it('holds on the first unfingered step of a partly fingered score instead of skipping it', () => {
    state().actions.loadScript(FIRST_STEP_ONLY_FINGERED, '<score/>', 'partial');
    engine.start();
    expect(selectPracticeNeedsFingering(state())).toBe(false);

    engine.handleFingerPress({ hand: 'R', finger: 1 });
    engine.handleFingerPress({ hand: 'L', finger: 5 });
    expect(state().currentStepIndex).toBe(1);
    expect(counters()).toEqual({ correct: 2, wrong: 0 });

    pressAllFingers();
    expect(state().currentStepIndex).toBe(1);
    expect(selectPracticeNeedsFingering(state())).toBe(true);
    expect(counters()).toEqual({ correct: 2, wrong: 0 });
  });

  it('plays normally once the script gains fingerings (auto-fingering turned on)', () => {
    state().actions.loadScript(UNFINGERED, '<score/>', 'unfingered');
    engine.start();
    expect(selectPracticeNeedsFingering(state())).toBe(true);

    // setAutoFingering re-fingers the script; any script change reloads the step.
    state().actions.loadScript(FINGERED, '<score/>', 'unfingered');
    engine.start();

    expect(selectPracticeNeedsFingering(state())).toBe(false);
    expect([...state().expectedMidiNotes].sort()).toEqual([48, 60]);
    engine.handleFingerPress({ hand: 'R', finger: 1 });
    engine.handleFingerPress({ hand: 'L', finger: 5 });
    expect(state().currentStepIndex).toBe(1);
    expect(counters()).toEqual({ correct: 2, wrong: 0 });

    // A genuinely wrong finger on a fingered step is still wrong.
    engine.handleFingerPress({ hand: 'R', finger: 5 });
    expect(counters().wrong).toBe(1);
  });

  it('leaves one-hand practice on an unfingered score unaffected', () => {
    useEngineStore.setState({ engineMode: 'one-hand' });
    state().actions.loadScript(UNFINGERED, '<score/>', 'unfingered');
    engine.start();

    expect(selectPracticeNeedsFingering(state())).toBe(false);
    engine.handleNoteOn(60);
    expect(state().currentStepIndex).toBe(1);
    expect(counters()).toEqual({ correct: 1, wrong: 0 });
  });
});
