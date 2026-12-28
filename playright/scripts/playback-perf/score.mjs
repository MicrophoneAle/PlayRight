// Reads a score and works out which notes play mode should attack, using the app's own parser.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

export const APP_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const appRequire = createRequire(path.join(APP_DIR, 'package.json'));

export async function loadScore(score) {
  const file = [path.resolve(score), path.join(APP_DIR, 'src/assets', score)].find((f) => fs.existsSync(f));
  if (!file) throw new Error(`score not found: ${score}`);
  let xml;
  if (file.endsWith('.mxl')) {
    const zip = await appRequire('jszip').loadAsync(fs.readFileSync(file));
    const container = await zip.file('META-INF/container.xml').async('string');
    xml = await zip.file(container.match(/full-path="([^"]+)"/)[1]).async('string');
  } else {
    xml = fs.readFileSync(file, 'utf8');
  }

  // Node 24 strips the types from these imports.
  const { parseMusicXmlToScript } = await import('../../src/core/parser/index.ts');
  const { isPlaybackTieContinuation } = await import('../../src/core/playbackTiming.ts');
  const { script, playbackOrder } = parseMusicXmlToScript(xml);
  const order = playbackOrder ?? script.map((_, stepIndex) => ({ stepIndex }));
  const steps = order.map((entry) => script[entry.stepIndex]);
  const entries = steps.map((step, i) => ({
    bar: step.measureNumber,
    notes:
      step.notes.filter((note) => !isPlaybackTieContinuation(steps, i, note)).length +
      (step.graceBefore?.length ?? 0),
  }));
  return { xml, entries };
}

/** First pass through bars from..to, as inclusive indexes into the playback order. */
export function barRange(entries, bars) {
  if (!bars) return { first: 0, last: entries.length - 1 };
  const [from, to] = bars.split('-').map(Number);
  const first = entries.findIndex((e) => e.bar >= from && e.bar <= to);
  if (first < 0) throw new Error(`score has no bars ${bars}`);
  let last = first;
  while (last + 1 < entries.length && entries[last + 1].bar >= from && entries[last + 1].bar <= to) last += 1;
  return { first, last };
}
