import assert from 'node:assert/strict';
import { existsSync, realpathSync, readdirSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { assessDiagnosis, diagnoseWithChatGPT, investigateCase } from './investigate.mjs';
import { collectSources, loadDetectionReport } from './investigation-evidence.mjs';
import { buildReport, resolveJest, runJest } from './results.mjs';

const project = realpathSync(fileURLToPath(new URL('../js-tod-sample', import.meta.url)));
const diagnosis = { rootCause: 'Example diagnosis', recommendedFix: 'Make setup independent.', confidence: 'high',
  evidenceIds: ['source-1', 'replay-passed', 'replay-failed'] };

test('replays the identities of both flaky JS-TOD tests with passing and failing controls', async () => {
  const jest = resolveJest(project);
  const runs = [1, 2].map(seed => runJest(project, jest.bin, seed));
  const report = buildReport({ seeds: [1, 2], project }, runs);
  const flaky = report.tests.filter(item => item.classification === 'flaky');
  assert.equal(flaky.length, 2);
  // Fresh processes: do not use the observations that built the detection report as reproduction evidence.
  const replay = new Map([1, 2].map(seed => [seed, runJest(project, jest.bin, seed)]));
  for (const item of flaky) {
    const result = await investigateCase(project, item, seed => replay.get(seed), async evidence => {
      assert.ok(evidence.sources.some(source => source.file === 'src/state.js'));
      assert.ok(evidence.recordedFailures[0].errors.length);
      return diagnosis;
    });
    assert.deepEqual(result.passingSeeds, [1]);
    assert.deepEqual(result.failingSeeds, [2]);
    const { reproduced, failureMatchesDetector, attempts } = result.evidence.reproduction;
    assert.equal(reproduced, true);
    assert.equal(failureMatchesDetector, true);
    assert.notDeepEqual(attempts[0].reportedOrder, attempts[1].reportedOrder);
    assert.equal(result.humanReview, false);
  }
});

test('ChatGPT uses the headless subscription profile without passing API keys', () => {
  let planner;
  const response = diagnoseWithChatGPT('test-model', { name: 'test evidence' }, (program, args, options) => {
    assert.equal(program, 'tirion');
    assert.equal(args[args.indexOf('--build-provider-profile') + 1], 'chatgpt');
    assert.equal(args[args.indexOf('--build-base-model') + 1], 'test-model');
    assert.ok(args.includes('plan') && args.includes('fail-on-ask') && args.includes('--ephemeral'));
    for (const key of ['OPENAI_API_KEY', 'FLAKEOPS_MODEL_API_KEY', 'SONAR_TOKEN']) assert.equal(options.env[key], undefined);
    planner = options.cwd;
    assert.deepEqual(readdirSync(planner), []);
    writeFileSync(args[args.indexOf('--output-last-message') + 1], `\`\`\`json\n${JSON.stringify(diagnosis)}\n\`\`\``);
    return { status: 0 };
  });
  assert.deepEqual(response, diagnosis);
  assert.ok(!existsSync(planner));
});

test('requires human review for non-reproduction, different errors, or medium confidence', () => {
  const sources = [{ id: 'source-1' }];
  const good = { reproduced: true, failureMatchesDetector: true,
    attempts: [{ id: 'replay-passed' }, { id: 'replay-failed' }] };
  assert.equal(assessDiagnosis(diagnosis, sources, { ...good, reproduced: false }).confidence, 'low');
  assert.equal(assessDiagnosis(diagnosis, sources, { ...good, failureMatchesDetector: false }).humanReview, true);
  const medium = assessDiagnosis({ ...diagnosis, confidence: 'medium' }, sources, good);
  assert.equal(medium.confidence, 'medium');
  assert.equal(medium.humanReview, true);
  assert.throws(() => assessDiagnosis({ ...diagnosis, evidenceIds: ['source-1', 'invented'] }, sources, good), /unknown evidence/);
});

test('flags inference errors and refuses boundary-escaping test source', async () => {
  assert.throws(() => collectSources(project, '../detector/results.mjs'), /not a supported local project file/);
  assert.throws(() => loadDetectionReport(fileURLToPath(new URL('./package.json', import.meta.url))), /schemaVersion/);
  const item = { id: 'example', name: 'example', file: 'tests/03-describe-order.test.js',
    observations: [{ seed: 1, status: 'passed', errors: [] }, { seed: 2, status: 'failed', errors: ['error'] }] };
  const result = await investigateCase(project, item, () => { throw new Error('Jest unavailable'); },
    async () => { throw new Error('Model unavailable'); });
  assert.equal(result.humanReview, true);
  assert.equal(result.rootCause, null);
  assert.match(result.reviewReasons[0], /Model unavailable/);
  assert.equal(result.evidence.reproduction.reproduced, false);
});
