import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { collectSources } from './investigation-evidence.mjs';
import { repairOptions } from './repair-policy.mjs';
import { applyVerifiedPatch, compareRuns } from './validation-policy.mjs';
import { resolveJest, runJest } from './results.mjs';
import { fileURLToPath } from 'node:url';

function fixture(t) {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'flakeops-ts-'));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  const file = 'counter.test.ts';
  const source = `import * as Fixture from './counter';

test('observes the selected value', () => {
  const expected: number = 4;
  expect(Fixture.get()).toBe(expected);
});

test('can select a value', () => {
  Fixture.select(4);
  expect(Fixture.get()).toBe(4);
});
`;
  writeFileSync(join(project, file), source);
  writeFileSync(join(project, 'counter.ts'), `let state: { value: number } = { value: 0 };
export function select(value: number): void { state.value = value; }
export function get(): number { return state.value; }
`);
  const name = 'observes the selected value';
  return { project, source, item: { file, name, id: JSON.stringify([file, name]) } };
}

const plan = { destination: 'test', setup: 'Fixture.select(4)' };

test('TypeScript Repair proposes only a verified fixture call and Validator applies only that insertion', t => {
  const { project, source, item } = fixture(t);
  assert.deepEqual(collectSources(project, item.file).map(entry => entry.file), [item.file, 'counter.ts']);
  const options = repairOptions(project, item);
  assert.deepEqual(options.choices.map(choice => choice.setup), [plan.setup]);
  const patched = options.apply(plan);
  assert.equal(patched.replace('  Fixture.select(4);\n  const expected', '  const expected'), source);
  assert.throws(() => options.apply({ ...plan, setup: 'Fixture.select(5)' }), /setup-only/);
  assert.throws(() => options.apply({ ...plan, setup: 'jest.retryTimes(3)' }), /setup-only/);
  const after = join(project, 'after.ts');
  writeFileSync(after, patched);
  const diff = spawnSync('git', ['diff', '--no-index', '--no-ext-diff', '--', item.file, 'after.ts'], { cwd: project, encoding: 'utf8' });
  assert.equal(diff.status, 1);
  const patch = diff.stdout.replace(` b/after.ts`, ` b/${item.file}`).replace(`+++ b/after.ts`, `+++ b/${item.file}`);
  assert.throws(() => applyVerifiedPatch(project, item, plan, patch.replace('+  Fixture.select(4);', '+  Fixture.select(5);')), /differs/);
  writeFileSync(options.file, source);
  assert.throws(() => applyVerifiedPatch(project, item, plan, patch.replace('+++ b/counter.test.ts', '+++ b/other.ts')), /exactly/);
  applyVerifiedPatch(project, item, plan, patch);
  assert.equal(readFileSync(options.file, 'utf8'), patched);
});

test('same-named TypeScript tests keep distinct identities under randomization and after a verified insertion', t => {
  const { project, item, source } = fixture(t);
  const typedTest = source.replace("import * as Fixture from './counter';", "const Fixture = require('./counter.cjs');")
    .replace('can select a value', item.name);
  writeFileSync(join(project, item.file), typedTest);
  writeFileSync(join(project, 'counter.cjs'), `let state = { value: 0 };
function select(value) { state.value = value; }
function get() { return state.value; }
module.exports = { select, get };\n`);
  writeFileSync(join(project, 'package.json'), JSON.stringify({ jest: { transform: { '^.+\\.ts$': '<rootDir>/transform.cjs' } } }));
  writeFileSync(join(project, 'transform.cjs'), `const { stripTypeScriptTypes } = require('node:module');
module.exports = { process(source) { return { code: stripTypeScriptTypes(source) }; } };\n`);
  symlinkSync(fileURLToPath(new URL('../js-tod-sample/node_modules', import.meta.url)), join(project, 'node_modules'), 'dir');
  const jest = resolveJest(project);
  const seeds = [1, 2, 3, 4];
  const execute = insertions => seeds.map(seed => runJest(project, jest.bin, seed, process.env, insertions));
  const before = execute();
  const failed = before.flatMap(run => run.suites.flatMap(suite => suite.tests)).find(entry => entry.status === 'failed');
  assert.ok(failed);
  assert.ok(before.every(run => new Set(run.suites[0].tests.map(entry => entry.id)).size === 2));
  assert.ok(new Set(before.map(run => run.suites[0].tests[0].id)).size === 2, 'randomized order changes');
  assert.throws(() => repairOptions(project, item), /No unique supported/);
  const options = repairOptions(project, { ...item, id: failed.id });
  writeFileSync(options.file, options.apply(plan));
  const result = compareRuns(before, execute(new Map([[item.file, options.insertionLine(plan)]])), new Set([failed.id]));
  assert.equal(result.status, 'passed', JSON.stringify(result.summary));
  assert.deepEqual(result.summary.repairedTargets, [failed.id]);
  assert.deepEqual(result.summary.regressedTests, []);
});

test('TypeScript Repair refuses shadowed namespace bindings and type-only imports', t => {
  const { project, source, item } = fixture(t);
  const path = join(project, item.file);
  writeFileSync(path, source.replace('  const expected', '  const Fixture = other;\n  const expected'));
  assert.throws(() => repairOptions(project, item), /No existing, supported fixture/);
  writeFileSync(path, source.replace('import * as', 'import type * as'));
  assert.throws(() => repairOptions(project, item), /No existing, supported fixture/);
});
