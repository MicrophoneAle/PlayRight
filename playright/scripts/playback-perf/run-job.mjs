// node run-job.mjs <validity|normal-1|normal-2|normal-3|slow> <builds dir> <results dir>
// Runs the job's plan one at a time, each in a fresh process and browser. A failed run does not
// stop the rest, but the job then exits 1. Reads PERF_SCORE and PERF_SLOWDOWN.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LOVE_LIVE, planRuns } from './plan.mjs';

const [job, buildsDir, resultsDir] = process.argv.slice(2);
const score = process.env.PERF_SCORE || LOVE_LIVE;
const slowdown = Number(process.env.PERF_SLOWDOWN || 2);
if (!(slowdown >= 1)) throw new Error(`bad slowdown: ${process.env.PERF_SLOWDOWN}`);
const probe = path.join(path.dirname(fileURLToPath(import.meta.url)), 'probe.mjs');
const refs = JSON.parse(fs.readFileSync(path.join(buildsDir, 'refs.json'), 'utf8'));

const runs = job === 'validity'
  ? ['old', 'new'].map((version, i) => ({ id: `validity-${version}`, job, order: i + 1, version, cpu: 1, bars: null, seconds: 10, timeout: 120 }))
  : planRuns({ score, slowdown }).filter((run) => run.job === job);
if (runs.length === 0) throw new Error(`unknown job: ${job}`);

let failed = 0;
for (const run of runs) {
  const { id, order, version, cpu, bars, seconds, timeout } = run;
  console.log(`\n${id}`);
  const label = JSON.stringify({ id, job, order, version, ref: refs[version] });
  const args = [
    probe, '--build', path.join(buildsDir, version), '--score', score, '--cpu', String(cpu),
    '--timeout', String(timeout), '--label', label, '--out', path.join(resultsDir, `${id}.json`),
    ...(bars ? ['--bars', bars] : []), ...(seconds ? ['--seconds', String(seconds)] : []),
  ];
  const { status } = spawnSync(process.execPath, args, { stdio: 'inherit', timeout: (timeout + 30) * 1000, killSignal: 'SIGKILL' });
  if (status !== 0) failed += 1;
}
console.log(`\n${runs.length - failed} of ${runs.length} runs completed`);
process.exit(failed ? 1 : 0);
