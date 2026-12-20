import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyRevision } from './ci-verify.mjs';

test('CI entry point emits a pending artifact and fails closed without scan credentials', t => {
  const dir = mkdtempSync(join(tmpdir(), 'flakeops-ci-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cli = fileURLToPath(new URL('./ci-verify.mjs', import.meta.url));
  const child = spawnSync(process.execPath, [cli], { encoding: 'utf8', env: {
    ...process.env, RUNNER_TEMP: dir, REVISION: 'a'.repeat(40), TEST_OUTCOME: 'success', SCAN_OUTCOME: 'skipped', SONAR_TOKEN: '',
  } });
  assert.equal(child.status, 1, child.stderr);
  const artifact = JSON.parse(readFileSync(join(dir, 'flakeops-ci-validation.json'), 'utf8'));
  assert.equal(artifact.mergeEligible, false);
  assert.equal(artifact.sonarQualityGate.status, 'pending');
});

const revision = 'a'.repeat(40);
const inputs = { revision, checkout: revision, tests: 'success', scan: 'success',
  metadata: 'projectKey=sagarflows_FlakeOps\nceTaskId=task-1\nceTaskUrl=https://unused.invalid\n', token: 'fixture' };

test('CI Validator polls the scanner task and queries only its exact analysis', async () => {
  const urls = [];
  const result = await verifyRevision({ ...inputs, wait: async () => {}, request: async (url, options) => {
    assert.equal(url.origin, 'https://sonarcloud.io');
    assert.equal(options.redirect, 'error');
    urls.push(url.pathname + url.search);
    return { ok: true, json: async () => url.pathname.endsWith('/task') ? {
      task: { id: 'task-1', componentKey: 'sagarflows_FlakeOps',
        status: urls.length === 1 ? 'IN_PROGRESS' : 'SUCCESS', analysisId: 'repair-analysis' },
    } : { projectStatus: { status: 'OK' } } };
  } });
  assert.equal(result.revision, revision);
  assert.equal(result.mergeEligible, true);
  assert.deepEqual(urls, ['/api/ce/task?id=task-1', '/api/ce/task?id=task-1',
    '/api/qualitygates/project_status?analysisId=repair-analysis']);
});

test('CI Validator blocks wrong revisions, failed tests, missing credentials, pending and failed gates', async () => {
  for (const overrides of [{ checkout: 'b'.repeat(40) }, { tests: 'failure' }, { scan: 'failure' },
    { token: '' }, { metadata: 'projectKey=other\nceTaskId=task-1' }]) {
    let calls = 0;
    const result = await verifyRevision({ ...inputs, ...overrides, request: async () => { calls++; } });
    assert.equal(result.mergeEligible, false);
    assert.equal(result.sonarQualityGate.status, 'pending');
    assert.equal(calls, 0);
  }
  for (const [taskStatus, gate, expected] of [['PENDING', null, 'pending'], ['SUCCESS', 'ERROR', 'failed']]) {
    const result = await verifyRevision({ ...inputs, attempts: 1, request: async url => ({ ok: true,
      json: async () => url.pathname.endsWith('/task') ? { task: { id: 'task-1',
        componentKey: 'sagarflows_FlakeOps', status: taskStatus, analysisId: 'repair-analysis' } }
        : { projectStatus: { status: gate } },
    }) });
    assert.equal(result.mergeEligible, false);
    assert.equal(result.sonarQualityGate.status, expected);
  }
});
