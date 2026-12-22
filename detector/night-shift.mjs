import { spawnSync } from 'node:child_process';
import { appendFileSync, constants, existsSync, mkdirSync, mkdtempSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { AgentWorkflowRunner, FileOmegaDurableTaskJournalStore, OmegaRuntime, ToolRegistry,
  defineWorkflow, inputStep, tool, toolStep } from '@future-agi/omega-core';
import { assertSafeOutputPath, childFile, readRegularFile, trustedDirectory, writeSafeJson } from './safe-paths.mjs';
import { within } from './repair-policy.mjs';

const home = dirname(fileURLToPath(import.meta.url));
const repoRoot = dirname(home);
const defaultProject = join(repoRoot, 'js-tod-sample');
const defaultRunsDir = join(repoRoot, 'runs');
const quotaPattern = /(resource_exhausted|quota|rate.?limit|429|413|payload too large|exhausted|billing)/i;

const readJson = path => JSON.parse(readRegularFile(path));

export function seedsForCycle(cycleIndex, seedsPerCycle = 5) {
  const start = (cycleIndex - 1) * seedsPerCycle + 1;
  return Array.from({ length: seedsPerCycle }, (_, offset) => start + offset);
}

export function formatShiftLogLine(stage, message, now = new Date()) {
  const iso = now.toISOString();
  const clock = iso.slice(11, 19);
  return `${iso} | ${clock} UTC | [${stage}] ${message}`;
}

function appendLog(root, stage, message, now = new Date()) {
  const line = formatShiftLogLine(stage, message, now);
  appendFileSync(childFile(root, 'night-shift.log'), `${line}\n`, {
    mode: 0o600,
    flag: constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW,
  });
  return line;
}

function acquireLock(root) {
  const lockPath = childFile(root, 'night-shift.pid');
  const writeLock = () => writeFileSync(lockPath, `${process.pid}\n`, { flag: 'wx', mode: 0o600, flush: true });
  try { writeLock(); } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const pid = Number(readRegularFile(lockPath).trim());
    if (!Number.isInteger(pid) || pid < 1) throw new Error('Invalid night-shift lock.');
    try { process.kill(pid, 0); throw new Error(`Night Shift is already active (PID ${pid}).`); }
    catch (check) { if (check.code !== 'ESRCH') throw check; }
    unlinkSync(lockPath);
    writeLock();
  }
  return () => { if (existsSync(lockPath)) unlinkSync(lockPath); };
}

export function runDetectionCycle(root, config, cycleIndex) {
  const seeds = seedsForCycle(cycleIndex, config.seedsPerCycle);
  const cycleDir = join(root, `cycle-${String(cycleIndex).padStart(3, '0')}`);
  assertSafeOutputPath(cycleDir);
  mkdirSync(cycleDir, { recursive: true, mode: 0o700 });
  const trustedCycleDir = trustedDirectory(cycleDir);
  const detectorOut = join(trustedCycleDir, 'detector');
  assertSafeOutputPath(detectorOut);
  mkdirSync(detectorOut, { recursive: true, mode: 0o700 });
  const env = { ...process.env };
  delete env.SONAR_TOKEN;
  delete env.FLAKEOPS_MODEL_API_KEY;
  delete env.OPENAI_API_KEY;
  const detectChild = spawnSync(process.execPath, [
    join(home, 'detect.mjs'), '--project', config.project, '--seeds', seeds.join(','), '--out', detectorOut,
  ], { cwd: home, env, encoding: 'utf8', timeout: 15 * 60_000, maxBuffer: 16 * 1024 * 1024 });
  if (detectChild.error || detectChild.status !== 0) {
    return {
      cycle: cycleIndex, status: 'failed', seeds, completedAt: new Date().toISOString(),
      error: detectChild.error?.message ?? detectChild.stderr?.trim() ?? `Detector exit ${detectChild.status}`,
    };
  }
  const reportPath = childFile(detectorOut, 'detection-report.json');
  const report = readJson(reportPath);
  const summary = report.summary ?? { total: 0, flaky: 0, consistentlyFailing: 0, consistentlyPassing: 0 };
  const result = {
    cycle: cycleIndex, status: 'completed', seeds, completedAt: new Date().toISOString(),
    detectorReport: reportPath, summary, aiStatus: 'skipped', aiNote: null,
  };
  const shouldRunAi = !config.deterministicOnly && summary.flaky > 0 &&
    (cycleIndex === 1 || (config.aiEvery > 0 && (cycleIndex - 1) % config.aiEvery === 0));
  if (shouldRunAi) {
    const pipelineOut = join(trustedCycleDir, 'pipeline');
    assertSafeOutputPath(pipelineOut);
    mkdirSync(pipelineOut, { recursive: true, mode: 0o700 });
    const args = [join(home, 'flakeops.mjs'), '--project', config.project, '--seeds', seeds.join(','), '--out', pipelineOut];
    if (config.investigatorProvider) args.push('--investigator-provider', config.investigatorProvider);
    if (config.investigatorModel) args.push('--investigator-model', config.investigatorModel);
    if (config.investigatorBaseUrl) args.push('--investigator-base-url', config.investigatorBaseUrl);
    if (config.repairProvider) args.push('--repair-provider', config.repairProvider);
    if (config.repairModel) args.push('--repair-model', config.repairModel);
    if (config.sonarAnalysis) args.push('--sonar-analysis', config.sonarAnalysis);
    const pipeChild = spawnSync(process.execPath, args, {
      cwd: home, env: { ...process.env }, encoding: 'utf8', timeout: 20 * 60_000, maxBuffer: 16 * 1024 * 1024,
    });
    const combined = `${pipeChild.stdout ?? ''}\n${pipeChild.stderr ?? ''}`.trim();
    if (pipeChild.status === 0) {
      result.aiStatus = 'completed';
      result.aiNote = 'Full Omega 4-agent pipeline completed (no auto-merge).';
    } else if (quotaPattern.test(combined)) {
      result.aiStatus = 'quota-limited';
      result.aiNote = 'AI provider hit quota/rate limit; continued deterministic flake sweeps.';
    } else {
      result.aiStatus = 'failed';
      result.aiNote = (pipeChild.stderr || pipeChild.stdout || `Exit ${pipeChild.status}`).trim().slice(0, 240);
    }
  }
  return result;
}

