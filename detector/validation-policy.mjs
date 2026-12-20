import { spawnSync } from 'node:child_process';
import { fixedGit } from './safe-paths.mjs';
import { readFileSync } from 'node:fs';
import { repairOptions } from './repair-policy.mjs';

export function applyVerifiedPatch(copy, item, plan, patch) {
  const options = repairOptions(copy, item);
  const expected = options.apply(plan);
  const { file } = item;
  const lines = patch.split('\n');
  if (lines[0] !== `diff --git a/${file} b/${file}` ||
      !/^index [a-f0-9]+\.\.[a-f0-9]+ 100(?:644|755)$/.test(lines[1] ?? '') ||
      lines[2] !== `--- a/${file}` || lines[3] !== `+++ b/${file}` || lines.at(-1) !== '') {
    throw new Error('Patch must target exactly the approved existing test file, with no mode or path changes.');
  }
  const body = lines.slice(4, -1);
  const hunk = /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@(?: .*)?$/;
  if (!hunk.test(body[0] ?? '') || body.some(line => !hunk.test(line) && !/^[ +]/.test(line)) ||
      body.filter(line => line.startsWith('+')).length !== 1) {
    throw new Error('Patch must contain one setup insertion and no deletions or replacements.');
  }
  const apply = spawnSync(fixedGit(), ['apply', '--whitespace=error', '-'], {
    cwd: copy, input: patch, encoding: 'utf8', timeout: 10_000,
  });
  if (apply.status !== 0) throw new Error(`Patch did not apply cleanly: ${apply.error?.message ?? apply.stderr?.trim()}`);
  if (readFileSync(options.file, 'utf8') !== expected) {
    throw new Error('Patch content differs from the verified setup-only insertion.');
  }
}

const executable = new Set(['passed', 'failed']);
const active = new Set(['passed', 'failed', 'pending', 'skipped', 'todo', 'disabled']);
const testsInRun = run => new Map(run.suites.flatMap(suite => suite.tests.map(test => [test.id, { ...test, file: suite.file }])));
const suiteErrors = run => run.suites.filter(suite => !suite.tests.length && suite.status === 'failed');

export function compareRuns(before, after, targetIds) {
  if (!before.length || before.length !== after.length || before.some((run, i) => run.seed !== after[i].seed) ||
      new Set(before.map(run => run.seed)).size !== before.length) throw new Error('Runs must have aligned distinct seeds.');
  const indexed = before.map((run, i) => [run.seed, testsInRun(run), testsInRun(after[i])]);
  const ids = new Set([...targetIds, ...indexed.flatMap(([, a, b]) => [...a.keys(), ...b.keys()])]);
  const tests = [];
  for (const id of [...ids].sort((a, b) => (a < b ? -1 : Number(a > b)))) {
    const first = indexed.map(([, a, b]) => a.get(id) ?? b.get(id)).find(Boolean);
    const target = targetIds.has(id);
    const observations = indexed.map(([seed, a, b]) => ({ seed,
      before: { status: a.get(id)?.status ?? 'missing', errors: a.get(id)?.errors ?? [] },
      after: { status: b.get(id)?.status ?? 'missing', errors: b.get(id)?.errors ?? [] },
    }));
    const all = (phase, status) => observations.every(observation => observation[phase].status === status);
    const preexistingConsistentlyFailing = all('before', 'failed');
    const regressions = observations.flatMap(({ seed, before: prior, after: next }) => {
      if (!active.has(prior.status) || !active.has(next.status)) return [{ seed, reason: 'missing-or-unknown-test' }];
      if (next.status === 'failed' && prior.status !== 'failed') return [{ seed, reason: 'new-failure' }];
      if (executable.has(prior.status) && !executable.has(next.status)) return [{ seed, reason: 'new-skip' }];
      return [];
    });
    tests.push({ id, file: first?.file ?? null, name: first?.name ?? null, target, preexistingConsistentlyFailing,
      stillConsistentlyFailing: preexistingConsistentlyFailing && all('after', 'failed'),
      targetPassesAllSeeds: target ? all('after', 'passed') : null,
      baselineFlakeReproduced: target ? ['passed', 'failed'].every(status =>
        observations.some(observation => observation.before.status === status)) : null,
      observations, regressions });
  }
  const summary = {
    testCount: tests.length,
    repairedTargets: tests.filter(test => test.targetPassesAllSeeds).map(test => test.id),
    unresolvedTargets: tests.filter(test => test.targetPassesAllSeeds === false).map(test => test.id),
    unconfirmedBaselineTargets: tests.filter(test => test.baselineFlakeReproduced === false).map(test => test.id),
    preexistingConsistentlyFailing: tests.filter(test => test.preexistingConsistentlyFailing).map(test => test.id),
    stillConsistentlyFailing: tests.filter(test => test.stillConsistentlyFailing).map(test => test.id),
    regressedTests: tests.filter(test => test.regressions.length).map(test => test.id),
  };
  const runErrors = before.flatMap((run, i) => {
    const base = suiteErrors(run);
    const patched = suiteErrors(after[i]);
    return [...base.map(suite => ({ phase: 'before', seed: run.seed, file: suite.file, error: suite.errorLog })),
      ...patched.map(suite => ({ phase: 'after', seed: run.seed, file: suite.file, error: suite.errorLog }))];
  });
  const status = tests.length && !summary.unresolvedTargets.length && !summary.unconfirmedBaselineTargets.length &&
      !summary.regressedTests.length && !runErrors.length
    ? 'passed' : 'rejected';
  return { status, summary, tests, runErrors };
}
