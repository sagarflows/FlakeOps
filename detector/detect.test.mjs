import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseSeeds } from './detect.mjs';
import { buildReport, runJest } from './results.mjs';

const cli = fileURLToPath(new URL('./detect.mjs', import.meta.url));
const project = fileURLToPath(new URL('../js-tod-sample', import.meta.url));

test('validates distinct signed 32-bit seeds', () => {
  assert.deepEqual(parseSeeds('-2147483648, 0, 2147483647'), [-2147483648, 0, 2147483647]);
  for (const input of ['1', '1,1', '0,-0', '1,', '1,2.5', '1,2147483648', '1,-2147483649']) {
    assert.throws(() => parseSeeds(input), /--seeds/);
  }
});

test('rejects a runner error even when it writes usable-looking JSON', t => {
  const dir = mkdtempSync(join(tmpdir(), 'flakeops-runner-exit-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, 'runner.cjs');
  writeFileSync(bin, `const { writeFileSync } = require('node:fs');
const output = process.argv.find(arg => arg.startsWith('--outputFile=')).slice('--outputFile='.length);
writeFileSync(output, JSON.stringify({ testResults: [{ name: __filename, assertionResults: [] }] }));
process.exitCode = 2;
`);
  assert.throws(() => runJest(dir, bin, 1), /Unexpected Jest exit code: 2/);
});

test('missing and skipped observations do not count as passing or failing', () => {
  const entry = status => ({ id: 'id', name: 'example', status, errors: [] });
  const runs = [
    { seed: 1, suites: [{ file: 'file', tests: [entry('failed')] }] },
    { seed: 2, suites: [{ file: 'file', tests: [entry('pending')] }] },
    { seed: 3, suites: [] },
  ];
  const report = buildReport({ seeds: [1, 2, 3] }, runs);
  assert.equal(report.tests[0].classification, 'insufficientEvidence');
  assert.deepEqual(report.tests[0].observations.map(({ status }) => status), ['failed', 'pending', 'missing']);
});

test('SIGKILL recovery reuses saved seeds and classifies the JS-TOD sample', { timeout: 75_000 }, async t => {
  const out = mkdtempSync(join(tmpdir(), 'flakeops-recovery-'));
  const args = [cli, '--project', project, '--seeds', '1,2,3,4,5', '--out', out];
  t.after(() => rmSync(out, { recursive: true, force: true }));
  const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', chunk => {
    stdout += chunk;
    if (stdout.includes('Saved seed 1')) child.kill('SIGKILL');
  });
  child.stderr.on('data', chunk => { stderr += chunk; });
  const [, signal] = await once(child, 'close');
  assert.equal(signal, 'SIGKILL', stderr);
  const checkpointFiles = readdirSync(out).filter(file => /^seed-\d+\.json$/.test(file));
  assert.ok(checkpointFiles.includes('seed-1.json') && checkpointFiles.length < 5);
  const saved = checkpointFiles.map(file => [file, readFileSync(join(out, file), 'utf8')]);
  const reportPath = join(out, 'detection-report.json');
  assert.ok(!existsSync(reportPath));

  const resumed = spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 50_000 });
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.match(resumed.stdout, new RegExp(`Resuming with ${saved.length}/5 seeds saved`));
  for (const [file, content] of saved) assert.equal(readFileSync(join(out, file), 'utf8'), content);
  const report = JSON.parse(readFileSync(reportPath, 'utf8'));
  assert.deepEqual(report.runs.map(({ seed }) => seed), [1, 2, 3, 4, 5]);
  assert.deepEqual(report.summary, { flaky: 2, consistentlyFailing: 1, consistentlyPassing: 3, insufficientEvidence: 0 });
  for (const { observations } of report.tests.filter(test => test.classification === 'flaky')) {
    assert.deepEqual(observations.map(({ status }) => status), ['passed', 'failed', 'passed', 'failed', 'passed']);
    assert.ok(observations.filter(({ status }) => status === 'failed').every(({ errors }) => errors.length > 0));
  }
  const mismatch = spawnSync(process.execPath, [...args, '--seeds', '1,2'], { encoding: 'utf8', timeout: 20_000 });
  assert.equal(mismatch.status, 1);
  assert.match(mismatch.stderr, /Saved run configuration differs/);
});
