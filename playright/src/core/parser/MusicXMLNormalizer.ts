import type { PedalSpan } from '../../types/index.ts';
import {
  accidentalAlterFromText,
  formatPitch,
  getMidiNumber,
  INVALID_MIDI,
  isPlayablePitchStep,
  isValidPianoMidi,
  keyAlterForStep,
  PIANO_MIDI_MAX,
  PIANO_MIDI_MIN,
} from './pitch.ts';

export type GraceStealTime = 'previous' | 'following';

export interface NormalizedNote {
  type: 'note';
  step: string;
  octave: number;
  alter: number;
  duration: number;
  staff: number;
  voice: number;
  fingering: number;
  isRest: boolean;
  isGrace: boolean;
  graceSlash: boolean;
  graceStealTime: GraceStealTime | undefined;
  graceType: string | undefined;
  isTieStart: boolean;
  isTieStop: boolean;
  isChord: boolean;
  isCue: boolean;
  isUnpitched: boolean;
  isMeasureRest: boolean;
  /** `print-object="no"`: an invisible filler (often a rest padding out a voice), not engraved music. */
  isHidden: boolean;
  hasPlayablePitch: boolean;
  timeBeats: number;
  timeBeatType: number;
  divisionsAtNote: number;
  measureNumber: number;
  hasFermata: boolean;
  hasStaccato: boolean;
  hasStaccatissimo: boolean;
  hasAccent: boolean;
  hasMarcato: boolean;
  hasTenuto: boolean;
  hasDetachedLegato: boolean;
  /** Slur `number` attributes (default 1) for `<slur type="start">` tags on this note. */
  slurStarts: number[];
  /** Slur `number` attributes (default 1) for `<slur type="stop">` tags on this note. */
  slurStops: number[];
  partIndex: number;
  partCount: number;
}

export interface NormalizedControl {
  type: 'backup' | 'forward';
  duration: number;
  divisionsAtNote: number;
  measureNumber: number;
}

export type NormalizedElement = NormalizedNote | NormalizedControl;

interface MeasureContext {
  fifths: number;
  beats: number;
  beatType: number;
  divisions: number;
  measureNumber: number;
  activeAccidentals: Map<string, number>;
  warnings: string[];
  partIndex: number;
  partCount: number;
}

export interface NormalizeResult {
  partElements: NormalizedElement[][];
  warnings: string[];
}

const DEFAULT_BEATS = 4;
const DEFAULT_BEAT_TYPE = 4;
const DEFAULT_DIVISIONS = 1;

type RawRecord = Record<string, unknown>;

function asArray<T>(value: T | T[] | null | undefined): T[] {
  if (value == null) {
    return [];
  }

  return Array.isArray(value) ? value : [value];
}

function toNumber(value: unknown, fallback: number): number {
  if (typeof value === 'number' && !Number.isNaN(value)) {
    return value;
  }

  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value);
    if (!Number.isNaN(parsed)) {
      return parsed;
    }
  }

  return fallback;
}

function toString(value: unknown, fallback: string): string {
  if (typeof value === 'string') {
    return value;
  }

  if (value != null) {
    return String(value);
  }

  return fallback;
}

function isRecord(value: unknown): value is RawRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readOrderedText(nodes: unknown): unknown {
  if (!Array.isArray(nodes) || nodes.length === 0) {
    return undefined;
  }

  const first = nodes[0];
  if (isRecord(first) && '#text' in first) {
    return first['#text'];
  }

  return undefined;
}

function readTieTypesFromWrapper(child: RawRecord, tag: 'tie' | 'tied'): string[] {
  const types: string[] = [];
  const value = child[tag];

  if (Array.isArray(value)) {
    for (const entry of value) {
      if (!isRecord(entry)) {
        continue;
      }

      const attrs = isRecord(entry[':@']) ? entry[':@'] : {};
      const type = attrs['@_type'];
      if (typeof type === 'string') {
        types.push(type);
      }
    }
  }

  const wrapperAttrs = isRecord(child[':@']) ? child[':@'] : {};
  const wrapperType = wrapperAttrs['@_type'];
  if (typeof wrapperType === 'string') {
    types.push(wrapperType);
  }

  return types;
}

function readWrapperBooleanAttr(child: RawRecord, attr: string): boolean {
  const attrs = isRecord(child[':@']) ? child[':@'] : {};
  const value = attrs[`@_${attr}`];
  return value === true || value === 'yes';
}

function orderedChildrenToRecord(children: unknown[]): RawRecord {
  const record: RawRecord = {};

  for (const child of children) {
    if (!isRecord(child)) {
      continue;
    }

    const tag = Object.keys(child).find((key) => key !== ':@');
    if (!tag) {
      continue;
    }

    const value = child[tag];

    if (tag === 'chord') {
      record.chord = true;
      continue;
    }

    if (tag === 'grace') {
      record.grace = true;
      if (readWrapperBooleanAttr(child, 'slash')) {
        record.graceSlash = true;
      }
      if (readWrapperBooleanAttr(child, 'steal-time-previous')) {
        record.graceStealTimePrevious = true;
      }
      if (readWrapperBooleanAttr(child, 'steal-time-following')) {
        record.graceStealTimeFollowing = true;
      }
      continue;
    }

    if (tag === 'cue') {
      record.cue = true;
      continue;
    }

    if (tag === 'rest') {
      record.rest = true;
      if (readWrapperBooleanAttr(child, 'measure')) {
        record.restMeasureYes = true;
      }
      continue;
    }

    if (tag === 'unpitched') {
      record.unpitched = true;
      continue;
    }

    if (tag === 'pitch' && Array.isArray(value)) {
      const pitch: RawRecord = {};
      for (const pitchChild of value) {
        if (!isRecord(pitchChild)) {
          continue;
        }

        const pitchTag = Object.keys(pitchChild).find((key) => key !== ':@');
        if (pitchTag === 'step' || pitchTag === 'octave' || pitchTag === 'alter') {
          pitch[pitchTag] = readOrderedText(pitchChild[pitchTag]);
        }
      }
      record.pitch = pitch;
      continue;
    }

    if (tag === 'notations' && Array.isArray(value)) {
      record.notations = orderedNotationsToRecord(value);
      continue;
    }

    if (tag === 'tie') {
      const tieTypes = readTieTypesFromWrapper(child, 'tie');
      if (tieTypes.length > 0) {
        record.tie = tieTypes.map((type) => ({ '@_type': type }));
      }
      continue;
    }

    if (tag === 'accidental') {
      record.accidental = readOrderedText(value);
      continue;
    }

    record[tag] = readOrderedText(value);
  }

  return record;
}

