import { appendFileSync, constants, existsSync } from 'node:fs';
import { childFile, readRegularFile, trustedDirectory, writeSafeJson } from './safe-paths.mjs';
import { basename, join } from 'node:path';
import { AgentWorkflowRunner, FileOmegaDurableTaskJournalStore, OmegaRuntime, ToolRegistry,
  defineWorkflow, inputStep, tool, toolStep } from '@future-agi/omega-core';

export const stages = ['detector', 'investigator', 'repair', 'validator'];
export const readJson = path => JSON.parse(readRegularFile(path));
export const writeJson = writeSafeJson;

export function engine(root) {
  root = trustedDirectory(root);
  const file = (kind, key) => childFile(root, `${kind}-${key}.json`);
  const log = (event, fields = {}) => appendFileSync(childFile(root, 'execution.jsonl'),
    `${JSON.stringify({ time: new Date().toISOString(), event, ...fields })}\n`,
    { mode: 0o600, flag: constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW });
  const resultFor = stage => existsSync(file('stage', stage)) ? readJson(file('stage', stage)) : null;

  async function attempt(key, fn) {
    if (!/^[a-z0-9-]+$/.test(key)) throw new Error('Invalid operation key');
    const path = file('operation', key);
    let state = existsSync(path) ? readJson(path) : { attempts: 0 };
    if (state.result) return state.result;
    while (state.attempts < 2) {
      const attempts = state.attempts + 1;
      state = { attempts };
      writeJson(path, state);
      log('operation.start', { key, attempt: attempts });
      try {
        const result = await fn(attempts);
        writeJson(path, { attempts, result });
        log('operation.completed', { key, attempt: attempts });
        return result;
      } catch (error) {
        state = { attempts, error: error.message };
        writeJson(path, state);
        log('operation.failed', { key, attempt: attempts, error: state.error });
      }
    }
    const result = { status: 'failed', error: state.error ?? 'Interrupted during the final attempt.' };
    writeJson(path, { ...state, result });
    return result;
  }

  async function run(handlers, { afterCheckpoint } = {}) {
    const tools = new ToolRegistry();
    for (const [index, stage] of stages.entries()) {
      tools.register(tool({ name: `run_${stage}`, description: `Run the FlakeOps ${stage} stage`, inputSchema: {},
        annotations: { idempotent: true }, execute: async () => {
          const recorded = resultFor(stage);
          if (recorded) {
            log('stage.reused', { stage });
            return recorded;
          }
          const prior = resultFor(stages[index - 1]);
          const result = await handlers[stage](prior, { attempt, log });
          writeJson(file('stage', stage), result);
          log('stage.completed', { stage, status: result.status });
          return result;
        },
      }));
    }
    const { workflow } = defineWorkflow({ id: 'flakeops-v1', name: 'FlakeOps', steps: [inputStep(),
      ...stages.map(stage => toolStep(stage, `run_${stage}`, { arguments: {} })),
    ] });
    const checkpointPath = childFile(root, 'omega-checkpoint.json');
    const runner = new AgentWorkflowRunner({ runtime: new OmegaRuntime({ tools }), durability: 'sync',
      journal: { store: new FileOmegaDurableTaskJournalStore(childFile(root, 'omega-tool-journal.json')), runId: basename(root) },
      onCheckpoint: async (checkpoint, { workflowRunId }) => {
        writeJson(checkpointPath, { checkpoint, runId: workflowRunId });
        log('omega.checkpoint', { runId: workflowRunId });
        await afterCheckpoint?.(checkpoint);
      },
      onEvent: ({ kind, nodeId }) => log(kind, { nodeId }),
    });
    const input = { input: {} };
    const saved = existsSync(checkpointPath) ? readJson(checkpointPath) : null;
    if (saved) log('omega.resume', { runId: saved.runId });
    return saved ? runner.resume(workflow, input, saved) : runner.run(workflow, input);
  }
  return { run, resultFor, log };
}

export function morningReport(root, execution, omegaStatus) {
  const outputs = Object.fromEntries(stages.map(stage => [stage, execution.resultFor(stage)]));
  const validation = outputs.validator;
  const eligibleForMerge = omegaStatus === 'succeeded' && validation?.status === 'completed' &&
    validation.jest === 'passed' && validation.sonarQualityGate?.status === 'passed' &&
    validation.unpatchedTargets?.length === 0 && !outputs.repair?.review?.length && !outputs.repair?.failed?.length;
  const degraded = Object.values(outputs).some(result => result?.status === 'failed') ||
    outputs.repair?.failed?.length || validation?.jest === 'rejected' || validation?.sonarQualityGate?.status === 'failed';
  const report = { schemaVersion: 1, generatedAt: new Date().toISOString(), omegaStatus,
    status: degraded ? 'failed' : eligibleForMerge ? 'eligible' : 'pending', stages: outputs,
    humanReview: outputs.repair?.review ?? [], merge: { eligible: eligibleForMerge, performed: false },
    sonarQualityGate: validation?.sonarQualityGate ?? { status: 'pending', reason: 'No candidate was validated.' } };
  const path = join(root, 'morning-report.json');
  writeJson(path, report);
  return { path, report };
}
