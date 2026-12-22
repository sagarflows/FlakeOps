import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { identifyTests, identityVersion, indexTests, registrations } from './test-identity.mjs';

import { dockerProjectRoot, loadDockerSpec, runDockerJest } from './docker-execution.mjs';

export function executionIdentity() {
  return loadDockerSpec()?.identity;
}

export function resolveJest(project) {
  const docker = loadDockerSpec();
  if (docker) return { version: docker.jestVersion, bin: null, execution: docker.identity };
  const require = createRequire(join(project, 'package.json'));
  const manifestPath = require.resolve('jest/package.json');
  const { version } = require(manifestPath);
  const [major, minor] = version.split('.').map(Number);
  if (major < 29 || (major === 29 && minor < 7)) {
    throw new Error(`Jest ${version} is unsupported; install Jest 29.7 or newer in the project.`);
  }
  return { version, bin: require.resolve('jest/bin/jest') };
}

function suiteSource(project, file, docker, insertionLine, startTime) {
  if (!file || isAbsolute(file) || file.split(sep).some(part => ['..', '.git', 'node_modules'].includes(part)) ||
      !/\.[cm]?[jt]sx?$/.test(file) || (docker && !docker.files.includes(file))) return null;
  const path = resolve(project, file);
  try {
    const entry = lstatSync(path);
    if (!entry.isFile() || entry.nlink !== 1 || entry.size > 2_000_000 || entry.ctimeMs > startTime ||
        realpathSync(path) !== path) return null;
    const lines = readFileSync(path, 'utf8').split('\n');
    const after = lstatSync(path);
    if (entry.dev !== after.dev || entry.ino !== after.ino || entry.ctimeMs !== after.ctimeMs) return null;
    // Only callers that have already proven a setup-only patch supply this map.
    if (insertionLine !== undefined) lines.splice(insertionLine - 1, 1);
    return lines.join('\n');
  } catch {
    return null;
  }
}

export function runJest(project, bin, seed, env = process.env, insertions = new Map(), identityProject = project) {
  const temp = mkdtempSync(join(tmpdir(), 'flakeops-jest-'));
  const output = join(temp, 'jest.json');
  const startTime = performance.timeOrigin + performance.now();
  const startedAt = new Date(startTime).toISOString();
  try {
    const args = ['--runInBand', '--randomize', `--seed=${seed}`, '--showSeed', '--ci', '--bail=0',
      '--watch=false', '--watchAll=false', '--no-colors', '--testLocationInResults'];
    const docker = loadDockerSpec();
    if (Boolean(docker) !== (bin === null)) throw new Error('Jest execution mode changed.');
    const { status: exitCode, signal, error: failure, stdout, stderr } = docker
      ? runDockerJest(project, docker, args)
      : spawnSync(process.execPath, [bin, ...args, '--json', `--outputFile=${output}`], {
        cwd: project, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 300_000, killSignal: 'SIGKILL', maxBuffer: 16 * 1024 * 1024,
      });
    let result;
    try {
      if (failure) throw failure;
      if (signal) throw new Error(`Jest terminated with ${signal}`);
      if (![0, 1].includes(exitCode)) throw new Error(`Unexpected Jest exit code: ${exitCode}`);
      result = JSON.parse(docker ? stdout : readFileSync(output, 'utf8'));
      if (!Array.isArray(result.testResults) || !result.testResults.length || result.wasInterrupted) {
        throw new Error('Jest did not finish any suites');
      }
    } catch (error) {
      throw new Error(`Seed ${seed} did not produce a usable Jest result: ${error.message}\n${stderr || stdout}`);
    }
    const executionId = randomUUID();
    const suites = result.testResults.map((suite, index) => {
      const file = relative(docker ? dockerProjectRoot : project, suite.name);
      const insertionLine = insertions.get(file);
      const source = suiteSource(project, file, docker, insertionLine, startTime);
      const revision = source === null ? null : createHash('sha256').update(source).digest('hex');
      const tests = identifyTests(identityProject, file, suite.assertionResults, registrations(source, file),
        `${executionId}:${index}`, insertionLine);
      return { file, revision, status: suite.status, errorLog: suite.message || null, tests };
    });
    return { seed, executionId, startedAt, finishedAt: new Date().toISOString(), exitCode, stdout: docker ? '' : stdout, stderr, suites };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

export function buildReport(config, runs) {
  const byId = new Map();
  const ambiguities = [];
  const ambiguousGroups = new Set();
  const revisions = new Map();
  for (const run of runs) {
    const { seed } = run;
    for (const { file, revision } of run.suites) {
      if (!revisions.has(file)) revisions.set(file, new Set());
      revisions.get(file).add(revision);
    }
    const { identified, ambiguous } = indexTests(run);
    for (const test of ambiguous) {
      ambiguousGroups.add(test.group);
      ambiguities.push({ seed, ...test });
    }
    for (const { id, group, file, name, revision, status, errors, executionId } of identified.values()) {
      if (!byId.has(id)) byId.set(id, { id, group, file, name, revision, observations: [] });
      byId.get(id).observations.push({ seed, status, errors, executionId });
    }
  }
  const summary = { flaky: 0, consistentlyFailing: 0, consistentlyPassing: 0, insufficientEvidence: 0 };
  const tests = [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
  for (const test of tests) {
    const seen = new Map(test.observations.map(observation => [observation.seed, observation]));
    test.observations = config.seeds.map(seed => seen.get(seed) ?? { seed, status: 'missing', errors: [] });
    const statuses = test.observations.map(({ status }) => status);
    const varied = statuses.includes('passed') && statuses.includes('failed');
    test.ambiguity = revisions.get(test.file).size > 1 ? 'source-changed' :
      ambiguousGroups.has(test.group) ? 'unresolved-registration-group' : null;
    if (test.ambiguity || statuses.some(status => status !== 'passed' && status !== 'failed')) {
      test.classification = 'insufficientEvidence';
    } else if (varied) test.classification = 'flaky';
    else if (statuses.every(status => status === 'failed')) test.classification = 'consistentlyFailing';
    else if (statuses.every(status => status === 'passed')) test.classification = 'consistentlyPassing';
    else test.classification = 'insufficientEvidence';
    summary[test.classification]++;
  }
  return {
    ...config, identityVersion, generatedAt: new Date().toISOString(), summary, tests, ambiguities,
    runs: runs.map(({ suites, ...run }) => ({
      ...run, suites: suites.map(({ tests, ...suite }) => ({ ...suite, testCount: tests.length })),
    })),
  };
}
