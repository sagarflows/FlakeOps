# FlakeOps

FlakeOps detects Jest flakes, investigates their cause, proposes setup-only repairs in disposable copies, and validates candidate patches. [Omega](https://github.com/future-agi/omega) orchestrates the four agents and persists workflow checkpoints. No merge runs automatically.

## Quick start (macOS and Linux)

Use Node.js 22.18 or later, npm, and Git. Run from the repository root:

```sh
npm ci --prefix detector
npm ci --prefix js-tod-sample
npm test
npm run flakeops -- --help
```

For a live JS-TOD run, install Tirion and sign in to its `chatgpt` subscription profile first. The default Investigator route uses that sign-in; no OpenAI API key is needed for that route.

```sh
npm run flakeops -- --repair-provider chatgpt --repair-model gpt-6.2-sol
```

For an offline detector-only run:

```sh
npm --prefix detector run detect
```

See [the agent guide](detector/README.md) for stand-alone commands, approval, resume, alternate providers, and SonarQube Cloud. Historical execution artifacts are not included. New reports and logs live under ignored `detector/runs/`; keep them local unless reviewed. Run only trusted Jest projects, since Jest executes their code.

The sample intentionally contains flaky tests and a consistently failing control. It comes from [JS-TOD](https://github.com/Negar-Hashemi/JS-TOD) and is included with its [original license](js-tod-sample/LICENSE).