function orderedNotationsToRecord(notationChildren: unknown[]): RawRecord {
  const record: RawRecord = {};
  const tied: RawRecord[] = [];
  const slurStarts: number[] = [];
  const slurStops: number[] = [];

  for (const child of notationChildren) {
    if (!isRecord(child)) {
      continue;
    }

    const tag = Object.keys(child).find((key) => key !== ':@');

    if (tag === 'tied') {
      for (const type of readTieTypesFromWrapper(child, 'tied')) {
        tied.push({ '@_type': type });
      }
      continue;
    }

    if (tag === 'slur') {
      const attrs = isRecord(child[':@']) ? child[':@'] : {};
      const slurType = attrs['@_type'];
      const slurNumber = toNumber(attrs['@_number'], 1);
      if (slurType === 'start') {
        slurStarts.push(slurNumber);
      } else if (slurType === 'stop') {
        slurStops.push(slurNumber);
      }
      // type="continue" is not membership-defining (start/stop alone bound a
      // slur's range). No bundled fixture uses it, confirmed by inspection.
      continue;
    }

    if (tag === 'fermata') {
      record.fermata = true;
      continue;
    }

    if (tag === 'articulations' && Array.isArray(child.articulations)) {
      const articulations: RawRecord = {};

      for (const articulationChild of child.articulations) {
        if (!isRecord(articulationChild)) {
          continue;
        }

        const articulationTag = Object.keys(articulationChild).find(
          (key) => key !== ':@',
        );

        if (
          articulationTag === 'staccato' ||
          articulationTag === 'staccatissimo' ||
          articulationTag === 'accent' ||
          articulationTag === 'strong-accent' ||
          articulationTag === 'tenuto' ||
          articulationTag === 'detached-legato'
        ) {
          articulations[articulationTag] = true;
        }
      }

      if (Object.keys(articulations).length > 0) {
        record.articulations = articulations;
      }

      continue;
    }

    if (tag !== 'technical' || !Array.isArray(child.technical)) {
      continue;
    }

    const technical: RawRecord = {};
    for (const technicalChild of child.technical) {
      if (!isRecord(technicalChild) || !Array.isArray(technicalChild.fingering)) {
        continue;
      }

      technical.fingering = readOrderedText(technicalChild.fingering);
    }

    record.technical = technical;
  }

  if (tied.length > 0) {
    record.tied = tied;
  }
  if (slurStarts.length > 0) {
    record.slurStarts = slurStarts;
  }
  if (slurStops.length > 0) {
    record.slurStops = slurStops;
  }

  return record;
}

function extractFingering(note: RawRecord): number {
  const notations = note.notations;
  if (!isRecord(notations)) {
    return 0;
  }

  const technical = notations.technical;
  if (!isRecord(technical)) {
    return 0;
  }

  const fingering = technical.fingering;
  const primary =
    Array.isArray(fingering) ? fingering[0] : fingering;

  return toNumber(primary, 0);
}

function getTieTypes(note: RawRecord): string[] {
  const types: string[] = [];

  for (const entry of asArray(note.tie)) {
    if (isRecord(entry) && typeof entry['@_type'] === 'string') {
      types.push(entry['@_type']);
    }
  }

  const notations = note.notations;
  if (isRecord(notations)) {
    for (const entry of asArray(notations.tied)) {
      if (isRecord(entry) && typeof entry['@_type'] === 'string') {
        types.push(entry['@_type']);
      }
    }
  }

  return types;
}

function hasTieStop(note: RawRecord): boolean {
  return getTieTypes(note).includes('stop');
}

function hasTieStart(note: RawRecord): boolean {
  return getTieTypes(note).includes('start');
}

function hasFermataNotation(note: RawRecord): boolean {
  const notations = note.notations;
  if (!isRecord(notations)) {
    return false;
  }

  return notations.fermata != null;
}

function getArticulationsRecord(note: RawRecord): RawRecord | null {
  const notations = note.notations;
  if (!isRecord(notations)) {
    return null;
  }

  const articulations = notations.articulations;
  return isRecord(articulations) ? articulations : null;
}

function hasStaccatoNotation(note: RawRecord): boolean {
  return getArticulationsRecord(note)?.staccato != null;
}

function hasStaccatissimoNotation(note: RawRecord): boolean {
  return getArticulationsRecord(note)?.staccatissimo != null;
}

function hasAccentNotation(note: RawRecord): boolean {
  return getArticulationsRecord(note)?.accent != null;
}

