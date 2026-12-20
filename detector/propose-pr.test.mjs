import assert from 'node:assert/strict';
import { cpSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { collectSources } from './investigation-evidence.mjs';
import { githubCli, main } from './propose-pr.mjs';

const sample = fileURLToPath(new URL('../js-tod-sample', import.meta.url));
const file = 'tests/04-test-order.test.js';
const name = 'test-level order dependency use name (expects alpha)';
const item = { file, name, id: JSON.stringify([file, 'test-level order dependency', 'use name (expects alpha)']),
  evidence: { sources: collectSources(sample, file) } };
const patch = `diff --git a/${file} b/${file}
index 649d949..31c7fde 100644
--- a/${file}
+++ b/${file}
@@ -9,2 +9,3 @@
   test("use name (expects alpha)", () => {
+    S.setName("alpha");
     expect(S.get().name).toBe("alpha"); // will fail if executed before 'prepare name'
`;

function harness({ remote = 'https://github.com/sagarflows/FlakeOps.git', remoteHead = 'base', candidate = item } = {}) {
  const gitCalls = [];
  const prCalls = [];
  const output = [];
  const options = {
    load: () => ({ patches: [{ item: candidate, patch, plan: { destination: 'test', setup: 'S.setName("alpha")' } }] }),
    gitCommand: (cwd, ...args) => {
      gitCalls.push(args);
      if (args[0] === 'remote' && args[1] === 'get-url') return remote;
      if (args[0] === 'rev-parse') return 'base';
      if (args[0] === 'ls-remote') return `${remoteHead}\trefs/heads/main`;
      if (args[0] === 'clone') {
        const checkout = args.at(-1);
        cpSync(join(sample, 'tests'), join(checkout, 'js-tod-sample/tests'), { recursive: true });
        cpSync(join(sample, 'src'), join(checkout, 'js-tod-sample/src'), { recursive: true });
      }
      if (args[0] === 'add') {
        assert.deepEqual(args, ['add', '--', `js-tod-sample/${file}`]);
        assert.match(readFileSync(join(cwd, 'js-tod-sample', file), 'utf8'), /S.setName\("alpha"\);\n    expect/);
      }
      if (args[0] === 'var') return 'Fixture <fixture@example.invalid> 0 +0000';
      return 'ok';
    },
    ghCommand: (args, cwd) => {
      assert.ok(existsSync(cwd));
      prCalls.push(args);
      return 'https://example.invalid/pull/1\n';
    },
    print: value => output.push(value),
  };
  return { options, gitCalls, prCalls, output };
}

test('proposal help needs no reports and the GitHub CLI resolver uses only fixed installation paths', () => {
  const output = [];
  main(['--help'], { print: value => output.push(value) });
  assert.match(output.join(), /Usage: npm run propose-repair/);
  try {
    assert.match(githubCli(), /^\/(opt\/homebrew\/bin|usr\/local\/bin|usr\/bin)\/gh$/);
  } catch (error) {
    assert.match(error.message, /Install GitHub CLI in a standard system location/);
  }
});

test('proposal previews a real checked patch without pushing or opening a PR', () => {
  const h = harness();
  main(['--repair', 'fixture.json'], h.options);
  assert.deepEqual(h.output, ['ok']);
  assert.equal(h.gitCalls.some(args => args[0] === 'push'), false);
  assert.deepEqual(h.prCalls, []);
});

test('publish pushes only a unique proposal branch and opens a draft targeting main', () => {
  const h = harness();
  main(['--repair', 'fixture.json', '--publish'], h.options);
  const push = h.gitCalls.find(args => args[0] === 'push');
  assert.match(push[2], /^flakeops\/repair-[\da-f-]+$/);
  assert.deepEqual(push.slice(0, 2), ['push', 'origin']);
  assert.deepEqual(h.prCalls[0].slice(0, 9), ['pr', 'create', '--repo', 'sagarflows/FlakeOps', '--base', 'main', '--head', push[2], '--draft']);
  assert.deepEqual(h.output, ['https://example.invalid/pull/1']);
});

test('refuses missing reports, unexpected remote, stale base, and stale evidence', () => {
  assert.throws(() => main([]), /approved repair reports/);
  for (const [options, message] of [[{ remote: 'other' }, /Unexpected origin/],
    [{ remoteHead: 'stale' }, /Fetch current/], [{ candidate: { ...item, evidence: { sources: [] } } }, /stale/]]) {
    const h = harness(options);
    assert.throws(() => main(['--repair', 'fixture.json', '--publish'], h.options), message);
    assert.equal(h.gitCalls.some(args => args[0] === 'push'), false);
    assert.deepEqual(h.prCalls, []);
  }
});
