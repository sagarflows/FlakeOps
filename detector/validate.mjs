import { createHash } from 'node:crypto';
import { readRegularFile, reportReference, scopedPath, selectedProject, trustedDirectory } from './safe-paths.mjs';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { parseSeeds } from './detect.mjs';
import { collectSources, loadDetectionReport } from './investigation-evidence.mjs';
import { approvalToken, copyProject } from './repair.mjs';
import { within } from './repair-policy.mjs';
import { executionIdentity, resolveJest, runJest } from './results.mjs';
import { sonarGate } from './sonar-gate.mjs';
import { applyVerifiedPatch, compareRuns } from './validation-policy.mjs';

const sample = fileURLToPath(new URL('./runs/sample', import.meta.url));
const defaultSeeds = Array.from({ length: 20 }, (_, i) => i + 1).join(',');
const json = path => JSON.parse(readRegularFile(path));
const digest = input => createHash('sha256').update(input).digest('hex');

export function readCampaign(paths, allowPartial = false, selected, artifactRoot) {
  const repairs = paths.map(path => ({ path: scopedPath(path), content: json(path) }));
  if (repairs.some(({ content }) => content?.schemaVersion !== 1 || typeof content.investigationReport !== 'string' ||
      !Array.isArray(content.cases))) throw new Error('Expected FlakeOps repair reports with schemaVersion 1.');
  const boundary = artifactRoot ?? dirname(dirname(repairs[0].path));
  const investigationReport = reportReference(boundary, repairs[0].content.investigationReport);
  const raw = readRegularFile(investigationReport);
  const investigation = JSON.parse(raw);
  if (investigation?.schemaVersion !== 1 || !Array.isArray(investigation.investigations)) {
    throw new Error('Expected a FlakeOps investigation report with schemaVersion 1.');
  }
  const { report: detector, flaky } = loadDetectionReport(reportReference(boundary, investigation.detectorReport));
  const project = selectedProject(detector.project, selected);
  if (investigation.project !== project || investigation.jestVersion !== detector.jestVersion ||
      investigation.execution !== detector.execution || detector.execution !== executionIdentity()) {
    throw new Error('Investigation and detector project or Jest version do not match.');
  }
  const patches = [];
  const ids = new Set();
  const files = new Set();
  for (const { path, content } of repairs) {
    if (content.project !== project || content.jestVersion !== detector.jestVersion || content.execution !== detector.execution ||
        reportReference(boundary, content.investigationReport) !== investigationReport) {
      throw new Error('Repair reports do not share the same investigation, project and Jest version.');
    }
    for (const repair of content.cases.filter(entry => entry?.status === 'proposed')) {
      const item = investigation.investigations.find(entry => entry.id === repair.id);
      const target = flaky.find(entry => entry.id === repair.id);
      if (!item || !target || target.name !== item.name || target.file !== item.file ||
          repair.file !== item.file || repair.name !== item.name || ids.has(item.id) || files.has(item.file) ||
          typeof item.humanReview !== 'boolean' || repair.humanReview !== item.humanReview ||
          (item.humanReview && repair.explicitlyApproved !== true) ||
          repair.approvalToken !== approvalToken(raw, item) || repair.diff !== `${repair.approvalToken.slice(0, 16)}.diff`) {
        throw new Error('Proposal does not match an approved, unique flaky test and file.');
      }
      const patchPath = join(dirname(path), repair.diff);
      if (realpathSync(patchPath) !== patchPath || !statSync(patchPath).isFile() || statSync(patchPath).size > 64_000) {
        throw new Error(`Invalid patch file: ${repair.diff}`);
      }
      ids.add(item.id);
      files.add(item.file);
      const patch = readFileSync(patchPath, 'utf8');
      patches.push({ item, plan: repair.plan, patch, patchPath, sha256: digest(patch), repairReport: path });
    }
  }
  const unpatchedTargets = flaky.filter(item => !ids.has(item.id)).map(item => item.id);
  if (!patches.length || (!allowPartial && unpatchedTargets.length)) throw new Error('Supply successful proposals for every detected flaky test.');
  const expectedRevisions = new Map(flaky.filter(test => ids.has(test.id)).map(test => [test.id, test.revision]));
  return { investigationReport, project, jestVersion: detector.jestVersion, ids, patches, unpatchedTargets, expectedRevisions };
}

function runPair(baseline, patched, expectedVersion, seeds, outcome, insertions, project) {
  const paths = [baseline, patched];
  const jests = paths.map(project => {
    const jest = resolveJest(project);
    if ((!jest.execution && !within(project, realpathSync(jest.bin))) || jest.version !== expectedVersion) throw new Error('Copied Jest does not match detector.');
    return jest.bin;
  });
  const before = [];
  const after = [];
  const { SONAR_TOKEN: _secret, ...env } = process.env;
  for (const seed of seeds) {
    console.log(`Validating seed ${seed} (baseline + repaired suite).`);
    for (const [index, runs] of [[0, before], [1, after]]) {
      const phase = index === 0 ? 'before' : 'after';
      try {
        const run = runJest(paths[index], jests[index], seed, env, index ? insertions : undefined, project);
        runs.push(run);
        outcome.completedRuns.push({ phase, seed, exitCode: run.exitCode, suiteCount: run.suites.length });
      } catch (error) {
        throw new Error(`${phase} seed ${seed}: ${error.message}`);
      }
    }
  }
  return { before, after };
}

