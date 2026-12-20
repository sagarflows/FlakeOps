import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { sonarGate } from './sonar-gate.mjs';

const project = 'sagarflows_FlakeOps';
export async function verifyRevision({ revision, checkout, tests, scan, metadata, token, request = fetch,
  attempts = 60, wait = () => delay(5000) }) {
  const result = { schemaVersion: 1, revision, tests, sonarQualityGate: { status: 'pending' }, mergeEligible: false };
  const pending = reason => {
    result.sonarQualityGate.reason = reason;
    return result;
  };
  if (!/^[a-f0-9]{40}$/.test(revision ?? '') || checkout !== revision) return pending('Revision does not match checkout.');
  if (tests !== 'success' || scan !== 'success' || !token) return pending('Tests, scan, or Sonar credentials unavailable.');
  const entries = (metadata ?? '').split(/\r?\n/);
  const taskIds = entries.filter(line => line.startsWith('ceTaskId=')).map(line => line.slice(9));
  if (taskIds.length !== 1 || !/^[\w-]+$/.test(taskIds[0]) ||
      entries.filter(line => line.startsWith('projectKey=')).join() !== `projectKey=${project}`) {
    return pending('Missing or invalid scanner task metadata.');
  }
  const [taskId] = taskIds;
  const url = new URL('https://sonarcloud.io/api/ce/task');
  url.searchParams.set('id', taskId);
  for (let i = 0; i < attempts; i++) {
    try {
      const response = await request(url, { headers: { Authorization: `Bearer ${token}` },
        redirect: 'error', signal: AbortSignal.timeout(10000) });
      if (!response.ok) return pending(`Sonar task HTTP ${response.status}.`);
      const { task } = await response.json();
      if (task?.id !== taskId || task.componentKey !== project) return pending('Sonar task identity does not match.');
      if (task.status === 'SUCCESS' && /^[\w-]+$/.test(task.analysisId ?? '')) {
        result.sonarQualityGate = await sonarGate({ analysisId: task.analysisId, token, request });
        result.mergeEligible = result.sonarQualityGate.status === 'passed';
        return result;
      }
      if (!['PENDING', 'IN_PROGRESS'].includes(task.status)) return pending('Sonar task did not complete successfully.');
      if (i + 1 < attempts) await wait();
    } catch { return pending('Sonar task could not be verified.'); }
  }
  return pending('Sonar analysis is still pending.');
}

async function main() {
  const { RUNNER_TEMP, REVISION, TEST_OUTCOME, SCAN_OUTCOME, SONAR_TOKEN } = process.env;
  let metadata;
  let checkout;
  try {
    checkout = execFileSync('/usr/bin/git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    metadata = readFileSync(join(RUNNER_TEMP, 'flakeops-sonar-task.txt'), 'utf8');
  } catch { /* Missing checkout or scanner metadata stays pending. */ }
  const report = await verifyRevision({ revision: REVISION, checkout, tests: TEST_OUTCOME,
    scan: SCAN_OUTCOME, metadata, token: SONAR_TOKEN });
  writeFileSync(join(RUNNER_TEMP, 'flakeops-ci-validation.json'), `${JSON.stringify(report, null, 2)}\n`);
  console.log(`Revision verification: tests=${report.tests}; SonarQube=${report.sonarQualityGate.status}`);
  if (!report.mergeEligible) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