function hasMarcatoNotation(note: RawRecord): boolean {
  return getArticulationsRecord(note)?.['strong-accent'] != null;
}

function hasTenutoNotation(note: RawRecord): boolean {
  return getArticulationsRecord(note)?.tenuto != null;
}

function hasDetachedLegatoNotation(note: RawRecord): boolean {
  return getArticulationsRecord(note)?.['detached-legato'] != null;
}

function extractSlurNumbers(note: RawRecord, key: 'slurStarts' | 'slurStops'): number[] {
  const notations = note.notations;
  if (!isRecord(notations)) {
    return [];
  }

  const value = notations[key];
  return Array.isArray(value)
    ? value.filter((entry): entry is number => typeof entry === 'number')
    : [];
}

function extractGraceStealTime(note: RawRecord): GraceStealTime | undefined {
  if (note.graceStealTimePrevious === true) {
    return 'previous';
  }

  if (note.graceStealTimeFollowing === true) {
    return 'following';
  }

  return undefined;
}

function extractGraceType(note: RawRecord): string | undefined {
  if (note.type == null) {
    return undefined;
  }

  const type = toString(note.type, '').trim();
  return type.length > 0 ? type : undefined;
}

function extractTimeSignature(
  attributesChildren: unknown[],
): { beats: number; beatType: number } | null {
  for (const child of attributesChildren) {
    if (!isRecord(child)) {
      continue;
    }

    const tag = Object.keys(child).find((key) => key !== ':@');
    if (tag !== 'time' || !Array.isArray(child.time)) {
      continue;
    }

    let beats: number | null = null;
    let beatType: number | null = null;

    for (const timeChild of child.time) {
      if (!isRecord(timeChild)) {
        continue;
      }

      const timeTag = Object.keys(timeChild).find((key) => key !== ':@');
      if (timeTag === 'beats') {
        beats = toNumber(readOrderedText(timeChild.beats), DEFAULT_BEATS);
      } else if (timeTag === 'beat-type') {
        beatType = toNumber(readOrderedText(timeChild['beat-type']), DEFAULT_BEAT_TYPE);
      }
    }

    if (beats !== null && beatType !== null && beatType > 0) {
      return { beats, beatType };
    }
  }

  return null;
}

function extractKeyFifths(attributesChildren: unknown[]): number | null {
  for (const child of attributesChildren) {
    if (!isRecord(child)) {
      continue;
    }

    const tag = Object.keys(child).find((key) => key !== ':@');
    if (tag !== 'key' || !Array.isArray(child.key)) {
      continue;
    }

    for (const keyChild of child.key) {
      if (!isRecord(keyChild)) {
        continue;
      }

      const keyTag = Object.keys(keyChild).find((key) => key !== ':@');
      if (keyTag === 'fifths') {
        return toNumber(readOrderedText(keyChild.fifths), 0);
      }
    }
  }

  return null;
}

function pitchAccidentalKey(step: string, octave: number): string {
  return `${step}:${octave}`;
}

function resolveEffectiveAlter(
  step: string,
  octave: number,
  pitch: RawRecord,
  note: RawRecord,
  measureContext: MeasureContext,
): number {
  if (pitch.alter !== undefined && pitch.alter !== null) {
    return toNumber(pitch.alter, 0);
  }

  const accidentalAlter =
    note.accidental !== undefined && note.accidental !== null
      ? accidentalAlterFromText(toString(note.accidental, ''))
      : null;

  const carryKey = pitchAccidentalKey(step, octave);

  if (accidentalAlter !== null) {
    measureContext.activeAccidentals.set(carryKey, accidentalAlter);
    return accidentalAlter;
  }

  const carriedAlter = measureContext.activeAccidentals.get(carryKey);
  if (carriedAlter !== undefined) {
    return carriedAlter;
  }

  return keyAlterForStep(step, measureContext.fifths);
}

function normalizeNote(
  rawNote: unknown,
  measureContext: MeasureContext,
  isHidden = false,
): NormalizedNote {
  const note = isRecord(rawNote) ? rawNote : {};
  const pitch = isRecord(note.pitch) ? note.pitch : {};
  const step = toString(pitch.step, '').trim().charAt(0).toUpperCase();
  const octave = toNumber(pitch.octave, 0);
  const isRest = note.rest != null;
  const isGrace = note.grace != null;
  const isCue = note.cue != null;
  const isUnpitched = note.unpitched != null;
  const isMeasureRest = isRest && note.restMeasureYes === true;
  const alter = resolveEffectiveAlter(step, octave, pitch, note, measureContext);
  let hasPlayablePitch =
    !isRest &&
    !isCue &&
    !isUnpitched &&
    isPlayablePitchStep(step);

  if (hasPlayablePitch) {
    const midi = getMidiNumber(step, octave, alter);
    if (midi === INVALID_MIDI) {
      measureContext.warnings.push(
        `Skipped note ${formatPitch(step, octave, alter)}: unrecognized pitch step "${step}"`,
      );
      hasPlayablePitch = false;
    } else if (!isValidPianoMidi(midi)) {
      measureContext.warnings.push(
        `Skipped note ${formatPitch(step, octave, alter)}: MIDI ${midi} is outside the piano range (${PIANO_MIDI_MIN}-${PIANO_MIDI_MAX})`,
      );
      hasPlayablePitch = false;
    }
  }

  return {
    type: 'note',
    step,
    octave,
    alter,
    duration: toNumber(note.duration, 0),
    staff: toNumber(note.staff, 1),
    voice: toNumber(note.voice, 1),
    fingering: extractFingering(note),
    isRest,
    isGrace,
    graceSlash: isGrace && note.graceSlash === true,
    graceStealTime: isGrace ? extractGraceStealTime(note) : undefined,
    graceType: isGrace ? extractGraceType(note) : undefined,
    isTieStart: hasTieStart(note),
    isTieStop: hasTieStop(note),
    isChord: note.chord != null,
    isCue,
    isUnpitched,
    isMeasureRest,
    isHidden,
    hasPlayablePitch,
    timeBeats: measureContext.beats,
    timeBeatType: measureContext.beatType,
    divisionsAtNote: measureContext.divisions,
    measureNumber: measureContext.measureNumber,
    hasFermata: hasFermataNotation(note),
    hasStaccato: hasStaccatoNotation(note),
    hasStaccatissimo: hasStaccatissimoNotation(note),
    hasAccent: hasAccentNotation(note),
    hasMarcato: hasMarcatoNotation(note),
    hasTenuto: hasTenutoNotation(note),
    hasDetachedLegato: hasDetachedLegatoNotation(note),
    slurStarts: extractSlurNumbers(note, 'slurStarts'),
    slurStops: extractSlurNumbers(note, 'slurStops'),
    partIndex: measureContext.partIndex,
    partCount: measureContext.partCount,
  };
}