export function renderMorningReport(state, config) {
  const completed = state.cycles.filter(item => item.status === 'completed');
  const failed = state.cycles.filter(item => item.status === 'failed');
  const quotaEvents = state.cycles.filter(item => item.aiStatus === 'quota-limited');
  const aiFailures = state.cycles.filter(item => item.aiStatus === 'failed');
  const totalSeeds = completed.reduce((acc, item) => acc + item.seeds.length, 0);
  const flakyHits = completed.reduce((acc, item) => acc + (item.summary?.flaky ?? 0), 0);
  const consistentFails = completed.reduce((acc, item) => acc + (item.summary?.consistentlyFailing ?? 0), 0);
  const startedAt = new Date(state.startedAt);
  const finishedAt = new Date(state.finishedAt ?? new Date().toISOString());
  const elapsedMin = Math.max(0, Math.round((finishedAt - startedAt) / 60_000));
  const hours = Math.floor(elapsedMin / 60);
  const mins = elapsedMin % 60;
  const issues = [];
  if (failed.length) issues.push(`- ${failed.length} cycle(s) failed during Jest execution and were logged for inspection.`);
  if (quotaEvents.length) issues.push(`- AI provider hit quota/rate limits on ${quotaEvents.length} cycle(s); FlakeOps fell back to deterministic detection instead of crashing.`);
  if (aiFailures.length) issues.push(`- AI investigation/repair reported errors on ${aiFailures.length} cycle(s): ${aiFailures[0].aiNote}`);
  if (consistentFails > 0) issues.push(`- Pre-existing consistently failing control test(s) remained broken (intentionally left untouched by FlakeOps).`);
  issues.push('- Merge policy: **No patches were auto-merged.** Every proposed repair requires passing SonarQube Cloud quality gate + human approval.');

  return [
    '# FlakeOps — Morning Shift Handover Report',
    '',
    `**Shift Window:** ${state.startedAt} -> ${finishedAt.toISOString()} (${hours}h ${mins}m)`,
    `**Target Project:** \`${basename(config.project)}\``,
    `**Cycles Completed:** ${completed.length} / ${config.plannedCycles} (${totalSeeds} distinct randomized seeds tested)`,
    `**Crash Recoveries (Pull-the-Plug):** ${state.recoveries}`,
    `**SonarQube Gate Policy:** Enforced (merge blocked until gate passes)`,
    '',
    '## What Happened While You Slept',
    `- Ran **${completed.length}** unattended Omega-checkpointed cycles across **${totalSeeds}** distinct Jest seeds.`,
    `- Detected **${flakyHits}** flaky test observation(s) across cycles and tracked **${consistentFails}** consistently failing control observation(s) separately.`,
    `- Saved durable Omega checkpoints after every cycle so restarts never repeated finished work.`,
    '',
    '## Needs Your Attention / What Went Wrong',
    ...issues,
    '',
    '## Cycle Breakdown',
    '| Cycle | Seeds | Status | Flaky | Failing | AI Stage |',
    '|---:|---|---|---:|---:|---|',
    ...state.cycles.map(c =>
      `| ${c.cycle} | ${c.seeds[0]}..${c.seeds.at(-1)} | ${c.status} | ${c.summary?.flaky ?? '-'} | ${c.summary?.consistentlyFailing ?? '-'} | ${c.aiStatus ?? '-'} |`),
    '',
  ].join('\n');
}

