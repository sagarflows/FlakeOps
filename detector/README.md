# FlakeOps Detector

A deterministic, keyless Detector Agent. [Future AGI Omega](https://github.com/future-agi/omega) runs one sequential tool step per pending seed and a final report step. No repair or source edits are performed.

## Run

Use Node.js 22.18+ and a trusted project with Jest 29.7+ and the `jest-circus` runner. Jest executes the project's code with your permissions. From this directory:

```sh
npm ci
npm ci --prefix ../js-tod-sample
npm run detect -- --project ../js-tod-sample --seeds 1,2,3,4,5 --out runs/sample
```

These are also the defaults. Substitute the project path, seed list and output directory for other campaigns. `--randomize` varies test order within files; this does not promise cross-file shuffling or control arbitrary randomness in test code. The sample is from [JS-TOD](https://github.com/Negar-Hashemi/JS-TOD), distributed with its original license in the benchmark pack.

## Resume and evidence

Use a dedicated output directory per campaign, with only one detector process writing there. After an interruption, run the same command: `run.json` checks the project path, Jest version and seed list; Omega schedules only seeds without an atomically saved `seed-*.json`. A seed interrupted before saving may run again. Do not change the project between attempts; use a fresh output directory for a new revision or a fresh experiment. Runs with no usable Jest results (e.g. a timeout) stop the workflow and remain eligible for retry. Assertion failures and suite errors in usable Jest output are recorded, not treated as a detector crash.

`detection-report.json` lists test identities, observations and assertion errors by seed, plus run exit codes, stdout/stderr and suite-level errors. A test is **flaky** only when it is matched across every configured seed, runs on every seed, and both passes and fails. **Consistently failing** or **consistently passing** requires the same outcome on every configured seed. Skipped, todo, missing or unidentifiable observations are not counted as passes or failures. Results describe the observed seeds only. Logs may contain sensitive project output; keep them local unless reviewed.

Identity version 3 namespaces an ID by campaign project path, project-relative file, suite hierarchy, declared test name and supported literal parameters. FlakeOps matches Jest's registration location (captured before randomization) to declarations in the test source. Distinct declarations with otherwise identical keys use their declaration site as a fallback. Execution IDs are specific to a run and are never used to match tests. Dynamic registrations and parameter rows that Jest's result cannot distinguish—including identical parameters—are preserved individually in `ambiguities`; they are never automatic repair targets. A test-file source change between seeds invalidates matching for that file. This is not a fingerprint of imported dependencies or external state. Moving a project changes its namespace; moving a duplicate declaration can change its site-qualified ID. Old detection checkpoints and reports must be regenerated in a fresh output directory.

## Investigate detected flakes

With the existing `chatgpt` subscription profile signed in to Tirion, run:

```sh
npm run investigate -- --report runs/sample/detection-report.json --out /path/to/new-investigation-directory
```

The investigator replays the first recorded passing and failing seeds for each flaky test using the same full-suite Jest invocation as the detector. It shares replays for tests with the same seeds. Tirion headless uses the existing ChatGPT subscription sign-in without an API key or reading auth tokens into FlakeOps. It receives bounded source and replay evidence in an empty temporary Plan workspace with `fail-on-ask`. Use a trusted project and share only source and logs authorized for the configured provider. The report contains source and logs.

The output is `investigation-report.json` beside the detector report by default; pass `--out DIRECTORY` to save it elsewhere. It contains the probable cause, recommended fix, model and assessed confidence, cited evidence IDs, and a human-review flag with reasons. Review is required when outcomes do not replay, failure messages differ or are unavailable, model confidence is not high, source excerpts are truncated, citations are incomplete, or diagnosis fails. A matching replay supports the diagnosis but does not verify the proposed fix.

Run `npm test` for detector recovery, investigator replay and review, and repair policy checks. Those automated checks do not need Ollama.

## Propose repairs

Install the Tirion CLI and configure a provider. Inspect the investigation and list its per-case approval tokens:

```sh
npm run repair -- --report runs/sample/investigation-report.json --list
```

Only after a human approves a flagged case, pass its exact token. Repeat `--approve` for separately approved cases in the same report. To retry only one case, pass its token to both `--case` (selection) and `--approve` (authorization), for example with `--provider chatgpt` for a signed-in Tirion ChatGPT profile. Tokens become invalid if the report changes. With local Ollama, `--isolated-local` uses a fresh, disposable Tirion home and defaults to `qwen3:4b`. Without that flag, the CLI uses your existing Tirion settings and optionally accepts `--provider` and `--model`. Only use trusted projects and a model you are authorized to send source and logs to.

```sh
npm run repair -- --report runs/sample/investigation-report.json \
  --isolated-local --model qwen3:4b --approve APPROVED_CASE_TOKEN
```

Tirion runs headlessly, with fail-on-ask, in an empty temporary planning directory. An operator may supply an existing empty `--planner-dir` outside the project to predeclare its exact Tirion workspace metadata path. Tirion proposes only an insertion. The host checks the plan and applies it in a disposable project copy, never the original. This MVP supports simple CommonJS/Jest order dependencies with an existing literal fixture mutation. It can transplant one such statement into the flaky test or a uniquely identified existing hook in its own suite. A non-idempotent increment must be preceded by an existing verified reset to the fixture's literal initial state. It rejects unsupported source shapes and does not expose arbitrary patch application. Existing code and assertions are preserved byte-for-byte around the insertion.

Each case must replay its original passing and failing outcomes in the copy, then pass both seeds after the change. A successful case produces a portable Git diff; `repair-report.json` also records blocked and rejected cases, approval decisions, proposals, and available smoke results. Outputs go in a new `repair-*` directory beside the investigation report, or under an existing `--out` directory outside the target project. A run with any non-proposed case exits nonzero. These are targeted smoke checks, not full validation; unrelated known failures may remain and are reflected in Jest exit codes.

## Validate proposed repairs

```sh
npm run validate -- --repair path/to/repair-report.json --repair path/to/another/repair-report.json
```

The default seeds are 1–20. Repeat `--repair PATH` for the successful repair reports (a report can also contain unrelated rejected cases). Optional `--seeds` takes exactly 20 distinct comma-separated signed 32-bit integers. `--out` selects an existing directory outside the target project. The validator checks report lineage and re-derives the allowed setup-only edits from the source and investigation evidence. It rejects extra files, deletions, and differences from the verified insertion before running any patched tests.

The entire Jest suite runs in a baseline copy and in a second copy with both patches applied. Each target must reproduce both outcomes in the baseline and pass all 20 repaired runs. The report compares every test at each seed, rejects unresolved identities, unexpected test-file source changes, new failures, skips, missing tests or suite execution errors, and lists pre-existing consistently failing tests separately. It writes `validation-report.json` under a new `validation-*` directory. The original project is untouched. Run only trusted projects: Jest executes their code.

### SonarQube Cloud in CI

The local Validator leaves merge eligibility pending. An optional `--sonar-analysis` lookup is informational (`unboundSonarResult`) and cannot confer eligibility. GitHub Actions checks out and tests the exact PR head, scans that revision, and the CI Validator polls that scan's compute task and checks its analysis ID. The `flakeops-validation-<sha>` artifact records the tested SHA, test result and quality gate. Only `OK` with passing tests qualifies; incomplete analysis fails the required check.

Repository administrators must add `SONAR_TOKEN` as an Actions secret (grant Execute Analysis and project access), verify the GitHub binding for `sagarflows_FlakeOps`, and disable Automatic Analysis if enabled before using CI-based analysis. Keep the existing Sonar way gate. Require **Exact revision tests and SonarQube** from GitHub Actions in the `main` ruleset, require branches to be up to date, and prevent bypasses. Only allow trusted maintainers to push same-repository branches; fork PRs deliberately fail verification without starting the secret job. Never approve untrusted changes to workflow or scanner configuration. See [Sonar's GitHub Actions guide](https://docs.sonarsource.com/sonarqube-cloud/analyzing-source-code/ci-based-analysis/github-actions-for-sonarcloud).

From the repository root, fetch `origin/main` and run `npm run propose-repair -- --repair REPORT --repair REPORT --artifact-root DIR` to preview a proposal. Add `--publish` to create a unique branch and draft PR targeting `main`. This command accepts only approved sample-fixture repair reports, rechecks source and patch policy, and does not merge. Use authenticated Git HTTPS and GitHub CLI credentials. Read the CI report for the PR's current head before marking it ready; a new commit needs a fresh result.

For standalone Investigator, Repair or Validator runs against a non-sample checkout, pass `--project DIR`. Linked reports must stay within the artifact directory; pass `--artifact-root DIR` to Repair or Validator when their reports are in sibling directories. The full workflow supplies these boundaries automatically. Repair resolves Tirion from fixed installation locations; set `FLAKEOPS_TIRION_BIN` to an absolute path for another trusted installation.

CLI project and artifact paths are scoped to the FlakeOps checkout and system temporary directory by default. To use an external project or artifact directory, explicitly authorize its existing absolute path through `FLAKEOPS_TRUSTED_ROOTS` (colon-separated on macOS and Linux). Do not set that variable from untrusted report or model output. Symlink components underneath trusted roots are rejected.

Run `npm run test:coverage` from the repository root to generate `coverage/lcov.info` from actual test execution, including child processes. CI uploads the report from the tests job and downloads the same revision's artifact before Sonar analysis. A missing report fails verification.

## Isolated Docker execution and TypeScript repairs

Only use the default local Jest executor for trusted source. For third-party cases, set `FLAKEOPS_DOCKER_SPEC` to an absolute path to a **controller-owned** JSON file outside the project before starting any stage. Supply:

- `docker`: absolute path to a trusted Docker CLI; `socket`: local Unix socket of the dedicated Linux Docker engine.
- `image`: a locally prepared immutable image ID (`sha256:…`, all 64 hex digits), with the Debian-style `sh`, `tar`, `sha256sum`, `cp`, `timeout`, and Node on `PATH`. The image must contain no secrets or image-declared volumes. Prepare `/opt/flakeops/node_modules` from the original lockfile in a separate registry-only environment with lifecycle scripts disabled; put the original lockfile's lowercase SHA-256 alone in `/opt/flakeops/lock.sha256`. Do not bake the candidate source or evaluator results into this image.
- `lock`: the same original SHA-256; `jestVersion`: the version in `package-lock.json`; `files`: explicit project-relative allowlist of reviewed regular source files, including both npm manifests, Jest configuration and required fixtures. Do not include secrets, evaluator data, Git metadata or dependencies. The list is the exact input boundary, not an automatic secret scanner.

The adapter transfers only these files as an archive and never mounts the host checkout or Docker socket. Each Jest invocation uses a fresh non-root, offline container with fixed CPU, memory, PID, scratch and time budgets; host, model and Sonar credentials are not passed through. An error does not fall back to local execution. Keep the specification unchanged across stages and on resume. For a full Docker campaign, pass exactly 20 seeds; Validator uses the same seeds for the full-suite before/after comparisons. Existing trusted local workflows can continue without this setting.

Repair and Validator share a conservative `.ts` setup-only policy. It supports typed test bodies and direct calls to reviewed local fixtures (including TypeScript namespace imports of exported fixture mutators). Test declarations must still be literal, uniquely identified, ordinary block callbacks. Unsupported import indirections, shadowed fixture namespaces, and edits other than the single independently derived insertion are rejected. This is not general TypeScript refactoring or a guarantee every TypeScript flake is repairable.

## Run the full Omega workflow

Run from the detector directory. Explicitly choose the Investigator route and model and the configured Tirion profile and model for Repair:

```sh
npm run flakeops -- --project ../js-tod-sample \
  --investigator-provider chatgpt --investigator-model gpt-6.2-sol \
  --repair-provider chatgpt --repair-model MODEL
```

The Investigator defaults to Tirion’s signed-in `chatgpt` profile with `gpt-6.2-sol`. It also accepts `openai-compatible` (set `FLAKEOPS_MODEL_API_KEY` or `OPENAI_API_KEY`; optionally pass `--investigator-base-url`) or an explicitly selected `ollama` endpoint. The workflow never starts a model service. Configure and sign in to the Tirion repair profile separately. The live workflow passes no approval tokens to Repair: flagged cases go into `humanReview` without prompting. The Validator runs on available safe candidates, or records a skipped stage if none exist. A partial validation or pending Sonar gate cannot confer merge eligibility. Use the revision-bound GitHub check described above for a published repair candidate. The workflow never performs a merge.

After generating a matching sample detection and investigation in `runs/sample` and saving approved repair reports locally, rerun validation without any model requests:

```sh
npm run flakeops -- --cached-sample --cached-repair path/to/first-report.json --cached-repair path/to/second-report.json
npm run flakeops -- --resume runs/flakeops-RUN_ID
```

`--cached-sample` reads the existing Detector and Investigator reports and the two historically approved Repair reports, and runs full Jest validation fresh. It does not grant a new approval or mark its historical model output as live. Resume uses the saved configuration; provide secret environment variables again if needed. Use only one process per run directory.

The command prints its new `runs/flakeops-*` directory (or creates it under an existing `--out` directory). It maintains synchronous Omega checkpoints and a file-backed Omega tool journal there. Per-operation receipts preserve the two-total-attempt limit across restart; successful stage outputs are reused. A process killed before an in-flight operation can save a result may consume one attempt. `execution.jsonl` records timestamped workflow and operation events; child stdout and stderr are local per-attempt logs. `morning-report.json` consolidates agent outputs, execution versus cache provenance, pending review, validation, quality gate and merge eligibility. None of these commands starts a scheduled or six-hour run.
