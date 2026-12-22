import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { approvalToken, mayRepair, parseProposal } from './repair.mjs';
import { repairOptions } from './repair-policy.mjs';
import { collectReproduction, collectSources } from './investigation-evidence.mjs';
import { buildReport, resolveJest, runJest } from './results.mjs';

const project = realpathSync(fileURLToPath(new URL('../js-tod-sample', import.meta.url)));
const counter = ['tests/03-describe-order.test.js', 'dependent (requires counter === 1)', 'counter observed as 1'];
const name = ['tests/04-test-order.test.js', 'test-level order dependency', 'use name (expects alpha)'];
const caseFor = ([file, ...names]) => ({ file, id: JSON.stringify([file, ...names]), name: names.join(' '), humanReview: true,
  evidence: { reproduction: { attempts: [{ status: 'failed', errors: [`Error\n    at Object.<anonymous> (${file}:${file === counter[0] ? 24 : 10}:13)`] }] } } });

test('accepts only a JSON proposal containing the two supported fields', () => {
  const payload = '{"destination":"test","setup":"S.setName(\\"alpha\\")"}';
  assert.deepEqual(parseProposal(`\`\`\`json\n${payload}\n\`\`\``), { destination: 'test', setup: 'S.setName("alpha")' });
  assert.throws(() => parseProposal(`${payload}\nAnd a command.`), SyntaxError);
  assert.throws(() => parseProposal('{"destination":"test","setup":"x","command":"x"}'), /setup-only/);
});

test('approval is explicit and scoped to one case in one exact report', () => {
  const item = caseFor(counter);
  const token = approvalToken('report', item);
  assert.notEqual(token, approvalToken('report', caseFor(name)));
  assert.notEqual(token, approvalToken('new report', item));
  assert.equal(mayRepair(item, token, []), false);
  assert.equal(mayRepair(item, token, [approvalToken('report', caseFor(name))]), false);
  assert.equal(mayRepair(item, token, [token]), true);
  assert.equal(mayRepair({ ...item, humanReview: false }, token, []), true);
});

test('only transplants an existing fixture mutation into the owning test or hook', () => {
  for (const [identity, destination, setup, expected] of [
    [counter, 'beforeAll', 'S.reset(); S.inc()', '    S.reset(); S.inc();\n    if (S.get().counter !== 1)'],
    [name, 'test', 'S.setName("alpha")', '    S.setName("alpha");\n    expect(S.get().name).toBe("alpha"); //'],
  ]) {
    const options = repairOptions(project, caseFor(identity));
    const candidate = options.apply({ destination, setup });
    assert.ok(candidate.includes(expected));
    const old = options.source.split('\n');
    const added = candidate.split('\n');
    const difference = added.findIndex((line, index) => line !== old[index]);
    assert.ok(difference >= 0);
    assert.equal(added.splice(difference, 1)[0].trim(), `${setup};`);
    assert.deepEqual(added, old);
    assert.equal(readFileSync(options.file, 'utf8'), options.source);
  }
});

test('a shadowed CommonJS donor cannot authorize a fixture mutation', t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'flakeops-shadowed-donor-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const folder of ['src', 'tests']) cpSync(join(project, folder), join(dir, folder), { recursive: true });
  const item = caseFor(name);
  const path = join(dir, item.file);
  const original = readFileSync(path, 'utf8');
  const shadowed = original.replace('S.setName("alpha");', 'const S = { setName() {} }; S.setName("alpha");');
  assert.notEqual(shadowed, original);
  writeFileSync(path, shadowed);
  assert.throws(() => repairOptions(dir, item), /No existing, supported fixture/);
  writeFileSync(path, original);
  assert.ok(repairOptions(dir, item).choices.some(choice => choice.setup === 'S.setName("alpha")'));
});

test('rejects order forcing, assertion edits, deletion, skips and arbitrary statements', () => {
  const options = repairOptions(project, caseFor(name));
  assert.throws(() => repairOptions(project, caseFor(counter)).apply({ destination: 'test', setup: 'S.reset(); S.inc()' }), /allowed setup-only/);
  for (const setup of ['S.setName("beta")', 'expect(true).toBe(true)', 'return', 'jest.retryTimes(3)',
    'test.skip("flake")', 'S.setName("alpha"); return', '']) {
    assert.throws(() => options.apply({ destination: 'test', setup }), /allowed setup-only/);
  }
  assert.throws(() => options.apply({ destination: 'beforeAll', setup: 'S.setName("alpha")' }), /allowed setup-only/);
  assert.throws(() => repairOptions(project, { ...caseFor(name), file: '../src/state.js' }), /Unsupported test path/);
  assert.throws(() => repairOptions(project, { ...caseFor(name), file: 'src/state.js' }), /identity mismatch/);
});

