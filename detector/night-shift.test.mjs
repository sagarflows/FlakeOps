import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { formatShiftLogLine, renderMorningReport, runCampaign, seedsForCycle } from './night-shift.mjs';

const sampleProject = realpathSync(fileURLToPath(new URL('../js-tod-sample', import.meta.url)));

function tempDir(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'flakeops-nightshift-test-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('seedsForCycle produces non-overlapping rotating seed windows', () => {
  assert.deepEqual(seedsForCycle(1, 5), [1, 2, 3, 4, 5]);
  assert.deepEqual(seedsForCycle(2, 5), [6, 7, 8, 9, 10]);
  assert.match(formatShiftLogLine('detector', 'ok', new Date('2026-12-22T22:00:00.000Z')),
    /^2026-12-22T22:00:00\.000Z \| 22:00:00 UTC \| \[detector\] ok$/);
});

test('Omega Night Shift resumes after a pull-the-plug SIGKILL without repeating completed cycles', t => {
  const root = tempDir(t);
  const moduleUrl = JSON.stringify(new URL('./night-shift.mjs', import.meta.url).href);
  const worker = `
import { runCampaign } from ${moduleUrl};
const [root, mode] = process.argv.slice(2);
const config = { version: 1, project: ${JSON.stringify(sampleProject)}, plannedCycles: 3, seedsPerCycle: 2, intervalMs: 0, deterministicOnly: true, aiEvery: 0 };
await runCampaign(root, config, {
  executeCycle: async (_root, _cfg, cycle) => ({
    cycle, status: 'completed', seeds: [cycle * 2 - 1, cycle * 2], completedAt: new Date().toISOString(),
    summary: { total: 6, flaky: 2, consistentlyFailing: 1, consistentlyPassing: 3 },
    aiStatus: cycle === 2 ? 'quota-limited' : 'skipped',
    aiNote: cycle === 2 ? 'Quota exhausted' : null,
  }),
  afterCheckpoint: (_checkpoint, state) => {
    if (mode === 'kill' && state.cycles.length === 1) process.kill(process.pid, 'SIGKILL');
  },
});
`;
  const first = spawnSync(process.execPath, ['--input-type=module', '-', root, 'kill'], {
    input: worker, encoding: 'utf8', timeout: 20_000,
  });
  assert.equal(first.signal, 'SIGKILL', `${first.stdout}\n${first.stderr}`);

  const resumed = spawnSync(process.execPath, ['--input-type=module', '-', root, 'resume'], {
    input: worker, encoding: 'utf8', timeout: 20_000,
  });
  assert.equal(resumed.status, 0, `${resumed.stdout}\n${resumed.stderr}`);

  const state = JSON.parse(readFileSync(join(root, 'campaign-state.json'), 'utf8'));
  assert.equal(state.recoveries, 1);
  assert.deepEqual(state.cycles.map(c => c.cycle), [1, 2, 3]);
  const log = readFileSync(join(root, 'night-shift.log'), 'utf8');
  assert.match(log, /Process restarted — resuming from cycle 2 of 3/);
  const report = readFileSync(join(root, 'morning-report.md'), 'utf8');
  assert.match(report, /Crash Recoveries \(Pull-the-Plug\):\*\* 1/);
  assert.match(report, /AI provider hit quota\/rate limits on 1 cycle/);
  assert.match(report, /No patches were auto-merged/);
});

test('night-shift CLI runs deterministic multi-cycle campaign and writes morning report', t => {
  const out = tempDir(t);
  const cli = fileURLToPath(new URL('./night-shift.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [
    cli, '--project', sampleProject, '--out', out, '--max-cycles', '2', '--interval-minutes', '0', '--seeds-per-cycle', '2', '--deterministic-only',
  ], { encoding: 'utf8', timeout: 60_000 });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const runDir = /^Night Shift run: (.+)$/m.exec(result.stdout)[1];
  const report = readFileSync(join(runDir, 'morning-report.md'), 'utf8');
  assert.match(report, /Cycles Completed:\*\* 2 \/ 2/);
  const log = readFileSync(join(runDir, 'night-shift.log'), 'utf8');
  assert.match(log, /Cycle 1\/2 complete/);
  assert.match(log, /Cycle 2\/2 complete/);
});

test('renderMorningReport reports failures and merge guardrails honestly', () => {
  const md = renderMorningReport({
    startedAt: '2026-12-22T22:00:00.000Z', finishedAt: '2026-12-23T04:15:00.000Z', recoveries: 2,
    cycles: [
      { cycle: 1, status: 'failed', seeds: [1, 2], error: 'Jest timeout' },
      { cycle: 2, status: 'completed', seeds: [3, 4], summary: { flaky: 1, consistentlyFailing: 1, consistentlyPassing: 4 }, aiStatus: 'failed', aiNote: 'Provider error' },
    ],
  }, { project: sampleProject, plannedCycles: 2 });
  assert.match(md, /6h 15m/);
  assert.match(md, /1 cycle\(s\) failed/);
  assert.match(md, /Provider error/);
});
