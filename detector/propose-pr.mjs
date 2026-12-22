import { execFileSync } from 'node:child_process';
import { accessSync, constants, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { readCampaign } from './validate.mjs';
import { collectSources } from './investigation-evidence.mjs';
import { applyVerifiedPatch } from './validation-policy.mjs';

const repository = 'sagarflows/FlakeOps';
const root = fileURLToPath(new URL('..', import.meta.url));
const git = (cwd, ...args) => execFileSync('/usr/bin/git', args, { cwd, encoding: 'utf8' }).trim();

export function githubCli() {
  for (const executable of ['/opt/homebrew/bin/gh', '/usr/local/bin/gh', '/usr/bin/gh']) {
    try {
      accessSync(executable, constants.X_OK);
      return executable;
    } catch { /* Try the next standard installation. */ }
  }
  throw new Error('Install GitHub CLI in a standard system location.');
}

export function main(args = process.argv.slice(2), { load = readCampaign, gitCommand = git,
  ghCommand = (args, cwd) => execFileSync(githubCli(), args, { cwd, encoding: 'utf8' }),
  print = console.log } = {}) {
  const { values } = parseArgs({ args, options: { repair: { type: 'string', multiple: true }, 'artifact-root': { type: 'string' },
    publish: { type: 'boolean' }, help: { type: 'boolean' } } });
  if (values.help) {
    print('Usage: npm run propose-repair -- --repair REPORT [--repair REPORT ...] [--artifact-root DIR] [--publish]');
    return;
  }
  if (!values.repair?.length) throw new Error('Supply approved repair reports with --repair.');
  const campaign = load(values.repair, false, undefined, values['artifact-root']);
  const temp = realpathSync(mkdtempSync(join(tmpdir(), 'flakeops-proposal-')));
  try {
    const expectedRemote = `https://github.com/${repository}.git`;
    if (gitCommand(root, 'remote', 'get-url', 'origin') !== expectedRemote) throw new Error('Unexpected origin repository.');
    const base = gitCommand(root, 'rev-parse', 'refs/remotes/origin/main');
    if (values.publish && gitCommand(root, 'ls-remote', 'origin', 'refs/heads/main').split('\t')[0] !== base) {
      throw new Error('Fetch current origin/main before proposing a repair.');
    }
    const clone = join(temp, 'checkout');
    gitCommand(temp, 'clone', '--quiet', '--no-local', '--no-checkout', '--', root, clone);
    const branch = `flakeops/repair-${randomUUID()}`;
    gitCommand(clone, 'checkout', '-q', '-b', branch, base);
    const fixture = join(clone, 'js-tod-sample');
    const files = [];
    for (const { item, plan, patch } of campaign.patches) {
      if (JSON.stringify(collectSources(fixture, item.file)) !== JSON.stringify(item.evidence.sources)) {
        throw new Error('Repair evidence is stale for the proposal base.');
      }
      applyVerifiedPatch(fixture, item, plan, patch);
      files.push(`js-tod-sample/${item.file}`);
    }
    gitCommand(clone, 'add', '--', ...files);
    gitCommand(clone, 'diff', '--cached', '--check');
    if (!values.publish) {
      print(gitCommand(clone, 'diff', '--cached', '--stat'));
      return;
    }
    const identity = ['-c', `user.name=${gitCommand(root, 'var', 'GIT_AUTHOR_IDENT').split(' <')[0]}`];
    gitCommand(clone, ...identity, 'commit', '-qm', 'Propose FlakeOps fixture repair');
    gitCommand(clone, 'remote', 'set-url', 'origin', expectedRemote);
    gitCommand(clone, 'push', 'origin', branch);
    const url = ghCommand(['pr', 'create', '--repo', repository, '--base', 'main', '--head', branch, '--draft',
      '--title', 'Propose FlakeOps fixture repair', '--body',
      'Setup-only repair from approved FlakeOps reports. Review manually and require passing exact-revision CI. No automatic merge.'],
    clone);
    print(url.trim());
  } finally { rmSync(temp, { recursive: true, force: true }); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { main(); } catch (error) {
    console.error(`Proposal failed: ${error.message}`);
    process.exitCode = 1;
  }
}