test('approved CLI fixture proposals produce applicable diffs without changing original files', t => {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), 'flakeops-repair-test-')));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const jest = resolveJest(project);
  const seeds = [1, 2];
  const runs = seeds.map(seed => runJest(project, jest.bin, seed));
  const detector = buildReport({ schemaVersion: 1, project, seeds, jestVersion: jest.version }, runs);
  const detectorReport = join(temp, 'detection.json');
  const investigation = join(temp, 'investigation.json');
  writeFileSync(detectorReport, JSON.stringify(detector));
  const flaky = detector.tests.filter(item => item.classification === 'flaky');
  assert.equal(flaky.length, 2);
  const investigations = flaky.map(item => ({ ...item, humanReview: true, evidence: {
    sources: collectSources(project, item.file), detectorObservations: item.observations,
    reproduction: collectReproduction(item, seed => runs.find(run => run.seed === seed)),
  } }));
  const raw = JSON.stringify({ schemaVersion: 1, project, detectorReport, jestVersion: jest.version, investigations });
  writeFileSync(investigation, raw);
  const before = new Map([...flaky.map(item => item.file), 'src/state.js'].map(file => [file, readFileSync(join(project, file))]));
  // Deliberate test double for the external CLI, not a source of live repair artifacts.
  writeFileSync(join(temp, 'tirion'), `#!/usr/bin/env node
const fs = require('node:fs');
const assert = require('node:assert/strict');
const args = process.argv.slice(2);
assert.ok(args.includes('fail-on-ask'));
assert.ok(args.includes('--in-process'));
const prompt = fs.readFileSync(0, 'utf8');
const plan = prompt.includes('counter observed as 1')
  ? { destination: 'beforeAll', setup: 'S.reset(); S.inc()' }
  : { destination: 'test', setup: 'S.setName("alpha")' };
fs.writeFileSync(args[args.indexOf('--output-last-message') + 1], JSON.stringify(plan));\n`, { mode: 0o700 });
  const cli = fileURLToPath(new URL('./repair.mjs', import.meta.url));
  const invocation = [cli, '--report', investigation, '--out', temp];
  const env = { ...process.env, FLAKEOPS_TIRION_BIN: join(temp, 'tirion') };
  const blocked = spawnSync(process.execPath, invocation, { env, encoding: 'utf8', timeout: 15_000 });
  assert.equal(blocked.status, 1, blocked.stderr);
  const blockedDir = readdirSync(temp).find(file => file.startsWith('repair-'));
  assert.deepEqual(readdirSync(join(temp, blockedDir)), ['repair-report.json']);
  const accepted = spawnSync(process.execPath, [...invocation, ...flaky.flatMap(item => ['--approve', approvalToken(raw, item)])],
    { env, encoding: 'utf8', timeout: 60_000 });
  assert.equal(accepted.status, 0, `${accepted.stderr}\n${accepted.stdout}`);
  const dir = join(temp, readdirSync(temp).find(file => file.startsWith('repair-') && file !== blockedDir));
  const output = JSON.parse(readFileSync(join(dir, 'repair-report.json'), 'utf8'));
  for (const item of output.cases) {
    assert.equal(item.status, 'proposed');
    assert.equal(item.explicitlyApproved, true);
    assert.deepEqual(item.baselineReplay.map(run => run.status), ['passed', 'failed']);
    assert.deepEqual(item.smokeReplay.map(run => run.status), ['passed', 'passed']);
    const check = spawnSync('git', ['apply', '--check', join(dir, item.diff)], { cwd: project, encoding: 'utf8' });
    assert.equal(check.status, 0, check.stderr);
  }
  const validator = fileURLToPath(new URL('./validate.mjs', import.meta.url));
  const validated = spawnSync(process.execPath, [validator, '--repair', join(dir, 'repair-report.json'), '--out', temp],
    { env, encoding: 'utf8', timeout: 150_000 });
  assert.equal(validated.status, 0, `${validated.stderr}\n${validated.stdout}`);
  const validationPath = /^Validation report: (.+?) \(Jest:/m.exec(validated.stdout)[1];
  const validation = JSON.parse(readFileSync(validationPath, 'utf8'));
  assert.equal(validation.completedRuns.length, 40);
  assert.equal(validation.summary.repairedTargets.length, 2);
  assert.equal(validation.summary.stillConsistentlyFailing.length, 1);
  assert.deepEqual(validation.summary.regressedTests, []);
  assert.equal(validation.sonarQualityGate.status, 'pending');
  assert.equal(validation.overallStatus, 'pending');
  const token = approvalToken(raw, flaky[0]);
  const retry = spawnSync(process.execPath, [...invocation, '--case', token, '--approve', token],
    { env, encoding: 'utf8', timeout: 60_000 });
  assert.equal(retry.status, 0, `${retry.stderr}\n${retry.stdout}`);
  const retryPath = /^Repair report: (.+)$/m.exec(retry.stdout)[1];
  const retried = JSON.parse(readFileSync(retryPath, 'utf8'));
  assert.deepEqual(retried.cases.map(item => item.id), [flaky[0].id]);
  for (const [file, bytes] of before) assert.deepEqual(readFileSync(join(project, file)), bytes);
});
