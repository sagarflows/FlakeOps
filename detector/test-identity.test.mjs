import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildReport, resolveJest, runJest } from './results.mjs';
import { repairOptions } from './repair-policy.mjs';
import { identifyTests, indexTests, keyParts, registrations } from './test-identity.mjs';
import { compareRuns } from './validation-policy.mjs';

const project = '/logical/example';
const file = 'identity.test.js';
const seeds = [1, 2];
const source = `test('same', () => {});\ntest('same', () => {});\ntest('control', () => {});`;
const assertion = (title, line, status = 'passed') => ({ title, fullName: title, ancestorTitles: [],
  status, location: { line, column: 1 }, failureMessages: status === 'failed' ? ['failure'] : [] });
function run(seed, assertions, text = source, revision = 'original') {
  const tests = identifyTests(project, file, assertions, registrations(text, file), `run-${seed}`);
  return { seed, suites: [{ file, revision, status: 'passed', tests }] };
}

test('duplicate names have distinct declaration identities and execution IDs are never join keys', () => {
  const first = run(1, [assertion('same', 1, 'failed'), assertion('same', 2)]);
  const second = run(2, [assertion('same', 2), assertion('same', 1, 'failed')]);
  const [a, b] = first.suites[0].tests;
  assert.notEqual(a.id, b.id);
  assert.equal(a.id, second.suites[0].tests[1].id);
  assert.notEqual(a.executionId, second.suites[0].tests[1].executionId);
  const report = buildReport({ seeds }, [first, second]);
  assert.equal(report.summary.consistentlyFailing, 1);
  assert.equal(report.summary.consistentlyPassing, 1);
  assert.equal(report.summary.flaky, 0);
});

test('duplicate locations preserve each outcome and reject validation without hiding independent tests', () => {
  const first = run(1, [assertion('same', 1), assertion('same', 1, 'failed'), assertion('control', 3)]);
  const second = run(2, [assertion('same', 1, 'failed'), assertion('same', 1), assertion('control', 3)]);
  const report = buildReport({ seeds }, [first, second]);
  assert.equal(report.summary.flaky, 0);
  assert.equal(report.summary.consistentlyPassing, 1);
  assert.equal(report.ambiguities.length, 4);
  assert.equal(new Set(report.ambiguities.map(test => test.executionId)).size, 4);
  assert.deepEqual(report.ambiguities.map(test => test.status), ['passed', 'failed', 'failed', 'passed']);
  assert.equal(compareRuns([first, second], [first, second], new Set()).status, 'rejected');
  assert.throws(() => repairOptions(project, report.ambiguities[0]), /Ambiguous identities/);
});

test('identical parameters are ambiguous; distinct stable parameters do not depend on row order', () => {
  const text = "test.each([[1], [1], [2]])('value %i', () => {});";
  const result = run(1, [assertion('value 1', 1), assertion('value 2', 1), assertion('value 1', 1, 'failed')], text);
  const { identified, ambiguous } = indexTests(result);
  assert.deepEqual(ambiguous.map(test => test.status), ['passed', 'failed']);
  const [id] = identified.keys();
  assert.deepEqual(keyParts(id).parameters, [2]);
  const reordered = run(2, [assertion('value 2', 1)], text.replace('[[1], [1], [2]]', '[[2], [1], [1]]'));
  assert.equal(reordered.suites[0].tests[0].id, id);
  const numbered = run(1, [assertion('row 0', 1), assertion('row 1', 1)], "test.each([[1], [1]])('row %#', () => {});");
  assert.deepEqual(indexTests(numbered).ambiguous.map(test => test.ambiguity), ['identical-parameters', 'identical-parameters']);
});

test('random registration via a shared call site is not correlated by result order, even with unique rendered names', t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'flakeops-identity-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  symlinkSync(fileURLToPath(new URL('../js-tod-sample/node_modules', import.meta.url)), join(dir, 'node_modules'), 'dir');
  writeFileSync(join(dir, 'package.json'), '{}');
  writeFileSync(join(dir, file), `
const rows = jest.getSeed() % 2 ? [1, 2] : [2, 1];
for (const row of rows) test('dynamic ' + row, () => expect(row).toBe(1));
test.each([[1], [1], [2]])('value %i', row => expect(row).toBe(1));
test('control', () => expect(true).toBe(true));
`);
  const jest = resolveJest(dir);
  const report = buildReport({ seeds }, seeds.map(seed => runJest(dir, jest.bin, seed)));
  assert.equal(report.summary.flaky, 0);
  assert.equal(report.summary.consistentlyPassing, 1);
  assert.equal(report.summary.consistentlyFailing, 1);
  assert.equal(report.ambiguities.length, 8);
  assert.equal(report.ambiguities.filter(test => test.name.startsWith('dynamic')).length, 4);
});

test('source changes do not manufacture a flake or satisfy regression validation', () => {
  const a = run(1, [assertion('control', 3, 'passed')]);
  const b = run(2, [assertion('control', 3, 'failed')]);
  const changed = run(2, [assertion('control', 4)], `// shifted\n${source}`, 'modified');
  const [target] = a.suites[0].tests;
  assert.equal(changed.suites[0].tests[0].id, target.id);
  const drift = run(2, [assertion('control', 4, 'failed')], `// shifted\n${source}`, 'modified');
  const report = buildReport({ seeds }, [a, drift]);
  assert.equal(report.tests[0].ambiguity, 'source-changed');
  assert.equal(report.summary.flaky, 0);
  const unchanged = run(2, [assertion('control', 3)]);
  assert.equal(compareRuns([a, b], [a, unchanged], new Set([target.id])).status, 'passed');
  const outcome = compareRuns([a, b], [a, changed], new Set([target.id]));
  assert.equal(outcome.status, 'rejected');
  assert.ok(outcome.tests[0].regressions.some(entry => entry.reason === 'source-changed'));
  assert.equal(compareRuns([a, b], [a, unchanged], new Set([target.id]), new Map([[target.id, 'old']])).status, 'rejected');
});
