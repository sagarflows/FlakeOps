import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runDockerJest } from './docker-execution.mjs';

function fixture(t) {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'flakeops-docker-test-'));
  t.after(() => rmSync(project, { force: true, recursive: true }));
  const lock = JSON.stringify({ packages: { 'node_modules/jest': { version: '29.7.0' } } });
  writeFileSync(join(project, 'package-lock.json'), lock);
  writeFileSync(join(project, 'package.json'), '{}');
  writeFileSync(join(project, 'fixture.test.js'), '// reviewed');
  writeFileSync(join(project, '.env'), 'NOT_FOR_DOCKER=example');
  return { project, spec: { docker: '/trusted/docker', socket: '/local/docker.sock', jestVersion: '29.7.0',
    image: `sha256:${'a'.repeat(64)}`, lock: createHash('sha256').update(lock).digest('hex'),
    files: ['package.json', 'package-lock.json', 'fixture.test.js'] } };
}

test('Docker uses only reviewed input, a clean environment, a local socket and bounded confinement', t => {
  const { project, spec } = fixture(t);
  const calls = [];
  const result = runDockerJest(project, spec, ['--seed=2'], (program, args, options) => {
    calls.push(args);
    assert.deepEqual(options.env, { PATH: '/usr/bin:/bin', COPYFILE_DISABLE: '1' });
    if (program === '/usr/bin/tar') return spawnSync(program, args, options);
    assert.equal(program, spec.docker);
    assert.equal(args[3], 'unix:///local/docker.sock');
    if (args.includes('info')) return { status: 0, stdout: 'linux\n' };
    if (args.includes('inspect')) return { status: 0, stdout: '{}\n' };
    if (args.includes('rm')) return { status: 1, stderr: 'No such container' };
    for (const flag of ['--network=none', '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges',
      '--user=65534:65534', '--cpus=2', '--memory=5g', '--pids-limit=128', '--pull=never', '--seed=2']) assert.ok(args.includes(flag));
    assert.ok(!args.some(arg => /^(--mount|--volume|--privileged|--env|-v|-e)$/.test(arg)));
    assert.equal(options.timeout, 300_000);
    const archive = readFileSync(options.stdio[0]);
    const contents = spawnSync('/usr/bin/tar', ['-tf', '-'], { input: archive, encoding: 'utf8' });
    assert.deepEqual(contents.stdout.trim().split('\n'), spec.files);
    return { status: 1, stdout: '{"testResults":[]}' };
  });
  assert.equal(result.status, 1);
  assert.ok(calls.at(-1).includes(calls.at(-2)[calls.at(-2).indexOf('--name') + 1]));
});

test('Docker rejects declared volumes and unverified image configuration', t => {
  const { project, spec } = fixture(t);
  for (const stdout of ['{"Volumes":{"/data":{}}}', 'null', 'not JSON']) {
    assert.throws(() => runDockerJest(project, spec, [], (program, args) => {
      assert.equal(program, spec.docker);
      if (args.includes('info')) return { status: 0, stdout: 'linux\n' };
      assert.ok(args.includes('inspect'));
      return { status: 0, stdout };
    }), /without declared volumes/);
  }
});

test('Docker rejects a changed lockfile and symlinks before invoking the engine', t => {
  const { project, spec } = fixture(t);
  const unexpected = () => assert.fail('unexpected command launch');
  symlinkSync('.env', join(project, 'alias.js'));
  assert.throws(() => runDockerJest(project, { ...spec, files: [...spec.files, 'alias.js'] }, [], unexpected), /Unsafe Docker input/);
  writeFileSync(join(project, 'package-lock.json'), '{}');
  assert.throws(() => runDockerJest(project, spec, [], unexpected), /lockfile or Jest version/);
});

test('Docker failure never falls back to a host Jest process', t => {
  const { project, spec } = fixture(t);
  assert.throws(() => runDockerJest(project, spec, [], (program, args) => {
    assert.equal(program, spec.docker);
    assert.ok(args.includes('info'));
    return { status: 0, stdout: 'windows\n' };
  }), /local Linux/);
});

test('a Docker cleanup failure preserves the original execution error', t => {
  const { project, spec } = fixture(t);
  assert.throws(() => runDockerJest(project, spec, [], (program, args, options) => {
    if (program === '/usr/bin/tar') return spawnSync(program, args, options);
    if (args.includes('info')) return { status: 0, stdout: 'linux\n' };
    if (args.includes('inspect')) return { status: 0, stdout: '{}\n' };
    if (args.includes('rm')) return { status: 1, stderr: 'daemon unavailable' };
    return { status: 125, stderr: 'runner did not start' };
  }), error => error instanceof AggregateError && /runner did not start.*cleanup could not be confirmed/.test(error.message));
});

const liveSpec = process.env.FLAKEOPS_TEST_DOCKER_SPEC;
test('controlled guest executes without controller credentials or network access', { skip: !liveSpec }, async t => {
  const { loadDockerSpec } = await import('./docker-execution.mjs');
  const { project } = fixture(t);
  const spec = loadDockerSpec({ FLAKEOPS_DOCKER_SPEC: liveSpec });
  const run = runDockerJest(project, spec, ['--seed=2']);
  assert.equal(run.status, 0, run.stderr);
  const report = JSON.parse(run.stdout);
  assert.equal(report.probe, 'credential-free');
});
