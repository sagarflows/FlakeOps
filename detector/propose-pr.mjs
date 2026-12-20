import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { readCampaign } from './validate.mjs';
import { collectSources } from './investigation-evidence.mjs';
import { applyVerifiedPatch } from './validation-policy.mjs';

const repository = 'sagarflows/FlakeOps';
const root = fileURLToPath(new URL('..', import.meta.url));
const git = (cwd, ...args) => execFileSync('/usr/bin/git', args, { cwd, encoding: 'utf8' }).trim();

function main() {
  const { values } = parseArgs({ options: { repair: { type: 'string', multiple: true }, 'artifact-root': { type: 'string' },
    publish: { type: 'boolean' }, help: { type: 'boolean' } } });
  if (values.help) {
    console.log('Usage: npm run propose-repair -- --repair REPORT [--repair REPORT ...] [--artifact-root DIR] [--publish]');
    return;
  }
  if (!values.repair?.length) throw new Error('Supply approved repair reports with --repair.');
  const campaign = readCampaign(values.repair, false, undefined, values['artifact-root']);
  const temp = mkdtempSync(join(tmpdir(), 'flakeops-proposal-'));
  try {
    const expectedRemote = `https://github.com/${repository}.git`;
    if (git(root, 'remote', 'get-url', 'origin') !== expectedRemote) throw new Error('Unexpected origin repository.');
    const base = git(root, 'rev-parse', 'refs/remotes/origin/main');
    if (values.publish && git(root, 'ls-remote', 'origin', 'refs/heads/main').split('\t')[0] !== base) {
      throw new Error('Fetch current origin/main before proposing a repair.');
    }
    const clone = join(temp, 'checkout');
    git(temp, 'clone', '--quiet', '--no-local', '--no-checkout', '--', root, clone);
    const branch = `flakeops/repair-${randomUUID()}`;
    git(clone, 'checkout', '-q', '-b', branch, base);
    const fixture = join(clone, 'js-tod-sample');
    const files = [];
    for (const { item, plan, patch } of campaign.patches) {
      if (JSON.stringify(collectSources(fixture, item.file)) !== JSON.stringify(item.evidence.sources)) {
        throw new Error('Repair evidence is stale for the proposal base.');
      }
      applyVerifiedPatch(fixture, item, plan, patch);
      files.push(`js-tod-sample/${item.file}`);
    }
    git(clone, 'add', '--', ...files);
    git(clone, 'diff', '--cached', '--check');
    if (!values.publish) {
      console.log(git(clone, 'diff', '--cached', '--stat'));
      return;
    }
    const identity = ['-c', `user.name=${git(root, 'var', 'GIT_AUTHOR_IDENT').split(' <')[0]}`];
    git(clone, ...identity, 'commit', '-qm', 'Propose FlakeOps fixture repair');
    git(clone, 'remote', 'set-url', 'origin', expectedRemote);
    git(clone, 'push', 'origin', branch);
    const url = execFileSync('gh', ['pr', 'create', '--repo', repository, '--base', 'main', '--head', branch, '--draft',
      '--title', 'Propose FlakeOps fixture repair', '--body',
      'Setup-only repair from approved FlakeOps reports. Review manually and require passing exact-revision CI. No automatic merge.'],
    { cwd: clone, encoding: 'utf8' });
    console.log(url.trim());
  } finally { rmSync(temp, { recursive: true, force: true }); }
}

try { main(); } catch (error) {
  console.error(`Proposal failed: ${error.message}`);
  process.exitCode = 1;
}
