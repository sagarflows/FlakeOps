import { existsSync, constants, lstatSync, openSync, closeSync, fstatSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { basename, delimiter, dirname, isAbsolute, join, normalize, relative, resolve, sep } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

const contains = (root, path) => {
  const offset = relative(root, path);
  return offset !== '..' && !offset.startsWith(`..${sep}`) && !isAbsolute(offset);
};
const roots = [fileURLToPath(new URL('..', import.meta.url)), tmpdir(),
  ...(process.env.FLAKEOPS_TRUSTED_ROOTS ?? '').split(delimiter).filter(Boolean)]
  .map(path => {
    if (!isAbsolute(path)) throw new Error('Trusted roots must be absolute.');
    const canonical = realpathSync(path);
    if (dirname(canonical) === canonical || !statSync(canonical).isDirectory()) throw new Error('Invalid trusted root.');
    return [resolve(path), canonical];
  });

export function scopedPath(input) {
  const path = input instanceof URL ? fileURLToPath(input) : input;
  if (typeof path !== 'string' || !path || path.includes('\0')) {
    throw new Error('Invalid filesystem path.');
  }
  const absolute = resolve(path);
  const candidates = roots.flatMap(([alias, canonical]) => [
    { alias, canonical }, { alias: canonical, canonical },
  ]).sort((a, b) => b.alias.length - a.alias.length);
  const match = candidates.find(({ alias }) => contains(alias, absolute));
  if (!match) throw new Error('Path is outside the trusted workspace roots.');
  const segments = relative(match.alias, absolute).split(sep).filter(Boolean);
  let current = match.canonical;
  for (const segment of segments) {
    current = join(current, segment);
    const info = lstatSync(current, { throwIfNoEntry: false });
    if (info?.isSymbolicLink()) throw new Error('Trusted paths may not traverse symbolic links.');
  }
  return current;
}

export function trustedDirectory(path) {
  const root = scopedPath(path);
  if (!statSync(root).isDirectory()) throw new Error('Expected an existing directory.');
  return root;
}

export function childFile(root, name) {
  if (typeof name !== 'string' || name !== basename(name) || !/^[\w.-]+$/.test(name) || name === '.' || name === '..') {
    throw new Error('Expected a single safe file name.');
  }
  const file = join(trustedDirectory(root), name);
  const info = lstatSync(file, { throwIfNoEntry: false });
  if (info && !info.isFile()) throw new Error('Expected a regular file inside the trusted directory.');
  return file;
}

export function readRegularFile(path) {
  const fd = openSync(scopedPath(path), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!fstatSync(fd).isFile()) throw new Error('Expected a regular file.');
    return readFileSync(fd, 'utf8');
  } finally { closeSync(fd); }
}

export function reportReference(root, path) {
  if (typeof path !== 'string' || !isAbsolute(path) || normalize(path) !== path || !path.endsWith('.json')) {
    throw new Error('Expected an absolute JSON report reference.');
  }
  const boundary = trustedDirectory(root);
  if (!contains(resolve(root), path) && !contains(boundary, path)) {
    throw new Error('Report reference leaves the trusted artifact directory.');
  }
  return childFile(trustedDirectory(dirname(path)), basename(path));
}

export function selectedProject(reported, selected = new URL('../js-tod-sample', import.meta.url)) {
  const project = trustedDirectory(selected);
  if (reported !== project) throw new Error('Report project differs from the explicitly selected project.');
  return project;
}

export function writeSafeJson(path, data) {
  const root = trustedDirectory(dirname(scopedPath(path)));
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
  const output = scopedPath(path);
  const info = lstatSync(output, { throwIfNoEntry: false });
  if (info && !info.isDirectory()) throw new Error('Output path must contain only real directories.');
  return output;
}

export function failureSignature(error) {
  const lines = error.split('\n');
  const index = lines.findIndex((line, i) => i > 0 && line.trimStart().startsWith('at '));
  return (index < 0 ? error : lines.slice(0, index).join('\n')).trim();
}