function normalizeControl(
  type: 'backup' | 'forward',
  rawControl: unknown,
  measureContext: MeasureContext,
): NormalizedControl {
  const control = isRecord(rawControl) ? rawControl : {};

  return {
    type,
    duration: toNumber(control.duration, 0),
    divisionsAtNote: measureContext.divisions,
    measureNumber: measureContext.measureNumber,
  };
}

function applyAttributesToContext(
  attributesChildren: unknown[],
  measureContext: MeasureContext,
): void {
  const fifths = extractKeyFifths(attributesChildren);
  if (fifths !== null) {
    measureContext.fifths = fifths;
  }

  const timeSignature = extractTimeSignature(attributesChildren);
  if (timeSignature !== null) {
    measureContext.beats = timeSignature.beats;
    measureContext.beatType = timeSignature.beatType;
  }

  const divisions = extractDivisions(attributesChildren);
  if (divisions !== null && divisions > 0) {
    measureContext.divisions = divisions;
  }
}

function collectOrderedMeasureElements(
  measureChildren: unknown[],
  results: NormalizedElement[],
  measureContext: MeasureContext,
): void {
  for (const child of measureChildren) {
    if (!isRecord(child)) {
      continue;
    }

    const tag = Object.keys(child).find((key) => key !== ':@');
    if (!tag) {
      continue;
    }

    if (tag === 'attributes' && Array.isArray(child.attributes)) {
      applyAttributesToContext(child.attributes, measureContext);
      continue;
    }

    if (tag === 'note' && Array.isArray(child.note)) {
      const noteAttrs = isRecord(child[':@']) ? child[':@'] : {};
      results.push(
        normalizeNote(
          orderedChildrenToRecord(child.note),
          measureContext,
          noteAttrs['@_print-object'] === 'no',
        ),
      );
      continue;
    }

    if ((tag === 'backup' || tag === 'forward') && Array.isArray(child[tag])) {
      results.push(
        normalizeControl(tag, orderedChildrenToRecord(child[tag] as unknown[]), measureContext),
      );
      continue;
    }
  }
}

function normalizePartMeasures(
  partEntry: RawRecord,
  partIndex: number,
  partCount: number,
  warnings: string[],
): NormalizedElement[] {
  const results: NormalizedElement[] = [];

  if (!Array.isArray(partEntry.part)) {
    return results;
  }

  const measureContext: MeasureContext = {
    fifths: 0,
    beats: DEFAULT_BEATS,
    beatType: DEFAULT_BEAT_TYPE,
    divisions: DEFAULT_DIVISIONS,
    measureNumber: 1,
    activeAccidentals: new Map(),
    warnings,
    partIndex,
    partCount,
  };

  for (const measureWrapper of partEntry.part) {
    if (!isRecord(measureWrapper) || !Array.isArray(measureWrapper.measure)) {
      continue;
    }

    const wrapperAttrs = isRecord(measureWrapper[':@']) ? measureWrapper[':@'] : {};
    measureContext.measureNumber = toNumber(wrapperAttrs['@_number'], measureContext.measureNumber);
    measureContext.activeAccidentals.clear();

    collectOrderedMeasureElements(measureWrapper.measure, results, measureContext);
  }

  return results;
}

function normalizePreserveOrder(rawXmlObj: unknown[]): NormalizeResult {
  const warnings: string[] = [];
  const scorePartwiseEntry = rawXmlObj.find(
    (entry) => isRecord(entry) && entry['score-partwise'] != null,
  );

  if (!isRecord(scorePartwiseEntry)) {
    return { partElements: [], warnings };
  }

  const scorePartwise = scorePartwiseEntry['score-partwise'];
  if (!Array.isArray(scorePartwise)) {
    return { partElements: [], warnings };
  }

  const partEntries = scorePartwise.filter(
    (entry) => isRecord(entry) && entry.part != null,
  );

  if (partEntries.length === 0) {
    return { partElements: [], warnings };
  }

  const partCount = partEntries.length;
  const partElements = partEntries.map((entry, partIndex) =>
    normalizePartMeasures(entry, partIndex, partCount, warnings),
  );

  return { partElements, warnings };
}

export class MusicXMLNormalizer {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Phase 2 accepts raw Phase 1 tree
  static normalize(rawXmlObj: any): NormalizeResult {
    if (Array.isArray(rawXmlObj)) {
      return normalizePreserveOrder(rawXmlObj);
    }

    return { partElements: [], warnings: [] };
  }
}

