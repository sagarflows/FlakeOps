import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { engine, morningReport, readJson } from './pipeline-engine.mjs';

function workspace(t) {
  const dir = mkdtempSync(join(tmpdir(), 'flakeops-workflow-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('workflow CLI records uncertain diagnoses without launching Repair or granting eligibility', t => {
  const root = workspace(t);
  const cli = fileURLToPath(new URL('./flakeops.mjs', import.meta.url));
  writeFileSync(join(root, 'tirion'), `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
const evidence = fs.readFileSync(0, 'utf8');
if (!evidence.includes('replay-failed')) process.exit(2);
fs.writeFileSync(args[args.indexOf('--output-last-message') + 1], JSON.stringify({
  rootCause: 'A test depends on shared setup order.', recommendedFix: 'Set up independent state.', confidence: 'medium',
  evidenceIds: ['source-1', 'replay-passed', 'replay-failed'],
}));\n`, { mode: 0o700 });
  const execution = spawnSync(process.execPath, [cli, '--out', root, '--seeds', '1,2'], {
    env: { ...process.env, PATH: `${root}${delimiter}${process.env.PATH}` }, encoding: 'utf8', timeout: 60_000,
  });
  assert.equal(execution.status, 0, `${execution.stdout}\n${execution.stderr}`);
  const path = /^FlakeOps run: (.+)$/m.exec(execution.stdout)[1];
  const report = readJson(join(path, 'morning-report.json'));
  assert.equal(report.stages.investigator.diagnosticsWithModelOutput, 2);
  assert.equal(report.humanReview.length, 2);
  assert.equal(report.stages.validator.status, 'skipped');
  assert.deepEqual(report.merge, { eligible: false, performed: false });
});

const worker = `
import assert from 'node:assert/strict';
import { engine } from ${JSON.stringify(new URL('./pipeline-engine.mjs', import.meta.url).href)};
const [root, kill] = process.argv.slice(2);
const workflow = engine(root);
const handlers = {
  detector: () => ({ status: 'completed', report: 'detector.json' }),
  investigator: prior => {
    assert.equal(prior.report, 'detector.json');
    return { status: 'completed', report: 'investigator.json' };
  },
  repair: prior => {
    assert.equal(prior.report, 'investigator.json');
    return { status: 'completed', reports: ['repair.json'] };
  },
  validator: prior => {
    assert.deepEqual(prior.reports, ['repair.json']);
    return { status: 'completed', jest: 'passed', sonarQualityGate: { status: 'pending' } };
  }
};
const result = await workflow.run(handlers, { afterCheckpoint: checkpoint => {
  if (kill === 'kill' && checkpoint.phase === 'after_superstep' && workflow.resultFor('detector')) {
    process.kill(process.pid, 'SIGKILL');
  }
} });
assert.equal(result.status, 'succeeded');
`;
const run = (root, mode) => spawnSync(process.execPath, ['--input-type=module', '-', root, mode],
  { input: worker, encoding: 'utf8', timeout: 20_000 });

test('Omega resumes a SIGKILL from a persisted checkpoint without scheduling the completed step', t => {
  const root = workspace(t);
  const killed = run(root, 'kill');
  assert.equal(killed.signal, 'SIGKILL', `${killed.stderr}\n${killed.stdout}`);
  const saved = readJson(join(root, 'omega-checkpoint.json'));
  assert.equal(saved.checkpoint.phase, 'after_superstep');
  assert.equal(engine(root).resultFor('investigator'), null);
  const resumed = run(root, 'resume');
  assert.equal(resumed.status, 0, resumed.stderr);
  const completed = run(root, 'resume');
  assert.equal(completed.status, 0, completed.stderr);
  const events = readFileSync(join(root, 'execution.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.equal(events.filter(event => event.event === 'omega.resume').length, 2);
  assert.deepEqual(events.filter(event => event.event === 'stage.completed').map(event => event.stage),
    ['detector', 'investigator', 'repair', 'validator']);
  assert.equal(events.filter(event => event.event === 'workflow.step.started' && event.nodeId === 'detector').length, 1);
  assert.equal(events.some(event => event.event === 'stage.reused' && event.stage === 'detector'), false);
});

test('an operation has two total attempts and a pending gate never confers eligibility', async t => {
  const root = workspace(t);
  const workflow = engine(root);
  let calls = 0;
  const result = await workflow.run({
    detector: (_, { attempt }) => attempt('detector', () => {
      calls++;
      throw new Error('test failure');
    }),
    investigator: () => ({ status: 'skipped' }),
    repair: () => ({ status: 'completed', review: [{ id: 'approval-required' }] }),
    validator: () => ({ status: 'completed', jest: 'passed', sonarQualityGate: { status: 'pending' }, unpatchedTargets: [] }),
  });
  assert.equal(result.status, 'succeeded');
  assert.equal(calls, 2);
  assert.equal(readJson(join(root, 'operation-detector.json')).attempts, 2);
  const { report } = morningReport(root, workflow, result.status);
  assert.deepEqual(report.merge, { eligible: false, performed: false });
  assert.deepEqual(report.humanReview, [{ id: 'approval-required' }]);
  assert.equal(report.status, 'failed');
});
