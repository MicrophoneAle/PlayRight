import { describe, expect, it } from 'vitest';
import { planPedalVoiceEnds, TempoClock, type PedalVoice } from './pedalVoicePlan.ts';

/** 60 bpm: one quarter is one second. */
const clock = new TempoClock([{ quarters: 0, bpm: 60 }]);
const TAIL = 0.45;

const voice = (attack: number, keyRelease: number, ringEnd = keyRelease): PedalVoice => ({
  attackQuarters: attack,
  keyReleaseQuarters: keyRelease,
  ringEndQuarters: ringEnd,
});

/** Most voices sounding at any attack, tails included. */
function peak(voices: PedalVoice[], ends: number[]): number {
  return Math.max(
    ...voices.map(
      ({ attackQuarters: at }) =>
        voices.filter((v, i) => v.attackQuarters <= at && ends[i] + TAIL > at).length,
    ),
  );
}

describe('TempoClock', () => {
  it('converts across a tempo change and back', () => {
    const changing = new TempoClock([
      { quarters: 0, bpm: 60 },
      { quarters: 4, bpm: 120 },
    ]);
    expect(changing.toSeconds(6)).toBeCloseTo(5, 9);
    expect(changing.toQuarters(5)).toBeCloseTo(6, 9);
    expect(changing.bpmAt(3.9)).toBe(60);
    expect(changing.bpmAt(4)).toBe(120);
  });
});

describe('planPedalVoiceEnds', () => {
  it('rings every voice to its full end while within the budget', () => {
    const voices = [voice(0, 1, 16), voice(4, 5, 16), voice(8, 9, 16)];
    expect(planPedalVoiceEnds(voices, clock, 3, TAIL)).toEqual([16, 16, 16]);
  });

  it('releases only the oldest held voices, silent by the attack that needs the room', () => {
    const voices = [voice(0, 1, 16), voice(4, 5, 16), voice(8, 9, 16), voice(12, 13, 16)];
    const ends = planPedalVoiceEnds(voices, clock, 3, TAIL);

    expect(ends[0]).toBeGreaterThan(11.5);
    expect(ends[0] + TAIL).toBeLessThanOrEqual(12);
    expect(ends.slice(1)).toEqual([16, 16, 16]);
    expect(peak(voices, ends)).toBe(3);
  });

  it('never releases a key that is still down, even when that leaves the budget exceeded', () => {
    const voices = [voice(0, 14, 16), voice(1, 15), voice(2, 15), voice(3, 4, 16)];
    const ends = planPedalVoiceEnds(voices, clock, 2, TAIL);

    voices.forEach((v, i) => expect(ends[i]).toBeGreaterThanOrEqual(v.keyReleaseQuarters));
    expect(ends).toEqual([16, 15, 15, 16]);
  });

  it('keeps a dense pedaled run at the budget, deterministically', () => {
    const run = Array.from({ length: 128 }, (_, i) => voice(i / 8, (i + 1) / 8, 16));
    const ends = planPedalVoiceEnds(run, clock, 29, TAIL);

    expect(peak(run, ends)).toBe(29);
    expect(planPedalVoiceEnds(run, clock, 29, TAIL)).toEqual(ends);
    // Oldest go first, so the ends never run backwards.
    expect([...ends].sort((a, b) => a - b)).toEqual(ends);
  });
});
