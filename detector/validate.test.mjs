import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { sonarGate } from './sonar-gate.mjs';
import { applyVerifiedPatch, compareRuns } from './validation-policy.mjs';

const project = fileURLToPath(new URL('../js-tod-sample', import.meta.url));
const file = 'tests/04-test-order.test.js';
const name = 'test-level order dependency use name (expects alpha)';
const item = { file, name, id: JSON.stringify([file, 'test-level order dependency', 'use name (expects alpha)']) };
const plan = { destination: 'test', setup: 'S.setName("alpha")' };
const patch = `diff --git a/${file} b/${file}
index 649d949..31c7fde 100644
--- a/${file}
+++ b/${file}
@@ -9,2 +9,3 @@
   test("use name (expects alpha)", () => {
+    S.setName("alpha");
     expect(S.get().name).toBe("alpha"); // will fail if executed before 'prepare name'
`;

function fixture(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'flakeops-validator-test-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const subdir of ['tests', 'src']) cpSync(join(project, subdir), join(dir, subdir), { recursive: true });
  return dir;
}

test('accepts the exact setup insertion only inside the disposable fixture', t => {
  const dir = fixture(t);
  const original = readFileSync(join(project, file), 'utf8');
  applyVerifiedPatch(dir, item, plan, patch);
  assert.equal(readFileSync(join(dir, file), 'utf8'), original.replace(
    '    expect(S.get().name).toBe("alpha"); //', '    S.setName("alpha");\n    expect(S.get().name).toBe("alpha"); //'));
  assert.equal(readFileSync(join(project, file), 'utf8'), original);
});

test('rejects patches for other files, test deletion, assertion weakening and skip insertion', t => {
  const dir = fixture(t);
  const original = readFileSync(join(dir, file), 'utf8');
  assert.throws(() => applyVerifiedPatch(dir, item, plan, patch.replaceAll(file, 'src/state.js')), /approved existing test file/);
  assert.throws(() => applyVerifiedPatch(dir, item, plan, patch.replace('+    S.setName', '-    S.setName')), /no deletions/);
  assert.throws(() => applyVerifiedPatch(dir, item, plan, patch.replace('+    S.setName("alpha");',
    '-    expect(S.get().name).toBe("alpha");\n+    expect(true).toBe(true);')), /no deletions/);
  assert.equal(readFileSync(join(dir, file), 'utf8'), original);
  assert.throws(() => applyVerifiedPatch(dir, item, plan, patch.replace('S.setName("alpha");', 'return;')), /differs from/);
  assert.equal(readFileSync(join(project, file), 'utf8'), original);
});

function suite(seed, outcomes) {
  return { seed, suites: [{ file, tests: Object.entries(outcomes).map(([id, status]) => ({ id, name: id, status, errors: [] })) }] };
}

test('compares every seed and distinguishes legacy failures from regressions', () => {
  const before = [suite(1, { flaky: 'passed', legacy: 'failed', control: 'passed' }),
    suite(2, { flaky: 'failed', legacy: 'failed', control: 'passed' })];
  const good = before.map(({ seed }) => suite(seed, { flaky: 'passed', legacy: 'failed', control: 'passed' }));
  const pass = compareRuns(before, good, new Set(['flaky']));
  assert.equal(pass.status, 'passed');
  assert.deepEqual(pass.summary.stillConsistentlyFailing, ['legacy']);
  assert.deepEqual(pass.summary.repairedTargets, ['flaky']);
  const bad = [suite(1, { flaky: 'passed', control: 'failed' }), suite(2, { flaky: 'failed', legacy: 'failed', control: 'pending' })];
  const fail = compareRuns(before, bad, new Set(['flaky']));
  assert.equal(fail.status, 'rejected');
  assert.deepEqual(fail.summary.unresolvedTargets, ['flaky']);
  assert.deepEqual(fail.tests.find(entry => entry.id === 'control').regressions.map(item => item.reason), ['new-failure', 'new-skip']);
  assert.deepEqual(fail.tests.find(entry => entry.id === 'legacy').regressions.map(item => item.reason), ['missing-or-unknown-test']);
  const noFlake = compareRuns(good, good, new Set(['flaky']));
  assert.deepEqual(noFlake.summary.unconfirmedBaselineTargets, ['flaky']);
  assert.equal(noFlake.status, 'rejected');
});

test('rejects changed legacy failures but tolerates shifted stack locations', () => {
  const before = [suite(1, { legacy: 'failed', flaky: 'failed' }), suite(2, { legacy: 'failed', flaky: 'passed' })];
  const after = [suite(1, { legacy: 'failed', flaky: 'passed' }), suite(2, { legacy: 'failed', flaky: 'passed' })];
  for (const run of before) run.suites[0].tests[0].errors = ['Original assertion\n    at legacy (test.js:2:1)'];
  for (const run of after) run.suites[0].tests[0].errors = ['Original assertion\n    at legacy (test.js:3:1)'];
  assert.equal(compareRuns(before, after, new Set(['flaky'])).status, 'passed');
  after[0].suites[0].tests[0].errors = ['Unexpected TypeError'];
  const result = compareRuns(before, after, new Set(['flaky']));
  assert.equal(result.status, 'rejected');
  assert.deepEqual(result.tests.find(item => item.id === 'legacy').regressions, [{ seed: 1, reason: 'changed-failure' }]);
});

test('SonarQube Cloud gate is pending unless configured and actually OK', async () => {
  assert.equal((await sonarGate({ request: () => assert.fail('unconfigured gate must not call the API') })).status, 'pending');
  const query = (status, ok = true) => sonarGate({ analysisId: 'analysis', token: 'fake-test-token',
    request: async (url, options) => {
      assert.equal(url.href, 'https://sonarcloud.io/api/qualitygates/project_status?analysisId=analysis');
      assert.equal(options.redirect, 'error');
      assert.equal(options.headers.Authorization, 'Bearer fake-test-token');
      return { ok, status: 403, json: async () => ({ projectStatus: { status } }) };
    } });
  assert.equal((await query('OK')).status, 'passed');
  assert.equal((await query('ERROR')).status, 'failed');
  assert.equal((await query('WARN')).status, 'failed');
  assert.equal((await query('NONE')).status, 'pending');
  assert.equal((await query('OK', false)).status, 'pending');
  assert.equal((await query('UNKNOWN')).status, 'pending');
});
