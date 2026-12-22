import { spawnSync } from 'node:child_process';
import { failureSignature, fixedGit } from './safe-paths.mjs';

const signatures = errors => new Set(errors.map(failureSignature));
import { readFileSync } from 'node:fs';
import { repairOptions } from './repair-policy.mjs';
import { indexTests } from './test-identity.mjs';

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
  return options.insertionLine(plan);
}

const executable = new Set(['passed', 'failed']);
const active = new Set(['passed', 'failed', 'pending', 'skipped', 'todo', 'disabled']);
const suiteErrors = run => run.suites.filter(suite => !suite.tests.length && suite.status === 'failed');

export function compareRuns(before, after, targetIds, expectedRevisions = new Map()) {
  if (!before.length || before.length !== after.length || before.some((run, i) => run.seed !== after[i].seed) ||
      new Set(before.map(run => run.seed)).size !== before.length) throw new Error('Runs must have aligned distinct seeds.');
  const ambiguities = [];
  const revisions = new Map();
  const index = (run, phase) => {
    for (const { file, revision } of run.suites) {
      if (!revisions.has(file)) revisions.set(file, new Set());
      revisions.get(file).add(revision);
    }
    const { identified, ambiguous } = indexTests(run);
    for (const test of ambiguous) ambiguities.push({ ...test, seed: run.seed, phase });
    return identified;
  };
  const indexed = before.map((run, i) => [run.seed, index(run, 'before'), index(after[i], 'after')]);
  const ids = new Set([...targetIds, ...indexed.flatMap(([, a, b]) => [...a.keys(), ...b.keys()])]);
  const tests = [];
  for (const id of [...ids].sort((a, b) => (a < b ? -1 : Number(a > b)))) {
    const first = indexed.map(([, a, b]) => a.get(id) ?? b.get(id)).find(Boolean);
    const target = targetIds.has(id);
    const observation = test => ({ status: test?.status ?? 'missing', errors: test?.errors ?? [],
      executionId: test?.executionId, revision: test?.revision });
    const observations = indexed.map(([seed, a, b]) => ({ seed,
      before: observation(a.get(id)), after: observation(b.get(id)),
    }));
    const all = (phase, status) => observations.every(observation => observation[phase].status === status);
    const preexistingConsistentlyFailing = all('before', 'failed');
    const regressions = observations.flatMap(({ seed, before: prior, after: next }) => {
      if (!active.has(prior.status) || !active.has(next.status)) return [{ seed, reason: 'missing-or-unknown-test' }];
      if (next.status === 'failed' && prior.status !== 'failed') return [{ seed, reason: 'new-failure' }];
      if (prior.status === 'failed' && next.status === 'failed') {
        const previous = signatures(prior.errors);
        const current = signatures(next.errors);
        if (previous.size !== current.size || [...current].some(error => !previous.has(error))) {
          return [{ seed, reason: 'changed-failure' }];
        }
      }
      if (executable.has(prior.status) && !executable.has(next.status)) return [{ seed, reason: 'new-skip' }];
      return [];
    });
    const changed = revisions.get(first?.file)?.size > 1 ||
      (expectedRevisions.has(id) && first?.revision !== expectedRevisions.get(id));
    if (changed) regressions.push({ reason: 'source-changed' });
    tests.push({ id, file: first?.file ?? null, name: first?.name ?? null, target, preexistingConsistentlyFailing,
      stillConsistentlyFailing: preexistingConsistentlyFailing && all('after', 'failed') &&
        !regressions.some(({ reason }) => reason === 'changed-failure'),
      targetPassesAllSeeds: target ? !changed && all('after', 'passed') : null,
      baselineFlakeReproduced: target ? !changed && observations.every(({ before }) => executable.has(before.status)) && ['passed', 'failed'].every(status =>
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
      !summary.regressedTests.length && !runErrors.length && !ambiguities.length
    ? 'passed' : 'rejected';
  return { status, summary, tests, runErrors, ambiguities };
}
