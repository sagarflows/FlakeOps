import { existsSync, constants, lstatSync, openSync, closeSync, fstatSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, normalize, relative, sep } from 'node:path';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';

export function trustedDirectory(path) {
  const root = realpathSync(path);
  if (!statSync(root).isDirectory()) throw new Error('Expected an existing directory.');
  return root;
}

export function childFile(root, name) {
  if (typeof name !== 'string' || name !== basename(name) || !/^[\w.-]+$/.test(name) || name === '.' || name === '..') {
    throw new Error('Expected a single safe file name.');
  }
  if (trustedDirectory(root) !== root) throw new Error('Directory boundary changed.');
  const file = join(root, name);
  const info = lstatSync(file, { throwIfNoEntry: false });
  if (info && !info.isFile()) throw new Error('Expected a regular file inside the trusted directory.');
  return file;
}

export function readRegularFile(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!fstatSync(fd).isFile()) throw new Error('Expected a regular file.');
    return readFileSync(fd, 'utf8');
  } finally { closeSync(fd); }
}

export function reportReference(root, path) {
  if (typeof path !== 'string' || !isAbsolute(path) || normalize(path) !== path || !path.endsWith('.json')) {
    throw new Error('Expected an absolute JSON report reference.');
  }
  const directory = trustedDirectory(dirname(path));
  const offset = relative(trustedDirectory(root), directory);
  if (isAbsolute(offset) || offset === '..' || offset.startsWith(`..${sep}`)) {
    throw new Error('Report reference leaves the trusted artifact directory.');
  }
  return childFile(directory, basename(path));
}

export function selectedProject(reported, selected = new URL('../js-tod-sample', import.meta.url)) {
  const project = trustedDirectory(selected);
  if (reported !== project) throw new Error('Report project differs from the explicitly selected project.');
  return project;
}

export function writeSafeJson(path, data) {
  const root = trustedDirectory(dirname(path));
  const target = childFile(root, basename(path));
  const temp = childFile(root, `.flakeops-${randomUUID()}.tmp`);
  writeFileSync(temp, `${JSON.stringify(data, null, 2)}\n`, { flag: 'wx', mode: 0o600, flush: true });
  renameSync(temp, target);
}

export function unframeJson(text) {
  text = text.trim();
  if (!text.startsWith('```')) return text;
  const newline = text.indexOf('\n');
  if (newline < 0 || !['```', '```json'].includes(text.slice(0, newline).trim().toLowerCase()) || !text.endsWith('\n```')) return text;
  return text.slice(newline + 1, -4);
}

export function fixedGit() { return '/usr/bin/git'; }

export function trustedTirion(path = process.env.FLAKEOPS_TIRION_BIN) {
  path ??= [join(homedir(), '.local/bin/tirion'), '/usr/local/bin/tirion', '/opt/homebrew/bin/tirion', '/usr/bin/tirion']
    .find(candidate => existsSync(candidate)) ?? '/usr/local/bin/tirion';
  if (!isAbsolute(path) || normalize(path) !== path) throw new Error('FLAKEOPS_TIRION_BIN must be an absolute executable path.');
  const binary = realpathSync(path);
  if (!statSync(binary).isFile()) throw new Error('Expected a Tirion executable file.');
  return binary;
}

export function assertSafeOutputPath(path) {
  // Reject links in existing output components before recursive mkdir can follow them.
  let current = path;
  while (dirname(current) !== current) {
    const info = lstatSync(current, { throwIfNoEntry: false });
    const systemAlias = process.platform === 'darwin' && ['/tmp', '/var'].includes(current) &&
      info?.isSymbolicLink() && realpathSync(current) === `/private${current}`;
    if (info && !info.isDirectory() && !systemAlias) throw new Error('Output path must contain only real directories.');
    current = dirname(current);
  }
}

export function failureSignature(error) {
  const lines = error.split('\n');
  const index = lines.findIndex((line, i) => i > 0 && line.trimStart().startsWith('at '));
  return (index < 0 ? error : lines.slice(0, index).join('\n')).trim();
}