const DEFAULT_TEMPO_BPM = 100;
const DEFAULT_DIVISIONS_PER_QUARTER = 1;

function extractDivisions(attributesChildren: unknown[]): number | null {
  for (const child of attributesChildren) {
    if (!isRecord(child)) {
      continue;
    }

    const tag = Object.keys(child).find((key) => key !== ':@');
    if (tag === 'divisions') {
      return toNumber(readOrderedText(child.divisions), 0);
    }
  }

  return null;
}

function readTempoFromSoundWrapper(child: RawRecord): number | null {
  const attrs = isRecord(child[':@']) ? child[':@'] : {};
  const tempo = attrs['@_tempo'];

  if (typeof tempo === 'number' && tempo > 0) {
    return tempo;
  }

  if (typeof tempo === 'string' && tempo.trim().length > 0) {
    const parsed = Number(tempo);
    if (!Number.isNaN(parsed) && parsed > 0) {
      return parsed;
    }
  }

  return null;
}

function extractTempoFromDirectionChildren(directionChildren: unknown[]): number | null {
  for (const child of directionChildren) {
    if (!isRecord(child)) {
      continue;
    }

    const tag = Object.keys(child).find((key) => key !== ':@');

    if (tag === 'sound') {
      const tempo = readTempoFromSoundWrapper(child);
      if (tempo !== null) {
        return tempo;
      }
      continue;
    }

    if (tag !== 'direction-type' || !Array.isArray(child['direction-type'])) {
      continue;
    }

    for (const directionTypeChild of child['direction-type']) {
      if (!isRecord(directionTypeChild) || !Array.isArray(directionTypeChild.metronome)) {
        continue;
      }

      for (const metronomeChild of directionTypeChild.metronome) {
        if (!isRecord(metronomeChild)) {
          continue;
        }

        const metronomeTag = Object.keys(metronomeChild).find((key) => key !== ':@');
        if (metronomeTag === 'per-minute') {
          const tempo = toNumber(readOrderedText(metronomeChild['per-minute']), 0);
          if (tempo > 0) {
            return tempo;
          }
        }
      }
    }
  }

  return null;
}

function readDirectionOffsetDivisions(directionChildren: unknown[]): number {
  for (const child of directionChildren) {
    if (!isRecord(child)) {
      continue;
    }

    const tag = Object.keys(child).find((key) => key !== ':@');
    if (tag === 'offset') {
      return Math.max(0, toNumber(readOrderedText(child.offset), 0));
    }
  }

  return 0;
}

/**
 * A direction's `<staff>`. Absent means staff 1, the same default notes use,
 * so a staff-less mark joins an explicit staff-1 line instead of forming its own.
 */
function readDirectionStaff(directionChildren: unknown[]): number {
  for (const child of directionChildren) {
    if (isRecord(child) && 'staff' in child) {
      return toNumber(readOrderedText(child.staff), 1);
    }
  }

  return 1;
}

/** Duration / chord / grace flags for a raw ordered `<note>` wrapper. */
function readNoteTimelineFlags(noteChildren: unknown[]): {
  duration: number;
  isChord: boolean;
  isGrace: boolean;
} {
  let duration = 0;
  let isChord = false;
  let isGrace = false;

  for (const child of noteChildren) {
    if (!isRecord(child)) {
      continue;
    }

    const tag = Object.keys(child).find((key) => key !== ':@');
    if (tag === 'duration') {
      duration = toNumber(readOrderedText(child.duration), 0);
    } else if (tag === 'chord') {
      isChord = true;
    } else if (tag === 'grace') {
      isGrace = true;
    }
  }

  return { duration, isChord, isGrace };
}

function readControlDuration(controlChildren: unknown[]): number {
  for (const child of controlChildren) {
    if (!isRecord(child)) {
      continue;
    }

    const tag = Object.keys(child).find((key) => key !== ':@');
    if (tag === 'duration') {
      return toNumber(readOrderedText(child.duration), 0);
    }
  }

  return 0;
}

function toCanonicalTimelineDuration(
  duration: number,
  divisionsAtNote: number,
  canonicalDivisionsPerQuarter: number,
): number {
  if (divisionsAtNote <= 0) {
    return Math.max(0, duration);
  }

  return Math.round((duration * canonicalDivisionsPerQuarter) / divisionsAtNote);
}

/**
 * Collapse raw tempo hits into a sorted map: one entry per distinct onset
 * (later wins), drop consecutive duplicate BPMs, and guarantee an onset-0 row.
 */
function finalizeTempoMap(
  hits: Array<{ onset: number; bpm: number }>,
): { tempoBpm: number; tempoMap: Array<{ onset: number; bpm: number }> } {
  if (hits.length === 0) {
    return {
      tempoBpm: DEFAULT_TEMPO_BPM,
      tempoMap: [{ onset: 0, bpm: DEFAULT_TEMPO_BPM }],
    };
  }

  const sorted = [...hits].sort((a, b) => a.onset - b.onset || a.bpm - b.bpm);
  const byOnset = new Map<number, number>();
  for (const hit of sorted) {
    byOnset.set(hit.onset, hit.bpm);
  }

  const collapsed: Array<{ onset: number; bpm: number }> = [];
  for (const [onset, bpm] of [...byOnset.entries()].sort((a, b) => a[0] - b[0])) {
    if (collapsed.length > 0 && collapsed[collapsed.length - 1].bpm === bpm) {
      continue;
    }
    collapsed.push({ onset, bpm });
  }

  const tempoBpm = collapsed[0].bpm;
  if (collapsed[0].onset > 0) {
    // Preserve legacy "first marking applies from the start" for mid-score-only marks.
    collapsed[0] = { onset: 0, bpm: tempoBpm };
  }

  return { tempoBpm, tempoMap: collapsed };
}

