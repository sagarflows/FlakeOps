import { readFileSync, realpathSync, statSync } from 'node:fs';
import { failureSignature, readRegularFile } from './safe-paths.mjs';
import { createRequire } from 'node:module';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { runJest } from './results.mjs';
import { findTest, identityVersion, keyParts } from './test-identity.mjs';
import { localTypeScriptSource } from './repair-policy.mjs';

const localImports = /\b(?:require\s*\(\s*|(?:import|export)[^;\n]*?\bfrom\s+|import\s*)(['"])(\.\.?\/[^'"\n]+)\1/g;
const sourceExtension = /\.[cm]?[jt]sx?$/;

export function collectSources(project, file) {
  const source = resolve(project, file);
  const offset = relative(project, source);
  if (isAbsolute(file) || isAbsolute(offset) || offset === '..' || offset.startsWith(`..${sep}`)) {
    throw new Error(`Test source is not a supported local project file: ${file}`);
  }
  const queue = [source];
  const seen = new Set();
  const sources = [];
  let remaining = 6_000;
  while (queue.length && sources.length < 6 && remaining > 0) {
    const path = realpathSync(queue.shift());
    const relativePath = relative(project, path);
    if (isAbsolute(relativePath) || relativePath === '..' || relativePath.startsWith(`..${sep}`) ||
        relativePath.split(sep).includes('node_modules') || !sourceExtension.test(path)) {
      if (!sources.length) throw new Error(`Test source is not a supported local project file: ${file}`);
      continue;
    }
    if (seen.has(path) || !statSync(path).isFile()) continue;
    seen.add(path);
    if (statSync(path).size > 256_000) {
      if (!sources.length) throw new Error(`Test source exceeds the investigation size limit: ${file}`);
      continue;
    }
    const text = readFileSync(path, 'utf8');
    const excerpt = text.slice(0, remaining);
    remaining -= excerpt.length;
    sources.push({ id: `source-${sources.length + 1}`, file: relativePath, truncated: excerpt.length < text.length,
      lines: excerpt.split(/\r?\n/).map((line, i) => `${i + 1}: ${line}`).join('\n') });
    const require = createRequire(path);
    for (const [, , specifier] of excerpt.matchAll(localImports)) {
      const typed = path.endsWith('.ts') ? localTypeScriptSource(path, specifier) : null;
      if (typed) queue.push(typed);
      else try { queue.push(require.resolve(specifier)); } catch { /* aliases and transformed imports are not resolved here */ }
    }
  }
  if (!sources.length) throw new Error(`No source found for ${file}`);
  if (queue.some(path => !seen.has(path))) sources.at(-1).budgetExhausted = true;
  return sources;
}

export function collectReproduction(test, runSeed) {
  const attempts = ['passed', 'failed'].map(expected => {
    const recorded = test.observations.find(observation => observation.status === expected);
    if (!recorded) return { id: `replay-${expected}`, expected, status: 'unavailable' };
    const { seed } = recorded;
    try {
      const run = runSeed(seed);
      const suite = run.suites.find(suite => suite.file === test.file);
      const candidate = findTest(run, test.id);
      const target = candidate?.revision === test.revision ? candidate : undefined;
      return { id: `replay-${expected}`, seed, expected, status: target?.status ?? 'missing',
        exitCode: run.exitCode, errors: target?.errors ?? [], suiteError: target ? null : suite?.errorLog ?? null,
        reportedOrder: suite?.tests.map(({ name }) => name) ?? [] };
    } catch (error) {
      return { id: `replay-${expected}`, seed, expected, status: 'error', error: error.message };
    }
  });
  const failed = attempts[1];
  const recordedFailure = test.observations.find(item => item.seed === failed.seed && item.status === 'failed');
  const signature = failureSignature;
  const original = recordedFailure?.errors?.map(signature).filter(Boolean);
  const replay = failed.errors?.map(signature).filter(Boolean);
  const failureMatchesDetector = original?.length && replay?.length
    ? original.length === replay.length && original.every((message, index) => message === replay[index])
    : null;
  return { reproduced: attempts.every(attempt => attempt.expected === attempt.status), failureMatchesDetector, attempts };
}

export function runCache(project, jest) {
  const cache = new Map();
  return seed => {
    if (!cache.has(seed)) {
      console.log(`Replaying full Jest suite with seed ${seed}.`);
      try { cache.set(seed, { run: runJest(project, jest.bin, seed) }); }
      catch (error) { cache.set(seed, { error }); }
    }
    const { run, error } = cache.get(seed);
    if (error) throw error;
    return run;
  };
}

export function loadDetectionReport(path) {
  const report = JSON.parse(readRegularFile(path));
  if (report?.schemaVersion !== 1 || typeof report.project !== 'string' ||
      typeof report.jestVersion !== 'string' || !Array.isArray(report.tests) || !Array.isArray(report.seeds)) {
    throw new Error('Expected a FlakeOps detector report with schemaVersion 1.');
  }
  if (report.identityVersion !== identityVersion || !Array.isArray(report.ambiguities)) {
    throw new Error('Unsupported detector identity version; rerun detection in a fresh output directory.');
  }
  const blockedGroups = new Set(report.ambiguities.map(test => test.group));
  const flaky = report.tests.filter(test => test?.classification === 'flaky');
  const ids = new Set();
  for (const test of flaky) {
    const key = typeof test.id === 'string' && keyParts(test.id);
    if (!key || key.project !== report.project || key.file !== test.file || test.ambiguity || blockedGroups.has(test.group) ||
        !/^[a-f0-9]{64}$/.test(test.revision) || ids.has(test.id) || typeof test.file !== 'string' ||
        typeof test.name !== 'string' || !Array.isArray(test.observations) ||
        !test.observations.every(item => item && report.seeds.includes(item.seed) && Number.isInteger(item.seed) &&
          item.seed >= -2147483648 && item.seed <= 2147483647 && typeof item.status === 'string' &&
          Array.isArray(item.errors) && item.errors.every(error => typeof error === 'string')) ||
        new Set(test.observations.map(item => item.seed)).size !== new Set(report.seeds).size ||
        test.observations.length !== report.seeds.length ||
        test.observations.some(({ status }) => status !== 'passed' && status !== 'failed') ||
        !['passed', 'failed'].every(status => test.observations.some(item => item.status === status))) {
      throw new Error('Detector report contains an invalid flaky test or its observations.');
    }
    ids.add(test.id);
  }
  return { report, flaky };
}
