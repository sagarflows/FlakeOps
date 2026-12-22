import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, lstatSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';

const digest = data => createHash('sha256').update(data).digest('hex');
const safeRelative = path => typeof path === 'string' && /^[\w@.+-]+(?:\/[\w@.+-]+)*$/.test(path) &&
  path.split('/').every(part => !/^(?:\.|\.\.|\.git|node_modules|\.env(?:\..*)?|\.npmrc|\.netrc|\.ssh|\.aws)$/i.test(part)) && !path.startsWith('-');
const fixedEnv = { PATH: '/usr/bin:/bin', COPYFILE_DISABLE: '1' };
export const dockerProjectRoot = '/workspace/project';
const guest = `
set -eu
umask 077
mkdir ${dockerProjectRoot}
cd ${dockerProjectRoot}
unset OLDPWD
tar -xf -
lock=$(sha256sum package-lock.json)
test "\${lock%% *}" = "$1"
test "$(cat /opt/flakeops/lock.sha256)" = "$1"
cp -a /opt/flakeops/node_modules ./node_modules
test "$(node -p 'require("./node_modules/jest/package.json").version')" = "$2"
shift 2
code=0
node node_modules/jest/bin/jest.js "$@" --json --outputFile=/tmp/jest.json >&2 || code=$?
case "$code" in 0|1) ;; *) exit "$code" ;; esac
cat /tmp/jest.json
exit "$code"
`;

export function loadDockerSpec(env = process.env) {
  if (env.FLAKEOPS_DOCKER_SPEC === undefined) return null;
  const path = env.FLAKEOPS_DOCKER_SPEC;
  if (!isAbsolute(path) || !lstatSync(path).isFile() || statSync(path).size > 2_000_000) {
    throw new Error('Docker execution requires an absolute, regular trusted specification file.');
  }
  const raw = readFileSync(path);
  const spec = JSON.parse(raw);
  if (!spec || ![spec.docker, spec.socket].every(value => typeof value === 'string' && isAbsolute(value)) ||
      !/^sha256:[a-f0-9]{64}$/.test(spec.image) || !/^[a-f0-9]{64}$/.test(spec.lock) ||
      !/^29\.(?:[7-9]|\d{2,})\.\d+$|^(?:[3-9]\d|\d{3,})\.\d+\.\d+$/.test(spec.jestVersion) ||
      !Array.isArray(spec.files) || !spec.files.every(safeRelative) || new Set(spec.files).size !== spec.files.length ||
      !['package.json', 'package-lock.json'].every(file => spec.files.includes(file))) {
    throw new Error('Invalid Docker execution specification.');
  }
  const docker = realpathSync(spec.docker);
  if (!statSync(docker).isFile() || !statSync(spec.socket).isSocket()) throw new Error('Docker must use a local Unix socket.');
  return { ...spec, docker, identity: digest(raw) };
}

function reviewedFiles(project, spec) {
  let bytes = 0;
  for (const file of spec.files) {
    if (!safeRelative(file)) throw new Error('Unsafe Docker input path.');
    const path = join(project, file);
    const entry = lstatSync(path);
    if (!entry.isFile() || entry.nlink !== 1 || realpathSync(path) !== path) throw new Error(`Unsafe Docker input: ${file}`);
    bytes += entry.size;
    if (bytes > 128 * 1024 * 1024) throw new Error('Docker source exceeds transfer budget.');
  }
  const lock = readFileSync(join(project, 'package-lock.json'));
  if (digest(lock) !== spec.lock || JSON.parse(lock).packages?.['node_modules/jest']?.version !== spec.jestVersion) {
    throw new Error('Docker execution lockfile or Jest version does not match the trusted specification.');
  }
}

export function runDockerJest(project, spec, args, launch = spawnSync) {
  reviewedFiles(project, spec);
  const temp = mkdtempSync(join(tmpdir(), 'flakeops-docker-'));
  const name = `flakeops-${randomUUID()}`;
  const dockerArgs = ['--config', temp, '--host', `unix://${spec.socket}`];
  const options = { encoding: 'utf8', timeout: 300_000, killSignal: 'SIGKILL', maxBuffer: 16 * 1024 * 1024 };
  const execute = (program, argv, overrides = {}) => launch(program, argv, { ...options, ...overrides, env: { ...fixedEnv } });
  let started = false;
  let fd;
  let run;
  let failure;
  try {
    const engine = execute(spec.docker, [...dockerArgs, 'info', '--format', '{{.OSType}}'], { timeout: 10_000 });
    if (engine.status !== 0 || engine.stdout?.trim() !== 'linux') throw new Error('A local Linux Docker engine is required.');
    const image = execute(spec.docker, [...dockerArgs, 'image', 'inspect', '--format', '{{json .Config}}', spec.image],
      { timeout: 10_000 });
    let config;
    try { config = JSON.parse(image.stdout); } catch { /* Invalid inspection output fails closed. */ }
    if (image.status !== 0 || !config || typeof config !== 'object' || Array.isArray(config) || config.Volumes != null) {
      throw new Error('Use a local prepared image without declared volumes.');
    }
    const archive = join(temp, 'source.tar');
    const pack = execute('/usr/bin/tar', ['-cf', archive, '--no-recursion', '--null', '-T', '-'], {
      cwd: project, input: `${spec.files.join('\0')}\0`, timeout: 30_000,
    });
    if (pack.status !== 0) throw new Error(`Cannot stage reviewed Docker inputs: ${pack.error?.message ?? pack.stderr}`);
    fd = openSync(archive, 'r');
    started = true;
    run = execute(spec.docker, [...dockerArgs, 'run', '--name', name, '--rm', '--pull=never', '-i',
      '--network=none', '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges', '--user=65534:65534',
      '--cpus=2', '--pids-limit=128', '--memory=5g',
      '--tmpfs', '/workspace:rw,exec,nosuid,nodev,uid=65534,gid=65534,mode=0700,size=4g',
      '--tmpfs', '/tmp:rw,noexec,nosuid,nodev,uid=65534,gid=65534,mode=0700,size=256m',
      '--entrypoint=/usr/bin/env', spec.image, '-i', 'PATH=/usr/local/bin:/usr/bin:/bin', 'HOME=/tmp', 'TMPDIR=/tmp', 'CI=true',
      '/usr/bin/timeout', '--kill-after=5s', '285s', '/bin/sh', '-c', guest, 'flakeops', spec.lock, spec.jestVersion, ...args],
      { stdio: [fd, 'pipe', 'pipe'] });
    if (run.error || ![0, 1].includes(run.status)) throw new Error(`Docker Jest failed: ${run.error?.message ?? run.stderr?.slice(-2000) ?? run.status}`);
  } catch (error) {
    failure = error;
  }
  let cleanupFailure;
  try {
    if (started) {
      const cleanup = execute(spec.docker, [...dockerArgs, 'rm', '-f', name], { timeout: 10_000 });
      if (cleanup.status !== 0 && !cleanup.stderr?.includes('No such container')) cleanupFailure = new Error('Docker runner cleanup could not be confirmed.');
    }
  } catch (error) {
    cleanupFailure = error;
  }
  try {
    if (fd !== undefined) closeSync(fd);
    rmSync(temp, { recursive: true, force: true });
  } catch (error) {
    cleanupFailure = cleanupFailure ? new AggregateError([cleanupFailure, error], 'Docker cleanup failed.') : error;
  }
  if (failure && cleanupFailure) throw new AggregateError([failure, cleanupFailure], `${failure.message}; ${cleanupFailure.message}`);
  if (failure || cleanupFailure) throw failure ?? cleanupFailure;
  return run;
}