function resolveDivisionsPerQuarter(observed: number[]): number {
  if (observed.length === 0) {
    return DEFAULT_DIVISIONS_PER_QUARTER;
  }

  const counts = new Map<number, number>();
  let dominant = observed[0];
  let dominantCount = 0;

  for (const divisions of observed) {
    const count = (counts.get(divisions) ?? 0) + 1;
    counts.set(divisions, count);

    if (count > dominantCount) {
      dominantCount = count;
      dominant = divisions;
    }
  }

  return dominant;
}

export function resolveCanonicalDivisionsPerQuarter(
  elements: NormalizedElement[],
): number {
  const observed: number[] = [];

  for (const element of elements) {
    if (element.divisionsAtNote > 0) {
      observed.push(element.divisionsAtNote);
    }
  }

  return resolveDivisionsPerQuarter(observed);
}

interface PartTimelineVisit {
  tag: string;
  child: RawRecord;
  measureNumber: number;
  /** Canonical onset of this child shifted by a raw-divisions `<offset>`, floored at 0. */
  onsetWithOffset: (offsetDivisions: number) => number;
}

/**
 * Walks one part's measures with the raw MusicXML time cursor (a note
 * advances it unless grace or chord, backup/forward move it), calling `visit`
 * for every measure child that is not a note, backup, forward, or attributes.
 * Shared by the tempo map and pedal spans so directions are placed on the
 * same timeline. Returns the final canonical cursor.
 */
function walkPartTimeline(
  measureWrappers: unknown[],
  canonicalDivisionsPerQuarter: number,
  visit: (visit: PartTimelineVisit) => void,
): number {
  let divisions = DEFAULT_DIVISIONS_PER_QUARTER;
  let currentTime = 0;
  let measureNumber = 1;

  for (const measureWrapper of measureWrappers) {
    if (!isRecord(measureWrapper) || !Array.isArray(measureWrapper.measure)) {
      continue;
    }

    const wrapperAttrs = isRecord(measureWrapper[':@']) ? measureWrapper[':@'] : {};
    measureNumber = toNumber(wrapperAttrs['@_number'], measureNumber);

    for (const child of measureWrapper.measure) {
      if (!isRecord(child)) {
        continue;
      }

      const tag = Object.keys(child).find((key) => key !== ':@');

      if (tag === 'attributes' && Array.isArray(child.attributes)) {
        const nextDivisions = extractDivisions(child.attributes);
        if (nextDivisions !== null && nextDivisions > 0) {
          divisions = nextDivisions;
        }
        continue;
      }

      if (tag === 'note' && Array.isArray(child.note)) {
        const flags = readNoteTimelineFlags(child.note);
        if (!flags.isGrace && !flags.isChord && flags.duration > 0) {
          currentTime += toCanonicalTimelineDuration(
            flags.duration,
            divisions,
            canonicalDivisionsPerQuarter,
          );
        }
        continue;
      }

      if ((tag === 'backup' || tag === 'forward') && Array.isArray(child[tag])) {
        const controlDuration = readControlDuration(child[tag] as unknown[]);
        const advance = toCanonicalTimelineDuration(
          controlDuration,
          divisions,
          canonicalDivisionsPerQuarter,
        );
        currentTime =
          tag === 'backup'
            ? Math.max(0, currentTime - advance)
            : currentTime + advance;
        continue;
      }

      if (tag === undefined) {
        continue;
      }

      const atTime = currentTime;
      const atDivisions = divisions;
      visit({
        tag,
        child,
        measureNumber,
        onsetWithOffset: (offsetDivisions) =>
          Math.max(
            0,
            atTime +
              toCanonicalTimelineDuration(
                offsetDivisions,
                atDivisions,
                canonicalDivisionsPerQuarter,
              ),
          ),
      });
    }
  }

  return currentTime;
}

