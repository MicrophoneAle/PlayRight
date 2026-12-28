// The full list of runs. The workflow jobs execute it and the summary checks nothing is missing.
export const LOVE_LIVE = 'love-live-sunshine-water-blue-new-world-misc-cartoons.mxl';
const VERSIONS = ['old', 'new'];

export function planRuns({ score = LOVE_LIVE, slowdown = 2 } = {}) {
  const runs = [];
  const add = (job, version, cpu, bars, timeout) => {
    const order = runs.filter((r) => r.job === job).length + 1;
    runs.push({ id: `${job}-${String(order).padStart(2, '0')}-${version}`, job, order, version, cpu, bars, timeout });
  };
  // Pair 2 plays new first, to show whether going second matters.
  for (const [job, order] of [['normal-1', VERSIONS], ['normal-2', [...VERSIONS].reverse()], ['normal-3', VERSIONS]]) {
    for (const version of order) add(job, version, 1, null, 900);
  }
  // The bars where love-live was late before. Other scores have no such list, so play them whole.
  const ranges = score === LOVE_LIVE ? ['55-70', '190-215'] : [null];
  for (const bars of ranges) {
    for (let rep = 0; rep < 3; rep += 1) {
      for (const version of VERSIONS) add('slow', version, slowdown, bars, bars ? 240 : 900);
    }
  }
  return runs;
}
