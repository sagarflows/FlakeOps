# FlakeOps

FlakeOps is an autonomous 4-agent flaky test detection, investigation, repair, and validation system for Jest (JavaScript and TypeScript). [Omega](https://github.com/future-agi/omega) orchestrates the workflow with durable checkpoints, delegates code investigation and setup-only repair to Tirion, and blocks merge eligibility until SonarQube Cloud (`sagarflows_FlakeOps`) passes its Quality Gate. No patch is ever auto-merged.

## How Omega, Tirion, and SonarQube Work Together

1. **Detector (`detector/detect.mjs`)** — Deterministic (no AI). Runs Jest across randomized seeds, tracks stable hybrid test identities (`detector/test-identity.mjs`), separates flaky tests from consistently failing controls, and writes per-seed checkpoints.
2. **Investigator (`detector/investigate.mjs`)** — Replays passing and failing seeds, sends bounded evidence (`<= 24 KB`) to Tirion/Omega to diagnose root cause, and flags uncertain or provider-errored cases with `humanReview: true`.
3. **Repair (`detector/repair.mjs`)** — Delegates targeted setup-only fixes to Tirion in isolated disposable copies. Rejects test deletion, skips, order-forcing, and assertion weakening.
4. **Validator (`detector/validate.mjs`, `detector/sonar-gate.mjs`)** — Re-runs 20 seeds before/after, checks assertion integrity, and verifies the exact revision's **SonarQube Cloud Quality Gate** before allowing a draft PR (`detector/propose-pr.mjs`).

## 6-Hour Unattended Night Shift Evidence

FlakeOps completed a **6h 17m** unattended Omega-checkpointed campaign (`2026-12-22T17:13:17Z` -> `2026-12-22T23:30:38Z`, 26/26 cycles, 130 distinct randomized Jest seeds) on `js-tod-sample`:

- **Timestamped Run Log:** [`runs/night-shift-9KH8BB/night-shift.log`](runs/night-shift-9KH8BB/night-shift.log)
- **Generated Morning Report:** [`runs/night-shift-9KH8BB/morning-report.md`](runs/night-shift-9KH8BB/morning-report.md)
- **Omega Durable Checkpoints:** [`runs/night-shift-9KH8BB/omega-checkpoint.json`](runs/night-shift-9KH8BB/omega-checkpoint.json) and [`runs/night-shift-9KH8BB/omega-tool-journal.json`](runs/night-shift-9KH8BB/omega-tool-journal.json)

### Morning Shift Handover (What Worked & What Went Wrong)

- **What worked:** All **26/26 cycles** ran unattended for **6h 17m** with zero crashes, testing **130 distinct seeds** (`1..130`). Every cycle consistently isolated the **2 order-dependent flaky tests** (`tests/03-describe-order.test.js`, `tests/04-test-order.test.js`), reproduced both passing and failing seed orders, and kept the **1 consistently failing control** untouched.
- **What went wrong (and why fail-closed mattered):** On the 5 scheduled AI investigation cycles (Cycles 1, 7, 13, 19, 25), Omega's OpenAI-compatible client sent `prompt_cache_key` to Groq (`openai/gpt-oss-120b`), which Groq rejected with `HTTP 400 (property 'prompt_cache_key' is unsupported)`. Instead of crashing the shift, hallucinating a root cause, or applying an unverified patch, FlakeOps **failed closed**: it preserved the full deterministic reproduction evidence, marked both flakes `humanReview: true` with the exact provider error, skipped Repair, and completed all 26 cycles cleanly.
- **Quality & Safety:** Zero patches were auto-merged. SonarQube Cloud Quality Gate (`sagarflows_FlakeOps`) is **PASSED** on `main` (0 new issues, 0 security hotspots, 0.0% duplication on new code).

## Pull-the-Plug Crash Recovery (Judge Verification)

FlakeOps persists an Omega checkpoint and tool journal after every cycle. To verify crash recovery without repeating completed work:

```sh
# 1. Start a 3-cycle run with a 15-second interval (note the printed run directory)
npm run night-shift -- --max-cycles 3 --interval-minutes 0.25 --seeds-per-cycle 2 --deterministic-only

# 2. Wait for Cycle 1/3 to finish, then kill the process hard (Ctrl+C or kill -9 <PID>)

# 3. Resume from the same run directory — Cycle 1 is skipped and execution resumes at Cycle 2/3
npm run night-shift -- --resume runs/<your-night-shift-dir>
```

Automated `SIGKILL` crash-recovery tests are also included in `npm test` (`detector/night-shift.test.mjs` and `detector/pipeline-engine.test.mjs`).

## Quick Start (macOS and Linux)

Use Node.js 22.18 or later, npm, and Git. Run from the repository root:

```sh
npm ci --prefix detector
npm ci --prefix js-tod-sample
npm test
npm run flakeops -- --help
```

For a live JS-TOD 4-agent run using Tirion's `chatgpt` subscription profile:

```sh
npm run flakeops -- --repair-provider chatgpt --repair-model gpt-6.2-sol
```

For an offline detector-only run:

```sh
npm --prefix detector run detect
```

See [the agent guide](detector/README.md) for stand-alone commands, approval, resume, alternate providers, and SonarQube Cloud setup. Run only trusted Jest projects, since Jest executes their code.

The sample intentionally contains flaky tests and a consistently failing control. It comes from [JS-TOD](https://github.com/Negar-Hashemi/JS-TOD) and is included with its [original license](js-tod-sample/LICENSE).
