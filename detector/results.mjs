import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';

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

export function runJest(project, bin, seed, env = process.env) {
  const temp = mkdtempSync(join(tmpdir(), 'flakeops-jest-'));
  const output = join(temp, 'jest.json');
  const startedAt = new Date().toISOString();
  try {
    const args = ['--runInBand', '--randomize', `--seed=${seed}`, '--showSeed', '--ci', '--bail=0',
      '--watch=false', '--watchAll=false', '--no-colors'];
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
      result = JSON.parse(docker ? stdout : readFileSync(output, 'utf8'));
      if (!Array.isArray(result.testResults) || !result.testResults.length || result.wasInterrupted) {
        throw new Error('Jest did not finish any suites');
      }
    } catch (error) {
      throw new Error(`Seed ${seed} did not produce a usable Jest result: ${error.message}\n${stderr || stdout}`);
    }
    const ids = new Set();
    const suites = result.testResults.map(suite => {
      const file = relative(docker ? dockerProjectRoot : project, suite.name);
      const tests = suite.assertionResults.map(test => {
        const id = JSON.stringify([file, ...test.ancestorTitles, test.title]);
        if (ids.has(id)) throw new Error(`Seed ${seed} has ambiguous duplicate Jest test identity: ${id}`);
        ids.add(id);
        return { id, name: test.fullName, status: test.status, errors: test.failureMessages ?? [] };
      });
      return { file, status: suite.status, errorLog: suite.message || null, tests };
    });
    return { seed, startedAt, finishedAt: new Date().toISOString(), exitCode, stdout: docker ? '' : stdout, stderr, suites };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

export function buildReport(config, runs) {
  const byId = new Map();
  for (const { seed, suites } of runs) {
    for (const { file, tests } of suites) {
      for (const { id, name, status, errors } of tests) {
        if (!byId.has(id)) byId.set(id, { id, file, name, observations: [] });
        byId.get(id).observations.push({ seed, status, errors });
      }
    }
  }
  const summary = { flaky: 0, consistentlyFailing: 0, consistentlyPassing: 0, insufficientEvidence: 0 };
  const tests = [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
  for (const test of tests) {
    const seen = new Map(test.observations.map(observation => [observation.seed, observation]));
    test.observations = config.seeds.map(seed => seen.get(seed) ?? { seed, status: 'missing', errors: [] });
    const statuses = test.observations.map(({ status }) => status);
    const varied = statuses.includes('passed') && statuses.includes('failed');
    if (varied) test.classification = 'flaky';
    else if (statuses.every(status => status === 'failed')) test.classification = 'consistentlyFailing';
    else if (statuses.every(status => status === 'passed')) test.classification = 'consistentlyPassing';
    else test.classification = 'insufficientEvidence';
    summary[test.classification]++;
  }
  return {
    ...config, generatedAt: new Date().toISOString(), summary, tests,
    runs: runs.map(({ suites, ...run }) => ({
      ...run, suites: suites.map(({ tests, ...suite }) => ({ ...suite, testCount: tests.length })),
    })),
  };
}
