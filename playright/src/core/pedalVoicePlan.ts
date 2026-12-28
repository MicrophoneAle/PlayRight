/**
 * Ahead-of-time sustain-pedal plan for play mode.
 *
 * A pedaled note rings until the pedal lifts or its own pitch is struck again,
 * decaying as the sample does. Only where that would sound more voices at once
 * than the budget are pedal-held notes let go early. The whole plan is a pure
 * function of the score, computed before playback, so every run is identical.
 */

/** A point on the playback timeline from which `bpm` applies. Quarters ascend. */
export interface TempoPoint {
  quarters: number;
  bpm: number;
}

export interface PedalVoice {
  attackQuarters: number;
  /** Where the key is let go. The plan never ends a voice before this. */
  keyReleaseQuarters: number;
  /** Where the pedal (or a re-strike) would end it. Equal to keyReleaseQuarters when not pedal-held. */
  ringEndQuarters: number;
}

/** Converts between playback quarters and seconds at the notated tempo. */
export class TempoClock {
  private readonly points: Array<TempoPoint & { seconds: number }> = [];

  constructor(points: TempoPoint[]) {
    let seconds = 0;
    points.forEach((point, index) => {
      if (index > 0) {
        const previous = points[index - 1];
        seconds += ((point.quarters - previous.quarters) * 60) / previous.bpm;
      }
      this.points.push({ ...point, seconds });
    });
  }

  private lastAtOrBefore(value: number, field: 'quarters' | 'seconds') {
    let low = 0;
    let high = this.points.length - 1;
    while (low < high) {
      const mid = (low + high + 1) >> 1;
      if (this.points[mid][field] <= value) {
        low = mid;
      } else {
        high = mid - 1;
      }
    }
    return this.points[low];
  }

  bpmAt(quarters: number): number {
    return this.lastAtOrBefore(quarters, 'quarters').bpm;
  }

  toSeconds(quarters: number): number {
    const point = this.lastAtOrBefore(quarters, 'quarters');
    return point.seconds + ((quarters - point.quarters) * 60) / point.bpm;
  }

  toQuarters(seconds: number): number {
    const point = this.lastAtOrBefore(seconds, 'seconds');
    return point.quarters + ((seconds - point.seconds) * point.bpm) / 60;
  }
}

/** Clears a budget release's tail before the attack it makes room for, despite tick rounding. */
const BUDGET_RELEASE_MARGIN_SECONDS = 0.01;

/**
 * End of each voice's sound in playback quarters, parallel to `voices`.
 *
 * At every attack that would push the sounding voices (release tails included)
 * past `budget`, the oldest pedal-held voices are released just early enough
 * for their tails to finish first: the oldest have decayed the furthest. A
 * voice whose key is still down, or only just released, is never touched, so a
 * passage whose written notes alone exceed the budget stays over it.
 */
export function planPedalVoiceEnds(
  voices: PedalVoice[],
  clock: TempoClock,
  budget: number,
  tailSeconds: number,
): number[] {
  const ends = voices.map((voice) => voice.ringEndQuarters);
  const timed = voices
    .map((voice, index) => ({
      index,
      held: voice.ringEndQuarters > voice.keyReleaseQuarters,
      attack: clock.toSeconds(voice.attackQuarters),
      keyRelease: clock.toSeconds(voice.keyReleaseQuarters),
      silentAt: clock.toSeconds(voice.ringEndQuarters) + tailSeconds,
    }))
    .sort((a, b) => a.attack - b.attack || a.index - b.index);

  // Sounding voices, oldest first.
  let sounding: typeof timed = [];
  let next = 0;
  while (next < timed.length) {
    const now = timed[next].attack;
    sounding = sounding.filter((voice) => voice.silentAt > now);
    while (next < timed.length && timed[next].attack === now) {
      sounding.push(timed[next]);
      next += 1;
    }

    let excess = sounding.length - budget;
    if (excess <= 0) {
      continue;
    }

    const releaseAt = now - tailSeconds - BUDGET_RELEASE_MARGIN_SECONDS;
    sounding = sounding.filter((voice) => {
      if (excess <= 0 || !voice.held || voice.keyRelease > releaseAt) {
        return true;
      }
      ends[voice.index] = clock.toQuarters(releaseAt);
      excess -= 1;
      return false;
    });
  }

  return ends;
}