function collectScoreTiming(
  rawXmlObj: unknown[],
  canonicalDivisionsPerQuarter: number,
): {
  divisionsPerQuarter: number;
  tempoBpm: number;
  tempoMap: Array<{ onset: number; bpm: number }>;
} {
  const divisionsValues: number[] = [];
  const tempoHits: Array<{ onset: number; bpm: number }> = [];

  const scorePartwiseEntry = rawXmlObj.find(
    (entry) => isRecord(entry) && entry['score-partwise'] != null,
  );

  if (!isRecord(scorePartwiseEntry) || !Array.isArray(scorePartwiseEntry['score-partwise'])) {
    return {
      divisionsPerQuarter: DEFAULT_DIVISIONS_PER_QUARTER,
      tempoBpm: DEFAULT_TEMPO_BPM,
      tempoMap: [{ onset: 0, bpm: DEFAULT_TEMPO_BPM }],
    };
  }

  const partEntries = scorePartwiseEntry['score-partwise'].filter(
    (entry) => isRecord(entry) && entry.part != null,
  );

  // Divisions sampling still walks every part. The tempo map walks the first
  // part only (MusicXML tempo directions live on the top staff / first part).
  for (const partEntry of partEntries) {
    if (!isRecord(partEntry) || !Array.isArray(partEntry.part)) {
      continue;
    }

    for (const measureWrapper of partEntry.part) {
      if (!isRecord(measureWrapper) || !Array.isArray(measureWrapper.measure)) {
        continue;
      }

      for (const child of measureWrapper.measure) {
        if (!isRecord(child)) {
          continue;
        }

        const tag = Object.keys(child).find((key) => key !== ':@');
        if (tag !== 'attributes' || !Array.isArray(child.attributes)) {
          continue;
        }

        const divisions = extractDivisions(child.attributes);
        if (divisions !== null && divisions > 0) {
          divisionsValues.push(divisions);
        }
      }
    }
  }

  const firstPart = partEntries[0];
  if (isRecord(firstPart) && Array.isArray(firstPart.part)) {
    walkPartTimeline(firstPart.part, canonicalDivisionsPerQuarter, (visit) => {
      const pushTempo = (bpm: number, offsetDivisions: number) => {
        tempoHits.push({ onset: visit.onsetWithOffset(offsetDivisions), bpm });
      };

      if (visit.tag === 'sound') {
        const tempo = readTempoFromSoundWrapper(visit.child);
        if (tempo !== null) {
          pushTempo(tempo, 0);
        }
        return;
      }

      if (visit.tag === 'direction' && Array.isArray(visit.child.direction)) {
        const tempo = extractTempoFromDirectionChildren(visit.child.direction);
        if (tempo !== null) {
          pushTempo(tempo, readDirectionOffsetDivisions(visit.child.direction));
        }
      }
    });
  }

  const { tempoBpm, tempoMap } = finalizeTempoMap(tempoHits);

  return {
    divisionsPerQuarter: resolveDivisionsPerQuarter(divisionsValues),
    tempoBpm,
    tempoMap,
  };
}

type PedalEventType = 'start' | 'stop' | 'change';

interface PedalEvent {
  onset: number;
  type: PedalEventType;
  measureNumber: number;
}

/** Equal-onset processing order: a lift lands before a re-depress at the same instant. */
const PEDAL_EVENT_ORDER: Record<PedalEventType, number> = { stop: 0, change: 1, start: 2 };

/**
 * Maps a `<pedal type>` to its effect on the damper. `discontinue` ends the
 * line without an engraved lift symbol but still lifts (tetoris writes every
 * span as start/discontinue). `resume` restarts a discontinued line.
 * `continue` is a layout continuation with no state change, and `sostenuto`
 * is a different pedal, so neither is a damper event.
 */
function damperPedalEventType(rawType: unknown): PedalEventType | 'sostenuto' | null {
  switch (rawType) {
    case 'start':
    case 'resume':
      return 'start';
    case 'stop':
    case 'discontinue':
      return 'stop';
    case 'change':
      return 'change';
    case 'sostenuto':
      return 'sostenuto';
    default:
      return null;
  }
}

function readPedalTypesFromDirection(directionChildren: unknown[]): unknown[] {
  const types: unknown[] = [];
  for (const child of directionChildren) {
    if (!isRecord(child) || !Array.isArray(child['direction-type'])) {
      continue;
    }

    for (const directionTypeChild of child['direction-type']) {
      if (!isRecord(directionTypeChild) || !('pedal' in directionTypeChild)) {
        continue;
      }

      const attrs = isRecord(directionTypeChild[':@']) ? directionTypeChild[':@'] : {};
      types.push(attrs['@_type']);
    }
  }

  return types;
}

/** Unpaired marks collected across every pedal line, reported once per kind. */
interface UnpairedPedalEvents {
  strayStops: PedalEvent[];
  danglingStarts: PedalEvent[];
}

/**
 * Pairs one pedal line's events (one part, one staff) into spans. Stops with
 * nothing down are ignored, a start while already down re-pedals (closes and
 * reopens, like a change), and a span still open at the end of the part is
 * discarded rather than extended to the end of the piece. Zero-length spans
 * are dropped. A mark engraved twice (same type, same onset, same line) is one
 * mark: without folding, the second stop of a doubled start/stop pair warns.
 */
function pairPedalEvents(events: PedalEvent[], unpaired: UnpairedPedalEvents): PedalSpan[] {
  const sorted = events
    .map((event, index) => ({ event, index }))
    .sort(
      (a, b) =>
        a.event.onset - b.event.onset ||
        PEDAL_EVENT_ORDER[a.event.type] - PEDAL_EVENT_ORDER[b.event.type] ||
        a.index - b.index,
    )
    .map(({ event }) => event)
    .filter(
      (event, index, all) =>
        index === 0 || event.onset !== all[index - 1].onset || event.type !== all[index - 1].type,
    );

  const spans: PedalSpan[] = [];
  let open: PedalEvent | null = null;
  const close = (endOnset: number) => {
    if (open !== null && endOnset > open.onset) {
      spans.push({ startOnset: open.onset, endOnset });
    }
    open = null;
  };

  for (const event of sorted) {
    if (event.type === 'stop') {
      if (open === null) {
        unpaired.strayStops.push(event);
        continue;
      }
      close(event.onset);
      continue;
    }

    // start or change: lift anything down, then depress here.
    close(event.onset);
    open = event;
  }

  if (open !== null) {
    unpaired.danglingStarts.push(open);
  }

  return spans;
}

