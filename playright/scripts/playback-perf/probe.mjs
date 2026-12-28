// Plays one score in one build and writes timing metrics as JSON. The build is not modified:
// everything is measured at WebAudio and through the VITE_E2E harness, the same way for any build.
//
//   node probe.mjs --build <dir> --score <file> --out <json>
//     [--speed 1]      app tempo factor
//     [--cpu 1]        CPU slowdown
//     [--bars 55-70]   play only these bars
//     [--seconds 10]   stop after this long (short checks only)
//     [--timeout 900]  whole-run limit in seconds
//     [--label '{}']   extra JSON fields copied into the output
//
// Exits 1 unless status is "ok". The output starts out as FAILED, so a killed run stays FAILED.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { appRequire, barRange, loadScore } from './score.mjs';

const { values: args } = parseArgs({
  options: {
    build: { type: 'string' }, score: { type: 'string' }, out: { type: 'string' },
    speed: { type: 'string', default: '1' }, cpu: { type: 'string', default: '1' },
    bars: { type: 'string' }, seconds: { type: 'string' },
    timeout: { type: 'string', default: '900' }, label: { type: 'string', default: '{}' },
  },
});
if (!args.build || !args.score || !args.out) throw new Error('--build, --score and --out are required');

const LATE_SECONDS = 0.02;
const LONG_TASK_LOOKBACK_MS = 500;
const MAX_CLOCK_ERROR = 0.02;
const base = {
  ...JSON.parse(args.label), score: path.basename(args.score), speed: Number(args.speed),
  cpu: Number(args.cpu), bars: args.bars ?? null, seconds: args.seconds ? Number(args.seconds) : null,
};
const write = (result) => {
  fs.mkdirSync(path.dirname(path.resolve(args.out)), { recursive: true });
  fs.writeFileSync(args.out, JSON.stringify({ ...base, ...result }, null, 2));
};
write({ status: 'FAILED', reason: 'run was killed before it reported', finished: false });

