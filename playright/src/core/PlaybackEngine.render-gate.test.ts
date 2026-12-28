/**
 * Regression: pressing Play while OSMD is still rendering a large score.
 *
 * OSMD's render is synchronous and blocks the main thread for seconds, and
 * Tone's transport clock runs on main-thread timers. A transport started under
 * the render froze, then replayed every elapsed tick at once: each attack fired
 * with a past audio time and WebAudio started them together, so the opening was
 * silence followed by a multi-second burst. The catch-up resync never fired,
 * because a stall shorter than the buffered window never reaches it.
 *
 * play() now holds the transport start while sheetRenderPending, and an attack
 * callback that runs far past its audio time is dropped (once-per-stall warning)
 * rather than sounded late.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PlaybackScript, ScoreTiming } from '../types/index.ts';
import { PLAYBACK_STALL_DROP_SECONDS } from './playbackTiming.ts';

const transportScheduleOnce = vi.hoisted(() =>
  vi.fn<(callback: (time: number) => void, time: string | number) => number>(() => 1),
);
const transportStart = vi.hoisted(() => vi.fn());
const audioClock = vi.hoisted(() => ({ currentTime: 0 }));

vi.mock('tone', () => ({
  getTransport: () => ({
    PPQ: 480,
    bpm: { value: 120 },
    ticks: 0,
    start: transportStart,
    stop: vi.fn(),
    pause: vi.fn(),
    scheduleOnce: transportScheduleOnce,
    clear: vi.fn(),
    cancel: vi.fn(),
  }),
  getContext: () => audioClock,
  getDraw: () => ({ schedule: vi.fn() }),
}));

import { PlaybackEngine } from './PlaybackEngine.ts';
import { useEngineStore } from '../store/useEngineStore.ts';

const DPQ = 480;

function buildScript(): { script: PlaybackScript; scoreTiming: ScoreTiming } {
  const script: PlaybackScript = [];
  for (let beat = 0; beat < 16; beat += 1) {
    script.push({
      order: beat,
      onset: beat * DPQ,
      measureNumber: Math.floor(beat / 4) + 1,
      notes: [{ pitch: 'C4', midi: 60, hand: 'R', finger: 1, durationDivisions: DPQ }],
    });
  }
  return {
    script,
    scoreTiming: {
      divisionsPerQuarter: DPQ,
      tempoBpm: 120,
      tempoMap: [{ onset: 0, bpm: 120 }],
      totalTimelineDivisions: 16 * DPQ,
    },
  };
}

function setup(sheetRenderPending: boolean) {
  const { script, scoreTiming } = buildScript();
  useEngineStore.setState({
    script,
    scoreTiming,
    playMode: true,
    currentStepIndex: 0,
    playingMidiNotes: [],
    playingPlaybackNotes: [],
    isPlaybackActive: false,
    isPlaybackFinished: false,
    isPlaybackPaused: false,
    isPlaybackStartPending: false,
    sheetRenderPending,
    tempoFactor: 1,
  });
  const scheduleAttackRelease = vi.fn();
  const engine = new PlaybackEngine();
  engine.attachAudioEngine({
    warm: async () => {},
    init: async () => {},
    scheduleAttackRelease,
    noteOff: vi.fn(),
    releaseAll: vi.fn(),
  } as never);
  return { engine, scheduleAttackRelease };
}

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  transportScheduleOnce.mockClear();
  transportStart.mockClear();
  audioClock.currentTime = 0;
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('PlaybackEngine play() while the sheet is rendering', () => {
  it('holds the transport start until the first render completes', async () => {
    const { engine } = setup(true);
    const played = engine.play();
    await flush();

    expect(useEngineStore.getState().isPlaybackStartPending).toBe(true);
    expect(useEngineStore.getState().isPlaybackActive).toBe(false);
    expect(transportStart).not.toHaveBeenCalled();

    useEngineStore.getState().actions.setSheetRenderPending(false);
    await played;

    expect(useEngineStore.getState().isPlaybackStartPending).toBe(false);
    expect(useEngineStore.getState().isPlaybackActive).toBe(true);
    expect(transportStart).toHaveBeenCalledTimes(1);
  });

  it('starts at once when the sheet is already rendered', async () => {
    const { engine } = setup(false);
    await engine.play();

    expect(useEngineStore.getState().isPlaybackStartPending).toBe(false);
    expect(transportStart).toHaveBeenCalledTimes(1);
  });

  it('never starts a held Play that was cancelled', async () => {
    const { engine } = setup(true);
    const played = engine.play();
    await flush();

    engine.cancelPendingStart();
    await played;
    expect(useEngineStore.getState().isPlaybackStartPending).toBe(false);

    useEngineStore.getState().actions.setSheetRenderPending(false);
    await flush();
    expect(useEngineStore.getState().isPlaybackActive).toBe(false);
    expect(transportStart).not.toHaveBeenCalled();
  });

  it('drops a held Play when the score changes before the render completes', async () => {
    const { engine } = setup(true);
    const played = engine.play();
    await flush();

    useEngineStore.setState({ script: buildScript().script });
    await played;
    useEngineStore.getState().actions.setSheetRenderPending(false);
    await flush();

    expect(transportStart).not.toHaveBeenCalled();
    expect(useEngineStore.getState().isPlaybackStartPending).toBe(false);
  });
});

describe('PlaybackEngine stalled-clock backlog', () => {
  it('drops attacks delivered far past their audio time, warning once per stall', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { engine, scheduleAttackRelease } = setup(false);
    await engine.play();

    // Fire the scheduled attack/release callbacks as Tone's catch-up batch
    // would: the audio clock has moved on and `time` is `lateSeconds` behind.
    const scheduled = transportScheduleOnce.mock.calls.map(([callback]) => callback);
    const fire = (lateSeconds: number) => {
      scheduleAttackRelease.mockClear();
      audioClock.currentTime = 100;
      for (const callback of scheduled) {
        callback(100 - lateSeconds);
      }
      return scheduleAttackRelease.mock.calls.length;
    };

    expect(fire(PLAYBACK_STALL_DROP_SECONDS + 1)).toBe(0);
    const stallWarnings = () =>
      warn.mock.calls.filter((call) => String(call[0]).includes('transport clock stalled'));
    expect(stallWarnings()).toHaveLength(1);

    // On-time callbacks (Tone hands them `time` ~lookAhead in the future) sound.
    expect(fire(-0.1)).toBeGreaterThan(0);
    expect(stallWarnings()).toHaveLength(1);
  });
});
