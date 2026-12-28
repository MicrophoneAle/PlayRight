// node summary.mjs <results dir>   Prints the markdown report. Exits 1 if any planned run is missing or failed.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { LOVE_LIVE, planRuns } from './plan.mjs';

const MAX_LATE_LISTED = 5;

export function verdictFor(rows) {
  const jobs = [...new Set(rows.map((r) => r.job))];
  const pairs = jobs.map((job) => ({
    old: rows.find((r) => r.job === job && r.version === 'old'), new: rows.find((r) => r.job === job && r.version === 'new'),
  }));
  if (rows.some((r) => r.status !== 'ok')) return ['UNCLEAR', 'INCOMPLETE: not every normal-speed run finished.'];
  const worse = pairs.filter((p) => p.new.lateNotes > p.old.lateNotes).length;
  if (worse >= 2) return ['WORSE', `new had more late notes than old in ${worse} of ${pairs.length} pairs.`];
  if (pairs.some((p) => p.new.notesPlayed < p.old.notesPlayed)) return ['UNCLEAR', 'new played fewer notes than old, and a dropped note cannot be late.'];
  if (pairs.every((p) => p.new.lateNotes === 0)) return ['CLEAN', 'no late notes in new.'];
  return ['UNCLEAR', `new had late notes, but more than old in only ${worse} of ${pairs.length} pairs.`];
}

const cell = (text) => String(text).replace(/[|\r\n]+/g, ' ');
const late = (r) => {
  if (!r.late.length) return 'none';
  const listed = r.late.slice(0, MAX_LATE_LISTED).map((n) => {
    const tasks = n.longTasksBefore.map((t) => `${t.ms} ms`).join(', ') || 'none';
    return `bar ${n.bar}: ${n.ms} ms (long tasks: ${tasks})`;
  });
  return listed.join('<br>') + (r.late.length > MAX_LATE_LISTED ? `<br>and ${r.late.length - MAX_LATE_LISTED} more in the JSON` : '');
};
const speed = (r) => (r.cpu === 1 ? 'normal' : `${r.cpu}x CPU${r.bars ? `, bars ${r.bars}` : ''}`);

export function report(planned, resultFor) {
  const rows = planned.map((run) => ({ ...run, ...(resultFor(run.id) ?? { status: 'MISSING', reason: 'no result file' }) }));
  const bad = rows.filter((r) => r.status !== 'ok');
  const normal = rows.filter((r) => r.job !== 'slow');
  const slow = rows.filter((r) => r.job === 'slow');
  const out = ['# Playback comparison', ''];
  const refs = ['old', 'new'].map((v) => `${v} = \`${rows.find((r) => r.version === v && r.ref)?.ref?.slice(0, 7) ?? 'unknown'}\``);
  out.push(`${refs.join(', ')}. Late means over 20 ms.`, '');
  if (bad.length) out.push(`**INCOMPLETE: ${bad.length} of ${rows.length} runs are missing or failed.**`, '');

  out.push('| Job | Order | Version | Speed | Status | Late notes | Worst (ms) | Where, with long tasks in the 500 ms before | Played / expected | Peak voices | Tasks over 50 ms | Their total (ms) | Finished |',
    '|---|---|---|---|---|---|---|---|---|---|---|---|---|');
  for (const r of rows) {
    const cells = r.status === 'ok'
      ? ['ok', r.lateNotes, r.worstLatenessMs, late(r), `${r.notesPlayed} / ${r.notesExpected}`, r.peakVoices, r.longTasks, r.longTaskTotalMs, 'yes']
      : [`**${r.status}**`, '–', '–', cell(r.reason ?? 'unknown'), '–', '–', '–', '–', 'no'];
    out.push(`| ${[r.job, r.order, r.version, speed(r), ...cells].join(' | ')} |`);
  }

  out.push('', '## Totals', '', '| Speed | Version | Runs completed | Runs with late notes | Late notes | Worst (ms) | Highest peak voices | Tasks over 50 ms | Their total (ms) |', '|---|---|---|---|---|---|---|---|---|');
  for (const [name, group] of [['normal', normal], [`${slow[0].cpu}x CPU`, slow]]) {
    for (const version of ['old', 'new']) {
      const all = group.filter((r) => r.version === version);
      const ok = all.filter((r) => r.status === 'ok');
      const sum = (key) => ok.reduce((n, r) => n + r[key], 0);
      const max = (key) => (ok.length ? Math.max(...ok.map((r) => r[key])) : '–');
      const cells = ok.length
        ? [ok.filter((r) => r.lateNotes > 0).length, sum('lateNotes'), max('worstLatenessMs'), max('peakVoices'), sum('longTasks'), sum('longTaskTotalMs')]
        : Array(6).fill('–');
      out.push(`| ${[name, version, `${ok.length} of ${all.length}`, ...cells].join(' | ')} |`);
    }
  }
  const [verdict, why] = verdictFor(normal);
  out.push('', `## Normal speed verdict: ${verdict}`, '', why, '',
    `The ${slow[0].cpu}x CPU runs do not change this verdict.`, '',
    'A negative worst value means every note was scheduled ahead of time. Both versions are expected to miss one note on a full playthrough: Play skips the first note of the piece, an app bug that predates this comparison. These runs measure when notes are scheduled, not sound from a real audio device.');
  return { markdown: out.join('\n'), complete: bad.length === 0, verdict };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dir = process.argv[2];
  const planned = planRuns({ score: process.env.PERF_SCORE || LOVE_LIVE, slowdown: Number(process.env.PERF_SLOWDOWN || 2) });
  const { markdown, complete } = report(planned, (id) => {
    try {
      return JSON.parse(fs.readFileSync(path.join(dir, `${id}.json`), 'utf8'));
    } catch {
      return null;
    }
  });
  console.log(markdown);
  process.exit(complete ? 0 : 1);
}