async function validate(values) {
  const seeds = parseSeeds(values.seeds);
  if (seeds.length !== 20) throw new Error('Validation requires exactly 20 distinct seeds.');
  const paths = values.repair;
  if (!paths?.length) throw new Error('Supply at least one --repair REPORT from this project.');
  if (!values.out) mkdirSync(sample, { recursive: true, mode: 0o700 });
  const parent = trustedDirectory(values.out ?? sample);
  const outcome = { schemaVersion: 1, generatedAt: new Date().toISOString(), seeds, repairReports: paths.map(path => resolve(path)),
    status: 'rejected', sonarQualityGate: { status: 'pending', reason: 'No successful local validation to submit for a quality gate.' },
    completedRuns: [], patches: [] };
  let temp;
  let campaign;
  // Do not create output until the target paths in every input report are known.
  for (const path of paths) {
    const input = json(path);
    const project = selectedProject(input.project, values.project);
    if (within(project, parent) || within(project, realpathSync(tmpdir()))) throw new Error('Validation output and copies must be outside the target project.');
  }
  const output = mkdtempSync(join(parent, 'validation-'));
  try {
    campaign = readCampaign(paths, values['allow-partial'], values.project, values['artifact-root']);
    outcome.unpatchedTargets = campaign.unpatchedTargets;
    Object.assign(outcome, { project: campaign.project, jestVersion: campaign.jestVersion, investigationReport: campaign.investigationReport });
    temp = realpathSync(mkdtempSync(join(tmpdir(), 'flakeops-validate-')));
    const baseline = join(temp, 'baseline');
    const patched = join(temp, 'patched');
    copyProject(campaign.project, baseline);
    copyProject(baseline, patched);
    const insertions = new Map();
    for (const { item, plan, patch, patchPath, sha256, repairReport } of campaign.patches) {
      const result = { id: item.id, file: item.file, patchPath, sha256, repairReport, status: 'rejected' };
      outcome.patches.push(result);
      if (JSON.stringify(collectSources(baseline, item.file)) !== JSON.stringify(item.evidence.sources)) {
        throw new Error(`Stale investigation source: ${item.file}`);
      }
      insertions.set(item.file, applyVerifiedPatch(patched, item, plan, patch));
      result.status = 'applied';
    }
    const { before, after } = runPair(baseline, patched, campaign.jestVersion, seeds, outcome, insertions, campaign.project);
    Object.assign(outcome, compareRuns(before, after, campaign.ids, campaign.expectedRevisions));
    if (outcome.status === 'passed') {
      outcome.sonarQualityGate = { status: 'pending', reason: 'Exact revision verification runs in GitHub Actions.' };
      if (values['sonar-analysis']) outcome.unboundSonarResult = await sonarGate({
        analysisId: values['sonar-analysis'], token: process.env.SONAR_TOKEN,
      });
    }
  } catch (error) {
    outcome.error = error.message;
  } finally {
    if (temp) rmSync(temp, { recursive: true, force: true });
  }
  outcome.overallStatus = outcome.status === 'rejected' || outcome.sonarQualityGate.status === 'failed' ? 'rejected' :
    outcome.sonarQualityGate.status === 'passed' ? 'passed' : 'pending';
  const report = join(output, 'validation-report.json');
  const tempReport = `${report}.tmp`;
  writeFileSync(tempReport, `${JSON.stringify(outcome, null, 2)}\n`, { mode: 0o600 });
  renameSync(tempReport, report);
  console.log(`Validation report: ${report} (Jest: ${outcome.status}; SonarQube Cloud: ${outcome.sonarQualityGate.status})`);
  if (outcome.error) console.error(outcome.error);
  if (outcome.status !== 'passed' || outcome.sonarQualityGate.status === 'failed' ||
      (values['require-sonar'] && outcome.sonarQualityGate.status !== 'passed')) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
const { values } = parseArgs({ options: {
  repair: { type: 'string', multiple: true }, out: { type: 'string' }, seeds: { type: 'string', default: defaultSeeds },
  project: { type: 'string' }, 'artifact-root': { type: 'string' }, 'allow-partial': { type: 'boolean' }, 'sonar-analysis': { type: 'string' }, 'require-sonar': { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
} });
if (values.help) console.log('Usage: npm run validate -- [--repair REPORT ...] [--out EXISTING_DIR] [--seeds TWENTY_SEEDS] [--sonar-analysis ID] [--require-sonar]');
else validate(values).catch(error => { console.error(`FlakeOps: ${error.message}`); process.exitCode = 1; });
}