export async function runCampaign(root, config, {
  executeCycle = runDetectionCycle,
  sleep = ms => new Promise(done => setTimeout(done, ms)),
  now = () => new Date(),
  afterCheckpoint,
} = {}) {
  root = trustedDirectory(root);
  const statePath = childFile(root, 'campaign-state.json');
  const checkpointPath = childFile(root, 'omega-checkpoint.json');
  const existing = existsSync(statePath) ? readJson(statePath) : null;
  const state = existing ?? {
    schemaVersion: 1, startedAt: now().toISOString(), finishedAt: null, recoveries: 0, cycles: [],
  };
  if (existing) {
    state.recoveries += 1;
    writeSafeJson(statePath, state);
    appendLog(root, 'system', `Process restarted — resuming from cycle ${state.cycles.length + 1} of ${config.plannedCycles} without repeating completed work`, now());
  } else {
    writeSafeJson(statePath, state);
    appendLog(root, 'system', `Night Shift started (${config.plannedCycles} planned cycles, target=${basename(config.project)})`, now());
  }

  const tools = new ToolRegistry();
  const steps = [inputStep()];
  for (let i = 1; i <= config.plannedCycles; i++) {
    const stepId = `cycle_${i}`;
    tools.register(tool({
      name: `run_${stepId}`,
      description: `Execute FlakeOps Night Shift cycle ${i}`,
      inputSchema: {},
      annotations: { idempotent: true },
      execute: async () => {
        const already = state.cycles.find(entry => entry.cycle === i);
        if (already) return already;
        if (i > 1 && config.intervalMs > 0) {
          appendLog(root, 'omega', `Waiting ${Math.round(config.intervalMs / 1000)}s before cycle ${i}/${config.plannedCycles}`, now());
          await sleep(config.intervalMs);
        }
        appendLog(root, 'detector', `Starting cycle ${i}/${config.plannedCycles} (seeds ${seedsForCycle(i, config.seedsPerCycle).join(',')})`, now());
        const outcome = await executeCycle(root, config, i);
        state.cycles.push(outcome);
        writeSafeJson(statePath, state);
        if (outcome.status === 'completed') {
          appendLog(root, 'cycle', `Cycle ${i}/${config.plannedCycles} complete: ${outcome.summary.flaky} flaky, ${outcome.summary.consistentlyFailing} failing, ${outcome.summary.consistentlyPassing} passing (AI: ${outcome.aiStatus})`, now());
        } else {
          appendLog(root, 'error', `Cycle ${i}/${config.plannedCycles} failed: ${outcome.error}`, now());
        }
        return outcome;
      },
    }));
    steps.push(toolStep(stepId, `run_${stepId}`, { arguments: {} }));
  }

  const { workflow } = defineWorkflow({ id: 'flakeops-night-shift-v1', name: 'FlakeOps Night Shift', steps });
  const runner = new AgentWorkflowRunner({
    runtime: new OmegaRuntime({ tools }),
    durability: 'sync',
    journal: { store: new FileOmegaDurableTaskJournalStore(childFile(root, 'omega-tool-journal.json')), runId: basename(root) },
    onCheckpoint: async (checkpoint, { workflowRunId }) => {
      writeSafeJson(checkpointPath, { checkpoint, runId: workflowRunId });
      await afterCheckpoint?.(checkpoint, state);
    },
  });

  const saved = existsSync(checkpointPath) ? readJson(checkpointPath) : null;
  const workflowResult = saved
    ? await runner.resume(workflow, { input: {} }, saved)
    : await runner.run(workflow, { input: {} });

  state.finishedAt = now().toISOString();
  writeSafeJson(statePath, state);
  const markdown = renderMorningReport(state, config);
  const reportMdPath = childFile(root, 'morning-report.md');
  writeFileSync(reportMdPath, markdown, { mode: 0o600 });
  const reportJsonPath = childFile(root, 'morning-report.json');
  writeSafeJson(reportJsonPath, { ...state, config, omegaStatus: workflowResult.status });
  appendLog(root, 'report', `Morning report generated: ${basename(reportMdPath)} (status=${workflowResult.status})`, now());
  return { state, workflowResult, reportMdPath, reportJsonPath };
}

