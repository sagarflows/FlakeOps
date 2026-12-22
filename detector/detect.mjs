import {
  AgentWorkflowRunner, OmegaRuntime, ToolRegistry, defineWorkflow, inputStep, tool, toolStep,
} from '@future-agi/omega-core';
import { existsSync, mkdirSync } from 'node:fs';
import { assertSafeOutputPath, childFile, readRegularFile, trustedDirectory, writeSafeJson } from './safe-paths.mjs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { buildReport, resolveJest, runJest } from './results.mjs';
import { identityVersion } from './test-identity.mjs';

const usage = 'Usage: npm run detect -- --project PATH --seeds 1,2,3,4,5 --out RUN_DIR';
const defaults = {
  project: fileURLToPath(new URL('../js-tod-sample', import.meta.url)),
  seeds: '1,2,3,4,5',
  out: fileURLToPath(new URL('./runs/sample', import.meta.url)),
};

export function parseSeeds(text) {
  const tokens = text.split(',').map(token => token.trim());
  const seeds = tokens.map(Number);
  if (seeds.length < 2 || new Set(seeds).size !== seeds.length || tokens.some((token, index) =>
    !/^-?\d+$/.test(token) || seeds[index] < -2147483648 || seeds[index] > 2147483647)) {
    throw new Error('--seeds requires at least two distinct comma-separated signed 32-bit integers.');
  }
  return seeds;
}

const readJson = path => JSON.parse(readRegularFile(path));

async function detect({ project, seeds, out }) {
  project = trustedDirectory(project);
  seeds = parseSeeds(seeds);
  out = assertSafeOutputPath(out);
  if (!existsSync(join(project, 'package.json'))) throw new Error(`No package.json in ${project}`);
  const jest = resolveJest(project);
  const config = { schemaVersion: 1, identityVersion, project, jestVersion: jest.version, execution: jest.execution, seeds };
  mkdirSync(out, { recursive: true });
  out = trustedDirectory(out);
  const manifest = childFile(out, 'run.json');
  if (!existsSync(manifest)) writeSafeJson(manifest, config);
  else if (JSON.stringify(readJson(manifest)) !== JSON.stringify(config)) {
    throw new Error('Saved run configuration differs; use a new --out directory.');
  }

  const pathForSeed = seed => childFile(out, `seed-${seed}.json`);
  const reportPath = childFile(out, 'detection-report.json');
  const pending = seeds.filter(seed => !existsSync(pathForSeed(seed)));
  console.log(`Resuming with ${seeds.length - pending.length}/${seeds.length} seeds saved.`);
  const tools = new ToolRegistry();
  let stepError;
  const register = (name, description, inputSchema, execute) => tools.register(tool({
    name, description, inputSchema,
    execute: args => {
      try {
        return execute(args);
      } catch (error) {
        stepError = error;
        throw error;
      }
    },
  }));
  register('run_seed', 'Run seeded Jest and checkpoint the result', { seed: 'number' }, ({ seed }) => {
    if (stepError) throw stepError;
    const run = runJest(project, jest.bin, seed);
    writeSafeJson(pathForSeed(seed), run);
    console.log(`Saved seed ${seed} (Jest exit ${run.exitCode}).`);
    return { seed, exitCode: run.exitCode };
  });
  register('write_report', 'Aggregate completed seed results', {}, () => {
    if (stepError) throw stepError;
    const runs = seeds.map(seed => readJson(pathForSeed(seed)));
    const report = buildReport(config, runs);
    writeSafeJson(reportPath, report);
    return report.summary;
  });
  const { workflow } = defineWorkflow({
    id: 'flakeops-detector', name: 'FlakeOps Detector', steps: [
      inputStep(),
      ...pending.map(seed => toolStep(`seed_${seed < 0 ? `neg${-seed}` : seed}`, 'run_seed', {
        arguments: { seed },
      })),
      toolStep('report', 'write_report', { arguments: {} }),
    ],
  });
  const runner = new AgentWorkflowRunner({ runtime: new OmegaRuntime({ tools }) });
  const result = await runner.run(workflow, { input: {} }, { maxSupersteps: pending.length + 3 });
  if (stepError) throw stepError;
  if (result.status !== 'succeeded' || !existsSync(reportPath)) {
    throw new Error(`Omega workflow ended with status ${result.status} without producing a report.`);
  }
  console.log(`Detection report: ${reportPath}`);
}

async function main() {
  const { values } = parseArgs({ options: {
    project: { type: 'string', default: defaults.project },
    seeds: { type: 'string', default: defaults.seeds },
    out: { type: 'string', default: defaults.out },
    help: { type: 'boolean', short: 'h' },
  } });
  if (values.help) console.log(usage);
  else await detect(values);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(`FlakeOps: ${error.message}`);
    process.exitCode = 1;
  });
}
