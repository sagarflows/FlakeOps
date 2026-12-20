import { spawnSync } from 'node:child_process';
import { assertSafeOutputPath, childFile, scopedPath, trustedDirectory } from './safe-paths.mjs';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { parseSeeds } from './detect.mjs';
import { executionIdentity } from './results.mjs';
import { approvalToken } from './repair.mjs';
import { within } from './repair-policy.mjs';
import { engine, morningReport, readJson, writeJson } from './pipeline-engine.mjs';

const home = dirname(fileURLToPath(import.meta.url));
const sample = join(home, 'runs/sample');
const cached = {
  detection: join(sample, 'detection-report.json'), investigation: join(sample, 'investigation-report.json'),

};
const modelEnv = ['FLAKEOPS_MODEL_API_KEY', 'OPENAI_API_KEY'];

function launch(root, key, attempt, file, args) {
  const env = { ...process.env };
  if (key !== 'validator') delete env.SONAR_TOKEN;
  if (key === 'detector' || key === 'validator') for (const name of modelEnv) delete env[name];
  const child = spawnSync(process.execPath, [join(home, file), ...args], { cwd: home, env, encoding: 'utf8',
    timeout: 30 * 60_000, maxBuffer: 32 * 1024 * 1024 });
  for (const stream of ['stdout', 'stderr']) {
    const log = childFile(root, `${key}-${attempt}.${stream}.log`);
    writeFileSync(log, child[stream] ?? '', { mode: 0o600, flag: 'wx' });
  }
  return child;
}

function ensureExit(child, key) {
  if (child.error || child.status !== 0) {
    throw new Error(`${key} failed: ${child.error?.message ?? child.signal ?? `exit ${child.status}`}; see operation logs.`);
  }
}

function findReport(dir, prefix, name) {
  const paths = readdirSync(dir).filter(entry => entry.startsWith(prefix)).map(entry => join(dir, entry, name)).filter(existsSync);
  if (paths.length > 1) throw new Error(`Ambiguous ${name} in ${dir}`);
  return paths[0];
}