function positiveNumber(value, fallback, label) {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) throw new Error(`Invalid ${label}: ${value}`);
  return parsed;
}

export async function main(argv = process.argv.slice(2)) {
  const { values } = parseArgs({
    args: argv,
    options: {
      project: { type: 'string' },
      out: { type: 'string' },
      resume: { type: 'string' },
      'duration-hours': { type: 'string' },
      'duration-minutes': { type: 'string' },
      'interval-minutes': { type: 'string' },
      'max-cycles': { type: 'string' },
      'seeds-per-cycle': { type: 'string' },
      'ai-every': { type: 'string' },
      'deterministic-only': { type: 'boolean' },
      'investigator-provider': { type: 'string' },
      'investigator-model': { type: 'string' },
      'investigator-base-url': { type: 'string' },
      'repair-provider': { type: 'string' },
      'repair-model': { type: 'string' },
      'sonar-analysis': { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    console.log('Usage: npm run night-shift -- [--project DIR] [--out DIR] [--duration-hours 6] [--interval-minutes 15]\n' +
      '  [--max-cycles N] [--seeds-per-cycle 5] [--ai-every 4] [--deterministic-only]\n' +
      '  [--investigator-provider P --investigator-model M --repair-provider P --repair-model M]\n' +
      'Resume: npm run night-shift -- --resume RUN_DIRECTORY');
    return;
  }
  let root;
  let config;
  if (values.resume) {
    const requested = resolve(values.resume);
    assertSafeOutputPath(requested);
    root = trustedDirectory(requested);
    config = readJson(childFile(root, 'campaign-config.json'));
  } else {
    const project = trustedDirectory(values.project ?? defaultProject);
    const outParent = assertSafeOutputPath(values.out ?? defaultRunsDir);
    if (!existsSync(outParent)) mkdirSync(outParent, { recursive: true, mode: 0o700 });
    const trustedParent = trustedDirectory(outParent);
    if (within(project, trustedParent)) throw new Error('Night Shift output must be outside the target project.');
    const durationMin = values['duration-minutes'] !== undefined
      ? positiveNumber(values['duration-minutes'], 360, 'duration-minutes')
      : positiveNumber(values['duration-hours'], 6, 'duration-hours') * 60;
    const intervalMin = positiveNumber(values['interval-minutes'], 15, 'interval-minutes');
    const calculatedCycles = intervalMin > 0 ? Math.max(1, Math.floor(durationMin / intervalMin) + 1) : 1;
    const plannedCycles = values['max-cycles'] !== undefined
      ? Math.max(1, Math.floor(positiveNumber(values['max-cycles'], 1, 'max-cycles')))
      : calculatedCycles;
    const seedsPerCycle = Math.max(2, Math.floor(positiveNumber(values['seeds-per-cycle'], 5, 'seeds-per-cycle')));
    const aiEvery = Math.floor(positiveNumber(values['ai-every'], 4, 'ai-every'));
    config = {
      version: 1, project, plannedCycles, seedsPerCycle, aiEvery,
      intervalMs: Math.round(intervalMin * 60_000),
      deterministicOnly: Boolean(values['deterministic-only']),
      investigatorProvider: values['investigator-provider'],
      investigatorModel: values['investigator-model'],
      investigatorBaseUrl: values['investigator-base-url'],
      repairProvider: values['repair-provider'],
      repairModel: values['repair-model'],
      sonarAnalysis: values['sonar-analysis'],
    };
    root = realpathSync(mkdtempSync(join(trustedParent, 'night-shift-')));
    writeSafeJson(childFile(root, 'campaign-config.json'), config);
  }
  console.log(`Night Shift run: ${root}`);
  const unlock = acquireLock(root);
  try {
    const { reportMdPath, workflowResult } = await runCampaign(root, config);
    console.log(`Morning report: ${reportMdPath} (${workflowResult.status})`);
    if (workflowResult.status !== 'succeeded') process.exitCode = 1;
  } finally { unlock(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(`Night Shift: ${error.message}`);
    process.exitCode = 1;
  });
}