/** One warning per kind: the exact mark when there is one, a count and the first measure otherwise. */
function unpairedPedalWarnings({ strayStops, danglingStarts }: UnpairedPedalEvents): string[] {
  const byTime = (a: PedalEvent, b: PedalEvent) => a.onset - b.onset;
  const warnings: string[] = [];

  if (strayStops.length === 1) {
    const [stop] = strayStops;
    warnings.push(
      `A pedal release at onset ${stop.onset} (measure ${stop.measureNumber}) has no pedal down before it; ignored.`,
    );
  } else if (strayStops.length > 1) {
    const first = [...strayStops].sort(byTime)[0];
    warnings.push(
      `${strayStops.length} pedal releases have no pedal down before them (first at measure ${first.measureNumber}); ignored.`,
    );
  }

  if (danglingStarts.length === 1) {
    const [start] = danglingStarts;
    warnings.push(
      `A pedal down at onset ${start.onset} (measure ${start.measureNumber}) has no release; no pedal applied.`,
    );
  } else if (danglingStarts.length > 1) {
    const first = [...danglingStarts].sort(byTime)[0];
    warnings.push(
      `${danglingStarts.length} pedal downs have no release (first at measure ${first.measureNumber}); no pedal applied.`,
    );
  }

  return warnings;
}

/** Union of span lists: strictly overlapping spans merge, abutting spans (a change) stay separate. */
function unionPedalSpans(spanLists: PedalSpan[][]): PedalSpan[] {
  const all = spanLists
    .flat()
    .sort((a, b) => a.startOnset - b.startOnset || a.endOnset - b.endOnset);
  const merged: PedalSpan[] = [];

  for (const span of all) {
    const last = merged[merged.length - 1];
    if (last && span.startOnset < last.endOnset) {
      last.endOnset = Math.max(last.endOnset, span.endOnset);
      continue;
    }
    merged.push({ ...span });
  }

  return merged;
}

/**
 * Sustain-pedal spans from `<direction><direction-type><pedal type>` marks,
 * placed on the same raw timeline as the tempo map. The pedal is one physical
 * device, but each (part, staff) carries its own pedal line: a two-staff part
 * may engrave concurrent lines under both staves, so each line is paired on
 * its own and the lines are unioned (down whenever any line has it down).
 * Per-staff lines are a normal engraving choice and union silently; parts
 * that disagree still warn. Metadata only - nothing in the script changes.
 */
export function extractPedalSpans(
  rawXmlObj: unknown,
  canonicalDivisionsPerQuarter: number,
): { pedalSpans: PedalSpan[]; warnings: string[] } {
  const warnings: string[] = [];
  if (!Array.isArray(rawXmlObj)) {
    return { pedalSpans: [], warnings };
  }

  const scorePartwiseEntry = rawXmlObj.find(
    (entry) => isRecord(entry) && entry['score-partwise'] != null,
  );
  if (!isRecord(scorePartwiseEntry) || !Array.isArray(scorePartwiseEntry['score-partwise'])) {
    return { pedalSpans: [], warnings };
  }

  let sawSostenuto = false;
  const partSpanLists: PedalSpan[][] = [];
  const unpaired: UnpairedPedalEvents = { strayStops: [], danglingStarts: [] };

  for (const partEntry of scorePartwiseEntry['score-partwise']) {
    if (!isRecord(partEntry) || !Array.isArray(partEntry.part)) {
      continue;
    }

    const eventsByStaff = new Map<number, PedalEvent[]>();
    walkPartTimeline(partEntry.part, canonicalDivisionsPerQuarter, (visit) => {
      if (visit.tag !== 'direction' || !Array.isArray(visit.child.direction)) {
        return;
      }

      const rawTypes = readPedalTypesFromDirection(visit.child.direction);
      if (rawTypes.length === 0) {
        return;
      }

      const onset = visit.onsetWithOffset(readDirectionOffsetDivisions(visit.child.direction));
      const staff = readDirectionStaff(visit.child.direction);
      for (const rawType of rawTypes) {
        const type = damperPedalEventType(rawType);
        if (type === 'sostenuto') {
          sawSostenuto = true;
        } else if (type !== null) {
          const staffEvents = eventsByStaff.get(staff) ?? [];
          staffEvents.push({ onset, type, measureNumber: visit.measureNumber });
          eventsByStaff.set(staff, staffEvents);
        }
      }
    });

    if (eventsByStaff.size > 0) {
      const staffSpanLists = [...eventsByStaff.entries()]
        .sort(([a], [b]) => a - b)
        .map(([, events]) => pairPedalEvents(events, unpaired));
      partSpanLists.push(unionPedalSpans(staffSpanLists));
    }
  }

  warnings.push(...unpairedPedalWarnings(unpaired));

  if (sawSostenuto) {
    warnings.push('Sostenuto pedal marks are not modeled in playback; ignored.');
  }

  const pedalSpans = unionPedalSpans(partSpanLists);
  if (
    partSpanLists.length > 1 &&
    partSpanLists.some((spans) => JSON.stringify(spans) !== JSON.stringify(pedalSpans))
  ) {
    warnings.push('Pedal markings differ between parts; using their combined pedal-down ranges.');
  }

  return { pedalSpans, warnings };
}

export function extractScoreTiming(
  rawXmlObj: unknown,
  canonicalDivisionsPerQuarter: number = DEFAULT_DIVISIONS_PER_QUARTER,
): {
  divisionsPerQuarter: number;
  tempoBpm: number;
  tempoMap: Array<{ onset: number; bpm: number }>;
} {
  if (Array.isArray(rawXmlObj)) {
    return collectScoreTiming(rawXmlObj, canonicalDivisionsPerQuarter);
  }

  return {
    divisionsPerQuarter: DEFAULT_DIVISIONS_PER_QUARTER,
    tempoBpm: DEFAULT_TEMPO_BPM,
    tempoMap: [{ onset: 0, bpm: DEFAULT_TEMPO_BPM }],
  };
}
