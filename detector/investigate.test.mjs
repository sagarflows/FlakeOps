import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, realpathSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  MAX_EVIDENCE_BYTES,
  assessDiagnosis,
  boundEvidence,
  diagnoseWithChatGPT,
  diagnoseWithTirion,
  investigateCase,
  makeDiagnoser,
  resolveInvestigatorConfig,
} from './investigate.mjs';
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

test('Google uses the headless Tirion profile with gemini-helium and strips API keys', () => {
  const previous = {};
  const secretKeys = ['OPENAI_API_KEY', 'FLAKEOPS_MODEL_API_KEY', 'SONAR_TOKEN',
    'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY'];
  for (const key of secretKeys) {
    previous[key] = process.env[key];
    process.env[key] = `secret-${key}`;
  }
  let planner;
  try {
    const config = resolveInvestigatorConfig('google');
    assert.deepEqual(config, { provider: 'google', model: 'gemini-helium', runtime: 'Tirion headless' });
    assert.throws(() => resolveInvestigatorConfig('google', undefined, 'https://example.com'), /Google uses the endpoint configured by Tirion/);
    assert.throws(() => resolveInvestigatorConfig('chatgpt', undefined, 'https://example.com'), /ChatGPT uses the endpoint configured by Tirion/);
    assert.deepEqual(resolveInvestigatorConfig('chatgpt'), { provider: 'chatgpt', model: 'gpt-6.2-sol', runtime: 'Tirion headless' });
    assert.deepEqual(resolveInvestigatorConfig('ollama'), { provider: 'ollama', model: 'qwen3:4b', runtime: 'Omega' });
    assert.throws(() => resolveInvestigatorConfig('openai-compatible'), /Set --model/);
    assert.deepEqual(resolveInvestigatorConfig('openai-compatible', 'custom-model'),
      { provider: 'openai-compatible', model: 'custom-model', runtime: 'Omega' });
    assert.throws(() => diagnoseWithTirion('__proto__', 'gemini-helium', { name: 'test' }, () => ({ status: 0 })), /Unsupported Tirion provider profile/);

    const diagnose = makeDiagnoser(config.model, config.provider, undefined, (program, args, options) => {
      assert.equal(program, 'tirion');
      assert.equal(args[args.indexOf('--build-provider-profile') + 1], 'google');
      assert.equal(args[args.indexOf('--build-base-model') + 1], 'gemini-helium');
      assert.equal(args[args.indexOf('--mode') + 1], 'plan');
      assert.equal(args[args.indexOf('--prompt-permission-mode') + 1], 'fail-on-ask');
      assert.equal(args[args.indexOf('--timeout') + 1], '180');
      assert.equal(args[args.indexOf('--max-output-tokens') + 1], '2048');
      assert.ok(args.includes('--in-process') && args.includes('--ephemeral') && args.includes('--quiet'));
      assert.equal(options.timeout, 195_000);
      assert.equal(options.killSignal, 'SIGKILL');
      for (const key of secretKeys) assert.equal(options.env[key], undefined);
      planner = options.cwd;
      assert.deepEqual(readdirSync(planner), []);
      writeFileSync(args[args.indexOf('--output-last-message') + 1], JSON.stringify(diagnosis));
      return { status: 0 };
    });
    const response = diagnose({ name: 'test evidence' });
    assert.deepEqual(response, diagnosis);
    assert.ok(!existsSync(planner));
  } finally {
    for (const key of secretKeys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
});

test('bounds oversized evidence payloads before invoking Tirion', () => {
  const giantOutput = 'FULL_JEST_SENTINEL_'.repeat(10_000);
  const oversized = {
    name: 't'.repeat(2_000),
    file: 'tests/huge.test.js',
    fullJestOutput: giantOutput,
    benchmarkResults: Array.from({ length: 500 }, (_, i) => ({ id: `bench-${i}`, log: 'b'.repeat(500) })),
    passingSeeds: Array.from({ length: 100 }, (_, i) => i),
    failingSeeds: Array.from({ length: 100 }, (_, i) => i + 1000),
    sources: Array.from({ length: 10 }, (_, i) => ({
      id: `source-${i + 1}`,
      file: `src/file-${i}.js`,
      truncated: false,
      lines: 'line\n'.repeat(10_000),
    })),
    recordedFailures: Array.from({ length: 10 }, (_, i) => ({
      seed: i,
      errors: Array.from({ length: 5 }, () => 'Error line\n'.repeat(200)),
    })),
    replays: Array.from({ length: 4 }, (_, i) => ({
      id: i === 0 ? 'replay-passed' : i === 1 ? 'replay-failed' : `replay-extra-${i}`,
      seed: i,
      expected: i === 0 ? 'passed' : 'failed',
      status: i === 0 ? 'passed' : 'failed',
      error: 'E'.repeat(10_000),
      suiteError: 'S'.repeat(10_000),
      errors: ['X'.repeat(5_000), 'Y'.repeat(5_000), 'Z'.repeat(5_000)],
      reportedOrder: Array.from({ length: 100 }, (_, j) => `test-${j}-${'n'.repeat(400)}`),
    })),
  };

  const bounded = boundEvidence(oversized);
  const serialized = JSON.stringify(bounded);
  assert.ok(Buffer.byteLength(serialized, 'utf8') <= MAX_EVIDENCE_BYTES);
  assert.equal(bounded.evidenceTruncated, true);
  assert.equal(Object.hasOwn(bounded, 'fullJestOutput'), false);
  assert.equal(Object.hasOwn(bounded, 'benchmarkResults'), false);
  assert.equal(bounded.sources.length, 6);
  assert.equal(bounded.recordedFailures.length, 3);
  assert.equal(bounded.replays.length, 2);
  assert.equal(bounded.passingSeeds.length, 20);
  assert.equal(bounded.failingSeeds.length, 20);
  assert.ok(!serialized.includes('FULL_JEST_SENTINEL_'));

  // Adversarial JSON-escaping expansion (each NUL byte expands to 6 bytes in JSON).
  const escaping = boundEvidence({
    name: '\0'.repeat(1_000),
    file: '\0'.repeat(1_000),
    sources: Array.from({ length: 6 }, (_, i) => ({ id: `source-${i + 1}`, file: '\0'.repeat(500), truncated: false, lines: '\0'.repeat(6_000) })),
    replays: [{ id: 'replay-passed', expected: 'passed', status: 'passed', reportedOrder: Array.from({ length: 40 }, () => '\0'.repeat(200)) }],
  });
  assert.ok(Buffer.byteLength(JSON.stringify(escaping), 'utf8') <= MAX_EVIDENCE_BYTES);
  assert.equal(escaping.evidenceTruncated, true);

  let sentInput = '';
  const response = diagnoseWithTirion('google', 'gemini-helium', oversized, (program, args, options) => {
    assert.equal(program, 'tirion');
    assert.equal(args[args.indexOf('--build-provider-profile') + 1], 'google');
    assert.equal(args[args.indexOf('--build-base-model') + 1], 'gemini-helium');
    sentInput = options.input;
    writeFileSync(args[args.indexOf('--output-last-message') + 1], JSON.stringify(diagnosis));
    return { status: 0 };
  });
  assert.deepEqual(response, diagnosis);
  assert.ok(!sentInput.includes('FULL_JEST_SENTINEL_'));
  const sentEvidence = sentInput.slice(sentInput.indexOf('\nEvidence:\n') + '\nEvidence:\n'.length);
  assert.ok(Buffer.byteLength(sentEvidence, 'utf8') <= MAX_EVIDENCE_BYTES);
  assert.equal(JSON.parse(sentEvidence).evidenceTruncated, true);
});

test('flags human review when evidence payload truncation occurs in investigateCase', async t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'flakeops-evidence-cap-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'test.js'), 'a\n'.repeat(3000));
  const observations = Array.from({ length: 21 }, (_, i) => ({
    seed: i + 1,
    status: i === 0 ? 'failed' : 'passed',
    errors: i === 0 ? ['boom'] : [],
  }));
  const item = { id: 'cap-test', name: 'cap-test', file: 'test.js', revision: 'rev', observations };
  const fakeRun = seed => ({
    exitCode: seed === 1 ? 1 : 0,
    suites: [{
      file: 'test.js',
      tests: [{ id: 'cap-test', revision: 'rev', name: 'cap-test', status: seed === 1 ? 'failed' : 'passed', errors: seed === 1 ? ['boom'] : [] }],
    }],
  });
  const result = await investigateCase(dir, item, fakeRun, async evidence => {
    assert.equal(evidence.evidenceTruncated, true);
    assert.ok(Buffer.byteLength(JSON.stringify(evidence), 'utf8') <= MAX_EVIDENCE_BYTES);
    return diagnosis;
  });
  assert.equal(result.humanReview, true);
  assert.equal(result.confidence, 'low');
  assert.match(result.reviewReasons.join(' '), /truncated to fit the model budget/);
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

test('requires review when an exact-budget excerpt leaves an imported fixture unread', t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'flakeops-source-budget-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'fixture.js'), 'module.exports = {};');
  writeFileSync(join(dir, 'test.js'), "require('./fixture.js');\n".padEnd(6000));
  const sources = collectSources(dir, 'test.js');
  assert.equal(sources.length, 1);
  assert.equal(sources[0].truncated, false);
  const result = assessDiagnosis(diagnosis, sources, { reproduced: true, failureMatchesDetector: true,
    attempts: [{ id: 'replay-passed' }, { id: 'replay-failed' }] });
  assert.equal(result.humanReview, true);
  assert.match(result.reviewReasons.join(' '), /dependencies unread/);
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