function handlers(root, config) {
  const previousReport = (key, number, prefix, name, accept) => {
    for (let i = number; i >= 1; i--) {
      const folder = join(root, `${key}-${i}`);
      const report = existsSync(folder) && findReport(folder, prefix, name);
      if (report && accept(readJson(report))) return report;
    }
  };
  const directory = key => {
    const path = join(root, key);
    assertSafeOutputPath(path);
    mkdirSync(path, { recursive: true, mode: 0o700 });
    return trustedDirectory(path);
  };
  const reviewFor = investigation => investigation.investigations.filter(item => item.humanReview !== false)
    .map(({ id, name, file, reviewReasons }) => ({ id, name, file, reasons: reviewReasons ?? [], status: 'approvalRequired' }));
  return {
    detector: (_, { attempt }) => attempt('detector', number => {
      const out = config.cached ? sample : directory('detector');
      const report = config.cached ? cached.detection : join(out, 'detection-report.json');
      if (!config.cached && !existsSync(report)) ensureExit(launch(root, 'detector', number, 'detect.mjs',
        ['--project', config.project, '--seeds', config.seeds, '--out', out]), 'Detector');
      const data = readJson(report);
      if (data.project !== config.project || data.seeds.join(',') !== config.seeds) throw new Error('Detector artifact does not match the run.');
      return { status: 'completed', mode: config.cached ? 'cached' : 'executed', report, summary: data.summary };
    }),
    investigator: (detector, { attempt }) => detector?.status !== 'completed'
      ? { status: 'skipped', reason: 'No successful detector report.' }
      : attempt('investigator', number => {
        const out = config.cached ? sample : directory('investigator');
        const report = config.cached ? cached.investigation : join(out, 'investigation-report.json');
        if (!config.cached && !existsSync(report)) {
          const args = ['--report', detector.report, '--project', config.project, '--out', out];
          if (readJson(detector.report).summary.flaky && (!config.investigatorProvider || !config.investigatorModel)) {
            throw new Error('Set --investigator-provider and --investigator-model for live diagnoses.');
          }
          if (config.investigatorProvider) args.push('--provider', config.investigatorProvider);
          if (config.investigatorModel) args.push('--model', config.investigatorModel);
          if (config.investigatorBaseUrl) args.push('--base-url', config.investigatorBaseUrl);
          ensureExit(launch(root, 'investigator', number, 'investigate.mjs', args), 'Investigator');
        }
        const data = readJson(report);
        if (data.detectorReport !== detector.report || data.project !== config.project) throw new Error('Investigation artifact lineage mismatch.');
        return { status: 'completed', mode: config.cached ? 'cached' : 'executed', report, summary: data.summary,
          model: data.summary.total ? data.model : null, diagnosticsWithModelOutput: data.investigations.filter(item => item.modelConfidence).length };
      }),
    repair: async (investigator, { attempt }) => {
      if (investigator?.status !== 'completed') return { status: 'skipped', reports: [], reason: 'No successful investigation report.' };
      const text = readFileSync(investigator.report, 'utf8');
      const investigation = JSON.parse(text);
      const review = reviewFor(investigation);
      if (config.cached) {
        const reports = config.cachedRepairs.map(path => {
          const report = readJson(path);
          if (report.investigationReport !== investigator.report) throw new Error('Cached repair lineage mismatch.');
          return path;
        });
        const historicallyApproved = new Set(reports.flatMap(path => readJson(path).cases.filter(item =>
          item.status === 'proposed' && item.explicitlyApproved).map(item => item.id)));
        return { status: 'completed', mode: 'cached', reports, review: review.filter(item => !historicallyApproved.has(item.id)),
          historicalApprovals: [...historicallyApproved], failed: [] };
      }
      const reports = [];
      const failed = [];
      for (const item of investigation.investigations.filter(item => item.humanReview === false)) {
        const token = approvalToken(text, item);
        const key = `repair-${token}`;
        const result = await attempt(key, number => {
          if (!config.repairProvider || !config.repairModel) throw new Error('Set --repair-provider and --repair-model for live repair.');
          const out = directory(`${key}-${number}`);
          const prior = previousReport(key, number, 'repair-', 'repair-report.json', data =>
            data.cases.some(entry => entry.id === item.id && entry.status === 'proposed'));
          if (!prior) ensureExit(launch(root, key, number, 'repair.mjs', ['--report', investigator.report,
            '--out', out, '--project', config.project, '--artifact-root', root, '--case', token, '--provider', config.repairProvider, '--model', config.repairModel]), 'Repair');
          const report = prior ?? findReport(out, 'repair-', 'repair-report.json');
          const generated = report && readJson(report).cases.find(entry => entry.id === item.id);
          if (generated?.status !== 'proposed') throw new Error(generated?.reason ?? 'No proposed patch.');
          return { status: 'completed', report };
        });
        if (result.report) reports.push(result.report);
        else failed.push({ id: item.id, name: item.name, reason: result.error });
      }
      return { status: reports.length || !failed.length ? 'completed' : 'failed', mode: reports.length || failed.length ? 'executed' : 'skipped',
        reports, review, failed, model: config.repairModel ? { provider: config.repairProvider, tag: config.repairModel } : null };
    },
    validator: (repair, { attempt }) => !repair?.reports?.length
      ? { status: 'skipped', reason: 'No repair candidates eligible for validation.' }
      : attempt('validator', number => {
        const out = directory(`validator-${number}`);
        const prior = previousReport('validator', number, 'validation-', 'validation-report.json', () => true);
        const args = ['--out', out, '--project', config.project, '--artifact-root', config.cached ? sample : root, '--allow-partial', ...repair.reports.flatMap(path => ['--repair', path])];
        if (config.execution) args.push('--seeds', config.seeds);
        if (config.sonarAnalysis) args.push('--sonar-analysis', config.sonarAnalysis);
        const child = prior ? null : launch(root, 'validator', number, 'validate.mjs', args);
        const report = prior ?? findReport(out, 'validation-', 'validation-report.json');
        if (!report) {
          if (child) ensureExit(child, 'Validator');
          throw new Error('Validator produced no report.');
        }
        const data = readJson(report);
        return { status: 'completed', mode: 'executed', report, jest: data.status, summary: data.summary ?? null,
          sonarQualityGate: data.sonarQualityGate, unpatchedTargets: data.unpatchedTargets ?? [], error: data.error ?? null };
      }),
  };
}

function lock(root) {
  const path = childFile(root, 'workflow.pid');
  const acquire = () => writeFileSync(path, `${process.pid}\n`, { flag: 'wx', mode: 0o600, flush: true });
  try { acquire(); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const pid = Number(readFileSync(path, 'utf8').trim());
    if (!Number.isInteger(pid) || pid < 1) throw new Error('Invalid run lock.');
    try { process.kill(pid, 0); throw new Error(`Workflow is already active (PID ${pid}).`); }
    catch (check) { if (check.code !== 'ESRCH') throw check; }
    unlinkSync(path);
    acquire();
  }
  return () => unlinkSync(path);
}

