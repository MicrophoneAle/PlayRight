import { describe, expect, it } from 'vitest';
import {
  buildNextSameMidiAttackOnsets,
  PLAYBACK_ARTICULATION_GAP_MIN_QUARTERS,
  pedalRingEndOnset,
  playbackDurationQuarterNotes,
} from './playbackTiming.ts';
import type { PedalSpan, PlaybackScript, ScriptNote } from '../types/index.ts';

const DPQ = 480;
const q = (quarters: number) => quarters * DPQ;
const span = (start: number, end: number): PedalSpan => ({
  startOnset: q(start),
  endOnset: q(end),
});

/** Quarter where a note attacked at `onsetQuarters` with resolved length `base` rings to, or null when unextended. */
function ringEnd(
  base: number,
  onsetQuarters: number,
  spans: PedalSpan[],
  nextSameMidiQuarters?: number,
): number | null {
  const end = pedalRingEndOnset(
    base,
    q(onsetQuarters),
    DPQ,
    spans,
    nextSameMidiQuarters === undefined ? undefined : q(nextSameMidiQuarters),
  );
  return end === null ? null : end / DPQ;
}

describe('pedalRingEndOnset', () => {
  const longPedal = [span(0, 16)];

  it('leaves a note alone when the pedal is up at its release', () => {
    expect(ringEnd(0.95, 0, [])).toBeNull();
    expect(ringEnd(0.95, 4, [span(0, 2)])).toBeNull();
  });

  it('rings to the lift however short the note and however far off the lift is', () => {
    expect(ringEnd(playbackDurationQuarterNotes(1), 0, longPedal)).toBe(16);
    expect(ringEnd(playbackDurationQuarterNotes(0.25), 0, longPedal)).toBe(16);
  });

  it('gives no extension to a key released exactly at a lift or change', () => {
    expect(ringEnd(1, 0, [span(0, 1), span(1, 4)])).toBeNull();
  });

  it('is decided by the pedal at the release, not at the attack', () => {
    expect(ringEnd(1.5, 0, [span(0, 1), span(1, 4)])).toBe(4);
  });

  it('stops short of the next same-pitch attack, so re-strikes stay separate', () => {
    expect(ringEnd(0.95, 0, longPedal, 1)).toBeCloseTo(1 - PLAYBACK_ARTICULATION_GAP_MIN_QUARTERS, 9);
  });

  it('never ends a note before its unpedaled release', () => {
    expect(ringEnd(1, 0, longPedal, 1)).toBeNull();
    expect(ringEnd(3, 0, longPedal, 2)).toBeNull();
  });

  it('extends articulated notes to the same lift', () => {
    for (const options of [
      { hasStaccato: true },
      { hasStaccatissimo: true },
      { hasMarcato: true },
      { hasDetachedLegato: true },
      { hasTenuto: true },
      { hasSlurLegatoNext: true },
    ]) {
      expect(ringEnd(playbackDurationQuarterNotes(1, false, options), 0, longPedal)).toBe(16);
    }
  });
});

describe('buildNextSameMidiAttackOnsets', () => {
  const note = (midi: number, hand: 'L' | 'R', extra: Partial<ScriptNote> = {}): ScriptNote =>
    ({ midi, hand, pitch: '', finger: null, durationDivisions: DPQ, ...extra }) as ScriptNote;
  const step = (index: number, notes: ScriptNote[], graceMidis: number[] = []) => ({
    order: index,
    onset: q(index),
    measureNumber: 1,
    notes,
    ...(graceMidis.length > 0
      ? { graceBefore: graceMidis.map((midi) => ({ midi, hand: 'R' as const, pitch: '' })) }
      : {}),
  });

  it('finds the next attack in either hand, skipping tie continuations, and counts graces early', () => {
    const script = [
      step(0, [note(60, 'R', { tiedToNext: true }), note(48, 'L')]),
      step(1, [note(60, 'R')]), // tie continuation of step 0's C4: not an attack
      step(2, [note(60, 'L')]), // same pitch, other hand
      step(3, [note(64, 'R')], [48]), // grace on the bass pitch
    ] as unknown as PlaybackScript;

    const next = buildNextSameMidiAttackOnsets(script, DPQ, 1 / 8);
    expect(next.get('0:R:60')).toBe(q(2));
    expect(next.get('1:R:60')).toBe(q(2));
    expect(next.get('0:L:48')).toBe(q(3) - q(1 / 8));
    expect(next.has('2:L:60')).toBe(false);
  });
});