const TYPES = {
  '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.wasm': 'application/wasm',
  '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png',
};
const root = path.resolve(args.build);
const server = http.createServer((req, res) => {
  let file = path.join(root, decodeURIComponent(new URL(req.url, 'http://x').pathname));
  if (!file.startsWith(root) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    file = path.join(root, 'index.html');
  }
  res.writeHead(200, { 'content-type': TYPES[path.extname(file)] ?? 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
});

function installProbe() {
  const m = (window.__perf = { starts: [], ends: [], longTasks: [], ctx: null, on: false });
  const proto = AudioBufferSourceNode.prototype;
  const { start, stop } = proto;
  proto.start = function (when, ...rest) {
    // Tone also starts tiny helper buffers; piano samples are all far longer than this.
    if (m.on && this.buffer && this.buffer.duration > 0.1) {
      m.ctx = this.context;
      m.starts.push({
        wall: performance.now(), when, late: this.context.currentTime - when,
        entry: window.__playrightE2E.getPlaybackOrderIndex(),
      });
      this.__perfVoice = true;
    }
    return start.call(this, when, ...rest);
  };
  proto.stop = function (...rest) {
    if (this.__perfVoice) {
      this.__perfVoice = false;
      m.ends.push(this.context.currentTime);
    }
    return stop.apply(this, rest);
  };
  new PerformanceObserver((list) => {
    for (const e of list.getEntries()) m.longTasks.push({ start: e.startTime, ms: e.duration });
  }).observe({ type: 'longtask' });
}

async function play({ xml, first, last, whole, seconds }) {
  const api = window.__playrightE2E;
  const m = window.__perf;
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  api.setPlayMode(true);
  await api.loadXml(xml, 'playback-perf');
  if (first > 0) api.seekPlaybackOrderIndex(first);
  m.on = true;
  await api.startPlayback();
  const from = performance.now();

  let clockFrom = null;
  let clockTo = null;
  let clockDriftMs = 0;
  let finished = false;
  for (;;) {
    await sleep(100);
    if (m.ctx) {
      clockTo = { wall: performance.now(), audio: m.ctx.currentTime };
      clockFrom ??= clockTo;
      const drift = clockTo.audio - clockFrom.audio - (clockTo.wall - clockFrom.wall) / 1000;
      if (Math.abs(drift * 1000) > Math.abs(clockDriftMs)) clockDriftMs = drift * 1000;
    }
    if (whole ? api.isPlaybackFinished() : api.getPlaybackOrderIndex() > last || api.isPlaybackFinished()) {
      finished = true;
      break;
    }
    if (seconds && performance.now() - from >= seconds * 1000) break;
    if (!api.isPlaybackActive()) break;
  }
  const to = performance.now();
  const lastEntry = api.getPlaybackOrderIndex();
  m.on = false;
  if (!whole || !finished) api.stopPlayback();
  await sleep(300);
  return {
    from, to, finished, lastEntry, clockDriftMs, starts: m.starts, ends: m.ends, longTasks: m.longTasks,
    clockRatio: clockFrom && clockTo.wall > clockFrom.wall
      ? ((clockTo.audio - clockFrom.audio) * 1000) / (clockTo.wall - clockFrom.wall) : 0,
  };
}

function summarize(raw, entries, { first, last }, samples) {
  const sampled = base.seconds !== null && !raw.finished;
  // Entry of the n-th attack, in playing order.
  const entryOfNote = [];
  for (let i = first; i <= last; i += 1) for (let n = 0; n < entries[i].notes; n += 1) entryOfNote.push(i);
  const upTo = sampled ? Math.min(raw.lastEntry, last) : last;
  const expected = entryOfNote.filter((entry) => entry <= upTo).length;
  // A bar range or a timed run stops a moment after its last note, so drop what came later.
  const starts = base.bars || sampled ? raw.starts.slice(0, expected) : raw.starts;
  // Play skips the first note when the transport is parked on its tick (an app bug that predates
  // these builds), so one missing note shifts the lookup by one. Beyond that, use the visual position.
  const missing = expected - starts.length;

  const longTasks = raw.longTasks.filter((t) => t.ms > 50 && t.start >= raw.from && t.start < raw.to);
  const round = (n, digits = 0) => Number(n.toFixed(digits));
  const describe = (t) => ({ atSeconds: round((t.start - raw.from) / 1000, 2), ms: round(t.ms) });
  const lateNotes = starts.flatMap((note, i) => {
    if (note.late <= LATE_SECONDS) return [];
    const entry = missing === 0 || missing === 1 ? entryOfNote[i + missing] : note.entry;
    return [{
      bar: entries[entry]?.bar ?? null, atSeconds: round((note.wall - raw.from) / 1000, 2), ms: round(note.late * 1000),
      longTasksBefore: longTasks
        .filter((t) => t.start < note.wall && t.start + t.ms > note.wall - LONG_TASK_LOOKBACK_MS)
        .map((t) => ({ startedMsBefore: round(note.wall - t.start), ms: round(t.ms) })),
    }];
  });

  const voices = [...raw.starts.map((s) => [s.when + Math.max(0, s.late), 1]), ...raw.ends.map((t) => [t, -1])]
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let sounding = 0;
  let peakVoices = 0;
  for (const [, change] of voices) peakVoices = Math.max(peakVoices, (sounding += change));

  const problems = [];
  if (!raw.finished && !sampled) problems.push('playback stopped before the end');
  if (samples.failed > 0 || samples.loaded === 0) problems.push(`samples: ${samples.loaded} loaded, ${samples.failed} failed`);
  if (starts.length === 0) problems.push('no notes were scheduled');
  else if (starts.length < expected * 0.9) problems.push(`only ${starts.length} of ${expected} notes were scheduled`);
  if (Math.abs(raw.clockRatio - 1) > MAX_CLOCK_ERROR) problems.push(`audio clock ran at ${round(raw.clockRatio, 3)}x real time`);
  return {
    status: problems.length ? 'FAILED' : 'ok', reason: problems.join('; ') || null, finished: raw.finished,
    playedSeconds: round((raw.to - raw.from) / 1000, 1),
    lateNotes: lateNotes.length, worstLatenessMs: starts.length ? round(1000 * Math.max(...starts.map((s) => s.late))) : null,
    notesPlayed: starts.length, notesExpected: expected, peakVoices,
    longTasks: longTasks.length, longTaskTotalMs: round(longTasks.reduce((sum, t) => sum + t.ms, 0)),
    longestTasks: [...longTasks].sort((a, b) => b.ms - a.ms).slice(0, 5).map(describe),
    late: lateNotes, clockRatio: round(raw.clockRatio, 4), clockDriftMs: round(raw.clockDriftMs), samples,
  };
}

let browser;
let watchdog;
let result;
try {
  const { xml, entries } = await loadScore(args.score);
  const range = barRange(entries, args.bars);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { chromium } = appRequire('@playwright/test');
  browser = await chromium.launch({
    // CI has no sound card, so use Chromium's real-time fake output everywhere.
    args: ['--autoplay-policy=no-user-gesture-required', '--disable-audio-output'],
  });
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  const samples = { loaded: 0, failed: 0 };
  const messages = [];
  page.on('response', (r) => { if (/\/salamander\//.test(r.url())) samples[r.ok() ? 'loaded' : 'failed'] += 1; });
  page.on('requestfailed', (r) => { if (/\/salamander\//.test(r.url())) samples.failed += 1; });
  page.on('console', (msg) => { if (/stall|behind|resync/i.test(msg.text())) messages.push(msg.text().slice(0, 200)); });
  page.on('pageerror', (e) => messages.push(`page error: ${e.message.slice(0, 200)}`));
  const failure = new Promise((_, reject) => {
    page.on('crash', () => reject(new Error('browser page crashed')));
    browser.on('disconnected', () => reject(new Error('browser exited')));
    watchdog = setTimeout(() => reject(new Error(`timed out after ${args.timeout}s`)), Number(args.timeout) * 1000);
  });
  failure.catch(() => {});
  const run = async () => {
    await page.addInitScript((speed) => localStorage.setItem('playright-tempo-factor', speed), args.speed);
    await page.addInitScript(installProbe);
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    await page.waitForFunction(() => Boolean(window.__playrightE2E));
    if (base.cpu > 1) {
      const cdp = await page.context().newCDPSession(page);
      await cdp.send('Emulation.setCPUThrottlingRate', { rate: base.cpu });
    }
    return page.evaluate(play, { xml, ...range, whole: !args.bars, seconds: base.seconds });
  };
  const raw = await Promise.race([run(), failure]);
  result = { ...summarize(raw, entries, range, samples), messages };
} catch (error) {
  result = { status: 'FAILED', reason: String(error.message).split('\n')[0].slice(0, 300), finished: false };
}
clearTimeout(watchdog);
write(result);
console.log(JSON.stringify({ ...base, ...result, late: result.late?.slice(0, 10) }));
await Promise.race([browser?.close().catch(() => {}), new Promise((resolve) => setTimeout(resolve, 10_000))]);
process.exit(result.status === 'ok' ? 0 : 1);