async function main() {
  const { values } = parseArgs({ options: {
    project: { type: 'string' }, seeds: { type: 'string' }, out: { type: 'string' }, resume: { type: 'string' },
    'cached-sample': { type: 'boolean' }, 'cached-repair': { type: 'string', multiple: true }, 'investigator-provider': { type: 'string' },
    'investigator-model': { type: 'string' }, 'investigator-base-url': { type: 'string' },
    'repair-provider': { type: 'string' }, 'repair-model': { type: 'string' }, 'sonar-analysis': { type: 'string' },
    help: { type: 'boolean', short: 'h' },
  } });
  if (values.help) {
    console.log('Usage: npm run flakeops -- [--project DIR] [--out EXISTING_DIR] [--seeds LIST] [--cached-sample --cached-repair REPORT ...]\n' +
      '  [--investigator-provider PROVIDER --investigator-model TAG --investigator-base-url URL]\n' +
      '  [--repair-provider TIRION_PROFILE --repair-model TAG] [--sonar-analysis ID]\n' +
      'Resume: npm run flakeops -- --resume RUN_DIRECTORY');
    return;
  }
  let root;
  let config;
  if (values.resume) {
    if (Object.keys(values).length !== 1) throw new Error('--resume uses the saved run configuration.');
    const requested = resolve(values.resume);
    assertSafeOutputPath(requested);
    root = trustedDirectory(requested);
    config = readJson(join(root, 'workflow-config.json'));
    if (config.execution !== executionIdentity()) throw new Error('Resume requires the original Jest execution configuration.');
    if (config.version !== 1) throw new Error('Unsupported workflow configuration version.');
  } else {
    if (values['cached-sample'] && (values.project || values.seeds || values['sonar-analysis'])) {
      throw new Error('--cached-sample uses the recorded project and seeds, with no Sonar analysis.');
    }
    if (Boolean(values['cached-sample']) !== Boolean(values['cached-repair']?.length)) {
      throw new Error('--cached-sample and --cached-repair REPORT must be supplied together.');
    }
    const project = trustedDirectory(values.project ?? join(home, '../js-tod-sample'));
    const output = assertSafeOutputPath(values.out ?? join(home, 'runs'));
    if (!values.out) mkdirSync(output, { recursive: true, mode: 0o700 });
    const parent = trustedDirectory(output);
    if (within(project, parent)) throw new Error('Workflow output must be outside the target project.');
    const seeds = parseSeeds(values.seeds ?? '1,2,3,4,5').join(',');
    if (values['investigator-base-url']) {
      const endpoint = new URL(values['investigator-base-url']);
      if (!['https:', 'http:'].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
        throw new Error('Provider URL must be HTTP(S), with no embedded credentials, query or fragment.');
      }
    }
    config = { version: 1, project, seeds, execution: executionIdentity(), cached: Boolean(values['cached-sample']),
      cachedRepairs: values['cached-repair']?.map(scopedPath),
      investigatorProvider: values['investigator-provider'] ?? 'chatgpt',
      investigatorModel: values['investigator-model'] ?? ((!values['investigator-provider'] || values['investigator-provider'] === 'chatgpt') ? 'gpt-6.2-sol' : undefined),
      investigatorBaseUrl: values['investigator-base-url'], repairProvider: values['repair-provider'],
      repairModel: values['repair-model'], sonarAnalysis: values['sonar-analysis'] };
    root = mkdtempSync(join(parent, 'flakeops-'));
    writeJson(join(root, 'workflow-config.json'), config);
  }
  console.log(`FlakeOps run: ${root}`);
  const unlock = lock(root);
  const execution = engine(root);
  let status = 'failed';
  try {
    status = (await execution.run(handlers(root, config))).status;
  } finally {
    try {
      const { path, report } = morningReport(root, execution, status);
      console.log(`Morning report: ${path} (${report.status}; merge not performed)`);
      if (status !== 'succeeded' || report.status === 'failed') process.exitCode = 1;
    } finally { unlock(); }
  }
}

main().catch(error => { console.error(`FlakeOps: ${error.message}`); process.exitCode = 1; });