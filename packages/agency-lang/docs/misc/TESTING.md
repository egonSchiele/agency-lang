# Testing Guide

This document covers all the ways to write and run tests in the Agency language repo.
Note: All `agency` commands in this file should be run using `pnpm run agency`.

## Quick Reference

| Test Type | Location | Run Command |
|-----------|----------|-------------|
| Unit tests | `lib/**/*.test.ts` | `pnpm test` or `pnpm test:run` |
| Generator fixtures | `tests/typescriptGenerator/` | `pnpm test:run` |
| Preprocessor fixtures | `tests/typescriptPreprocessor/` | `pnpm test:run` |
| Agency execution tests | `tests/agency/` | `agency test tests/agency` |
| Multi-step JS tests | `tests/agency-js/` | `agency test js tests/agency-js` |

> The agency and agency-js suites can be run without an `OPENAI_API_KEY` by setting `AGENCY_USE_TEST_LLM_PROVIDER=1` — see [Deterministic LLM mode](#deterministic-llm-mode-no-api-key). This is what CI uses on every PR.

---

## 1. Unit Tests (Vitest)

Parser and generator unit tests live alongside their source files as `.test.ts` files.

**Examples:**
- `lib/parsers/literals.test.ts`
- `lib/parsers/assignment.test.ts`
- `lib/backends/agencyGenerator.test.ts`

**Writing a unit test:**

```typescript
import { describe, it, expect } from "vitest";
import { myParser } from "./myParser.js";

describe("myParser", () => {
  it("should parse a simple input", () => {
    const result = myParser("hello world");
    expect(result.success).toBe(true);
    expect(result.result).toEqual({ type: "text", value: "hello world" });
  });
});
```

Vitest globals (`describe`, `it`, `expect`) are available without imports since `globals: true` is set in `vitest.config.ts`.

**Run:**

```bash
pnpm test          # Watch mode
pnpm test:run      # Run once
```

---

## 2. TypeScript Generator Fixtures

Integration tests that verify the TypeScript code generator produces the expected output from Agency source code.

**Location:** `tests/typescriptGenerator/`

Each test is a pair of files:
- `example.agency` — Agency source code
- `example.mjs` — expected generated TypeScript output

**Test runner:** `lib/backends/typescriptGenerator.integration.test.ts`

The runner automatically discovers all `.agency` files that have a matching `.mjs` file, parses the Agency source, generates TypeScript, and compares against the `.mjs` fixture. Whitespace is normalized for comparison.

**Adding a new fixture:**

1. Create `tests/typescriptGenerator/mytest.agency` with the Agency code you want to test.
2. Run `make fixtures` to auto-generate the expected `.mjs` output.
3. Inspect the generated `.mjs` file to make sure it's correct.
4. Run `pnpm test:run` to verify the test passes.

**Regenerating all fixtures:**

```bash
make fixtures
```

This runs `pnpm run templates && pnpm run build` and then `node dist/scripts/regenerate-fixtures.js`, which re-generates all `.mjs` and preprocessor `.json` fixtures from their `.agency` sources.

---

## 3. Preprocessor Fixtures

Integration tests that verify the TypeScript preprocessor produces the expected AST from Agency source code.

**Location:** `tests/typescriptPreprocessor/`

Each test is a pair of files:
- `example.agency` — Agency source code
- `example.json` — expected preprocessed AST as JSON

**Test runner:** `lib/preprocessors/typescriptPreprocessor.integration.test.ts`

Works the same way as generator fixtures. Add an `.agency` file and run `make fixtures` to generate the `.json` fixture.

---

## 4. Agency Execution Tests (.test.json)

These tests compile and execute Agency code against an LLM, then compare the output to expected values. They use a declarative `.test.json` format where each test case makes a single call to a node.

**Location:** `tests/agency/`

**Testing non-exported helpers:** to unit-test an internal helper from an
agency or agency-js test, import it with `import test { … }` instead of
exporting it solely for the test. `import test` may name non-exported symbols
from first-party (`std::` and local) modules and is honored only under the
test harness — normal programs and the `run()` sandbox reject it. See the
"Test-only imports" section of `docs/site/guide/imports-and-packages.md`.

Each test is a pair:
- `example.agency` — Agency source code
- `example.test.json` — test cases with inputs and expected outputs

### Test file format

```json
{
  "sourceFile": "example.agency",
  "tests": [
    {
      "nodeName": "categorize",
      "args": { "message": "Remind me to buy milk" },
      "expectedOutput": "\"reminder\"",
      "evaluationCriteria": [{ "type": "exact" }],
      "description": "Should categorize reminder messages"
    }
  ]
}
```

**Fields:**

Per test case (entries inside `tests`):

- `nodeName` — the node to call
- `args` (optional) — the node's arguments by parameter name, such as `{ "message": "hello" }`. A parameter you leave out keeps its default. If it has no default, the node gets `null` for it, and a parameter marked `!` fails the run with `Argument "n" of main must be number, but received null.` A name the node does not have fails the case, and so does the name `__proto__`.
- `input` (optional) — the older form of `args`: JSON values in parameter order, separated by commas, such as `"10, \"alice\""`. Leave it out, or use `""`, for no arguments. Anything other than JSON values is refused, and so is a case with both `args` and `input`.
- `expectedOutput` — expected result as a JSON string
- `evaluationCriteria` — how to compare results (see below)
- `expectedError` — text in the error of a run that should fail. It takes the place of the two fields above. See [Expected errors](#expected-errors).
- `description` (optional) — displayed when the test runs
- `interruptHandlers` (optional) — see [Interrupt Testing](./INTERRUPT_TESTING.md)
- `retry` (optional) — how many times to retry a failing test before declaring failure
- `timeoutMs` (optional) — per-test timeout in milliseconds; clamped to a hard ceiling
- `skip` (optional) — `true` to unconditionally skip this test
- `skipOnCI` (optional) — `true` to skip when running in CI (`process.env.CI` is set)
- `skipUnlessPlatform` (optional) — `"darwin"`, `"linux"`, or `"win32"`. Skip unless `process.platform` matches. Use it for a test that needs an OS feature, such as macOS Vision.
- `llmMocks` (optional) — see [Deterministic LLM mode](#deterministic-llm-mode-no-api-key) below

File-level fields (siblings of `tests`):

- `sourceFile` (optional) — the `.agency` file (relative to the `.test.json` file)
- `skip` (optional) — `true` to skip every test in the file
- `skipOnCI` (optional) — `true` to skip every test in the file when running in CI
- `skipUnlessPlatform` (optional) — `"darwin"`, `"linux"`, or `"win32"`. Skip every test in the file unless `process.platform` matches.
- `skipReason` (optional) — human-readable reason printed when a file is skipped
- `defaultTimeoutMs` (optional) — file-level default timeout, overridden by per-test `timeoutMs`
- `expectedCompileError` (optional) — assert that the sibling `.agency` file **fails to compile**, and that the failure text contains this substring. A file that sets it has no `tests` array: the compile is the test. See below.

### Expected errors

`expectedError` says that a run should fail, and with what error:

```json
{
  "nodeName": "greet",
  "args": { "name": "Ada", "times": -1 },
  "expectedError": "times must be positive"
}
```

The case passes when the run fails and the error contains the text. It fails
when the run succeeds, even if the value it returns contains the text.

`expectedError` is about a program that compiles and then fails. For a file
that should not compile, use `expectedCompileError`, below. If the file of a
case with `expectedError` does not compile, nothing runs and the case fails,
whatever the compile error says.

| What happened | Text that is matched |
|---|---|
| The node threw, or returned a `failure` | the error message |
| A `guard()` in the program tripped | the guard's message |
| An interrupt was rejected | `interrupt rejected`, or `interrupt rejected: <reason>` |
| Top-level Agency code threw | the error message |
| Imported JavaScript threw while loading, or something called `process.exit` | everything the process wrote to stderr |

**Rejected interrupts.** A rejection counts only when `expectedError` contains
the words `interrupt rejected`. Without that rule, a case that expects
`not allowed` from the program's own check would also pass when a handler or a
policy said no with the reason `not allowed`. The same holds when the program
puts the rejection in an error of its own, such as
`could not save: interrupt rejected`. There is one gap: if the program drops
those words, the runner sees an ordinary error and cannot tell.

These never count as the expected error, whatever their text:

- a timeout
- the run's own `--max-cost` or `--max-time` running out
- an interrupt nobody answered
- a check of the test runner, such as an `expectedMessage` that differs, a
  scripted answer left over, or an argument the node does not take
- a complaint from a mock in the test file, such as `No fetchMock matched GET
  …` or `no mock provided for llm() call #1`

A mock runs inside the program, so its complaint comes back as the program's
error. The runner knows one by the words `fetchMock` or `DeterministicClient:`
in the error. An error of the program's own that holds either of them is
taken for a mock's complaint too.

Mocks, `interruptHandlers`, `retry` and `--check-capabilities` work as in any
other case. `testFile()` in `std::agency` and eval harnesses refuse the field.

When the error is another one, the case fails and shows both:

```
✗ The run failed, but not with the expected error.
Expected the error to contain: times must be positive
The error was: disk full
```

When a case passes, the runner does not print what the program wrote to
stderr, because that is the error the case expected.

The rules are in `lib/cli/expectedError.ts`. How a run ended comes from the
file that `recordNodeCall` in `lib/cli/nodeCall.ts` writes. A case that
expects an output reads that file too, so a check of the test runner fails
either kind of case with the same line:

```
✗ The test runner stopped the case: Node "main" has no parameter "typo". Its parameters are: n.
```

### Files that do not compile

A test file whose source does not compile is reported as failed, and the
other files still run:

```
  ✗ tests/broken.test.json: did not compile
    Failed to parse tests/broken.agency: Line 1, col 11: ...
```

Every case in the file counts as failed, and the command exits 1. The same
happens when the `agency.json` beside a test cannot be read.

### Expected compile errors

Some things are supposed to be rejected at compile time — a program with an
unfilled template hole, a type error you want pinned by its diagnostic code.
A `.test.json` can assert that:

```json
{
  "expectedCompileError": "AG2001",
  "description": "A string cannot be assigned to a number"
}
```

The test passes when compiling the sibling `.agency` file fails **and** the
failure text contains the substring, which cannot be empty. Substring rather than exact match,
because compiler output carries absolute paths and line numbers that differ
by machine; the diagnostic code is the stable part. Parse errors carry no
code, so those tests pin a phrase from the message instead
(`"Failed to parse"`).

Two things to know:

- The compile runs in a child `agency compile` process whose working
  directory is the fixture's own directory, and the CLI reads its config
  from exactly there: `<fixture dir>/agency.json`, used as-is — not merged
  over the project config the way the rest of the runner does it, and not
  inherited from the repo root. A fixture directory without its own
  `agency.json` compiles with an **empty** config (typechecker off), so
  every fixture directory in this mode ships a complete `agency.json`.
  Type-error fixtures need `typechecker.strict`, and the diagnostic must
  be error severity — strict mode only refuses to compile on errors, not
  warnings.
- These files are skipped by the up-front precompile pass, which would
  otherwise report the deliberately-broken source as a failure.
  Keep them in a directory of their own, and add that directory to
  `coverage.exclude` in `agency.json` so `--coverage` does not try to
  compile them for a source map.

`llmMocks`, `fetchMocks`, and a non-empty `tests` array are rejected rather
than ignored — nothing runs in this mode, so their presence means the test
was expected to do something it does not do. File-level `skip` keeps its
meaning and wins: a skipped file is skipped, compile expectation and all.

### Evaluation criteria

**Exact match** — output must match `expectedOutput` exactly:

```json
{ "type": "exact" }
```

**LLM Judge** — an LLM evaluates whether the output is acceptable:

```json
{
  "type": "llmJudge",
  "judgePrompt": "Does the output correctly categorize the message?",
  "desiredAccuracy": 80
}
```

The judge returns a score from 0-100. The test passes if the score meets or exceeds `desiredAccuracy`.

### Running tests

```bash
# Run all tests in a directory (uses real OpenAI client by default)
agency test tests/agency

# Run a single test file
agency test tests/agency/categorize.test.json
```

### Deterministic LLM mode (no API key)

Set `AGENCY_USE_TEST_LLM_PROVIDER=1` to swap the real OpenAI client for a `DeterministicClient` that returns canned responses from each test case's `llmMocks` array. This is what CI uses on every PR — no `OPENAI_API_KEY` required.

```bash
AGENCY_USE_TEST_LLM_PROVIDER=1 pnpm run test:agency
```

Each `llm()` call in the agency code consumes one entry from `llmMocks`, in order:

```json
{
  "nodeName": "categorize",
  "args": { "message": "Remind me to buy milk" },
  "expectedOutput": "\"reminder\"",
  "evaluationCriteria": [{ "type": "exact" }],
  "llmMocks": [
    { "return": "reminder" }
  ]
}
```

**Mock entry types:**

- `{ "return": <value> }` — the LLM returns `<value>`. Strings are returned as-is; non-strings are JSON-stringified (the agency runtime parses them back per the response type annotation).
- `{ "toolCall": { "name": "...", "args": { ... } } }` — the LLM emits a tool call. Use this when an `llm(..., { tools: [...] })` call should invoke a function. Tool-using flows usually need a sequence like `[toolCall, toolCall, ..., return]` — one mock per LLM round-trip.

**Per-agent scoped mocks:**

When a test spans several agents (e.g. a main agent that invokes the bundled mutator or judge), a single ordered list forces you to predict the exact global interleaving of `llm()` calls across all of them. Instead, pass `llmMocks` as an object of independent queues keyed by agent:

```json
"llmMocks": {
  "mutatePrompt": [{ "return": { "operations": [], "rationale": "..." } }],
  "judgePairwise": [{ "return": { "winner": "B", "confidence": 90, "reasoning": "..." } }],
  "*": [{ "return": "task agent response" }]
}
```

Keys are matched against the module making the `llm()` call: the exact module id (`lib/agents/mutatePrompt.agency`), then its basename without the extension (`mutatePrompt`), then the `"*"` fallback queue. Each queue is consumed in order independently of the others. The env var inherits into eval/agent subprocesses, so scoping works across process boundaries too. See `tests/agency/llm-mock-scoping.test.json` for a working example.

**Behavior under deterministic mode:**

- Tests with `evaluationCriteria.type === "llmJudge"` are auto-skipped (the judge itself is an LLM call without a mock).
- A test that calls `llm()` more times than there are mocks fails with `DeterministicClient: no mock provided for llm() call #N`.
- The deterministic client returns synthetic non-zero `usage` and `cost` so tests that only assert "value is non-zero" pass.
- `textStream` collapses to a single `done` chunk; tests that assert on intermediate streaming events won't see them.

The post-merge workflow ([`.github/workflows/test-with-llm.yml`](../../.github/workflows/test-with-llm.yml)) re-runs the same suites against the real OpenAI provider after a PR lands on `main`.

### Deterministic fetch mode

Independently of the LLM deterministic mode, you can mock HTTP responses. A `fetchMocks` array in a `.test.json` (file-level and/or per test case), or a `fetchMocks.json` file in an agency-js test directory, replaces the run's network — agency `fetch()`/`fetchJSON()`/`fetchMarkdown()` and every stdlib request, which go through `host.network.fetch` — with canned responses. Interop TypeScript that calls the global `fetch` itself is not mocked. Any fetch that matches no entry throws and fails the test, so tests never hit the real network.

```json
{
  "sourceFile": "weather.agency",
  "fetchMocks": [
    { "url": "https://api.weather.com/v1/*", "return": { "tempF": 72 } },
    { "urlPattern": "wikipedia\\.org", "returnFile": "responses/dog.html", "status": 200 }
  ],
  "tests": [ { "nodeName": "getForecast", "args": { "city": "NYC" }, "expectedOutput": "72", "evaluationCriteria": [{ "type": "exact" }] } ]
}
```

**Entry fields:**
- Match: exactly one of `url` (exact, or `*` glob) or `urlPattern` (regex); optional `method`; optional request-body match via `body` (exact string, or JSON object = subset match) or `bodyPattern` (regex). All specified conditions are ANDed; the **first** matching entry wins and serves unlimited calls. Order same-URL entries most-specific-first (e.g. POSTs narrowed by `body`), with a body-less catch-all last.
- Response: exactly one of `return` (string sent as-is; non-string JSON-stringified) or `returnFile` (path relative to the test file; contents read as UTF-8 text — ideal for large HTML/JSON); optional `status` (default 200) and `headers`.

**Gotcha — `content-type` for `fetchMarkdown`:** a mock sets **no** `content-type` unless you supply one, and `fetchMarkdown` only converts HTML→markdown when the response's `content-type` includes `text/html`. So a `returnFile` HTML mock *without* `"headers": { "content-type": "text/html" }` silently returns the raw HTML instead of markdown. Set the header whenever a consumer branches on content-type:

```json
{ "url": "https://en.wikipedia.org/wiki/Dog", "returnFile": "responses/dog.html",
  "headers": { "content-type": "text/html" } }
```

`fetchMocks` activate whenever present — you can mock the network with a real LLM, or mock the LLM with real network, in any combination. There is no on/off flag: to hit the real API instead, simply don't declare mocks for that test.

**Relationship to interrupts/handlers:** fetch mocking substitutes only the network I/O primitive; it sits beneath Agency's interrupt/handler system and does not interact with it. If a function raises an interrupt before fetching and it is rejected, the fetch never runs — so the mock never runs either, identical to unmocked behavior. It is a test-only network switch, not a capability guard. (Note: the stdlib `fetch`/`fetchJSON`/`fetchMarkdown` raise an approval interrupt before fetching, so a test node must approve it — e.g. `fetch(url, path) with approve` — for the mock to be reached.)

### Creating test cases interactively

The `fixtures` command walks you through creating test cases:

```bash
# Interactive — prompts for file and node
agency test fixtures

# Specify file
agency test fixtures tests/agency/example.agency

# Specify file and node
agency test fixtures tests/agency/example.agency:categorize
```

The command will:

1. Prompt you to select a node and provide arguments
2. Execute the node and show the output
3. Ask if the output is correct (or let you type the expected output)
4. Ask for evaluation criteria (exact match or LLM judge)
5. Append the test case to the corresponding `.test.json` file

If the node triggers interrupts, you'll be prompted to approve, reject, or modify each one. See [Interrupt Testing](./INTERRUPT_TESTING.md) for details.

---

## 5. Multi-Step JavaScript Tests (agency-js)

For tests that need to call a compiled Agency agent multiple times, pass results between calls, or run arbitrary imperative logic, use JavaScript integration tests.

**Location:** `tests/agency-js/`

Each test is a directory containing:

```
tests/agency-js/my-test/
├── agent.agency       # Agency source code
├── test.js            # Test script that imports the compiled agent
├── fixture.json       # Expected result
└── llmMocks.json      # (optional) Deterministic LLM mocks (see below)
```

### Writing a test script

The `test.js` file imports the compiled `.js` file (which is generated from the `.agency` file), calls it however you want, and writes the final result to `__result.json`:

```javascript
import { categorize } from "./agent.js";
import { writeFileSync } from "fs";

const result1 = await categorize("Remind me to buy milk");
const result2 = await categorize("Add eggs to my shopping list");

writeFileSync(
  "__result.json",
  JSON.stringify({ first: result1.data, second: result2.data }, null, 2),
);
```

You control everything: what arguments to pass, whether to pass `messages` between calls, how many calls to make, and what shape the final result takes.

### Running tests

```bash
# Run all tests in the directory
agency test js tests/agency-js

# Run a specific test directory
agency test js tests/agency-js/my-test
```

The runner will:

1. Find all subdirectories containing a `test.js` file
2. Compile the `.agency` file in each directory to `.js`
3. Run `test.js` with Node
4. Compare `__result.json` against `fixture.json`
5. Clean up generated files (`__result.json`, compiled `.js`)

If `fixture.json` doesn't exist yet, you'll be prompted to save the result as the new fixture.

### Deterministic LLM mode (no API key)

Agency-js tests pick up the same `AGENCY_USE_TEST_LLM_PROVIDER=1` flag as agency tests. Mocks live in a separate `llmMocks.json` file in the test directory (because `fixture.json` is the diff target). The file is a JSON array of mock entries — same format as `llmMocks` in agency `.test.json`:

```json
[
  { "return": "reminder" },
  { "return": "todo" }
]
```

```bash
AGENCY_USE_TEST_LLM_PROVIDER=1 pnpm run test:agency-js
```

When `llmMocks.json` is missing under deterministic mode, an empty mock list is used and any `llm()` call throws `no mock provided` rather than falling through to the real OpenAI client.

### Generating fixtures

To auto-generate fixtures, use the `fixtures` subcommand:

```bash
agency test fixtures tests/agency-js
```

---

## Summary of Commands

```bash
# Unit tests
pnpm test                    # Vitest watch mode
pnpm test:run                # Vitest run once

# Regenerate generator/preprocessor fixtures
make fixtures

# Agency execution tests (real OpenAI client)
agency test tests/agency
agency test tests/agency/example.test.json

# Agency execution tests (deterministic — no API key required)
AGENCY_USE_TEST_LLM_PROVIDER=1 pnpm run test:agency

# Create test cases interactively
agency test fixtures tests/agency/example.agency
agency test fixtures tests/agency/example.agency:nodeName

# Multi-step JavaScript tests
agency test js tests/agency-js
agency test js tests/agency-js/my-test

# Multi-step JS tests (deterministic — reads tests/agency-js/<dir>/llmMocks.json)
AGENCY_USE_TEST_LLM_PROVIDER=1 pnpm run test:agency-js
```

---

## What Runs Where

### On every push and PR

**Unit tests** (`pnpm test:run`) — vitest tests for parsers, generators, runtime, typechecker, and other TypeScript internals. Run on both Node 22 and Node 23.

**Structural lint** (`pnpm run lint:structure`) — eslint with Agency-specific rules (max function length, no dynamic imports, no Map/Set, etc.). Run on PRs only.

**Docs build** (`pnpm run docs`) — builds the vitepress documentation site to catch broken links or markup. Node 22 only.

**Integration tests** — run in a fresh temp directory outside the monorepo, installed from an `npm pack` tarball. Node 22 only.

- **Smoke test** (`tests/integration/smoke/test.mjs`) — installs Agency from tarball, compiles an `.agency` file, imports and runs it from TypeScript.
- **esbuild test** (`tests/integration/bundlers/test-esbuild.mjs`) — bundles a compiled Agency project with esbuild.
- **Vite test** (`tests/integration/bundlers/test-vite.mjs`) — builds a compiled Agency project with Vite (SSR mode).
- **CLI tests** (`tests/integration/cli/test.mjs`) — tests `agency run`, stdlib imports, interrupts/handlers, and the `agency test` runner.

**Eval tests** — run in-tree against the built `dist/` (no tarball), because the eval harness resolves `agency-lang` from this package's `node_modules`.

- **Eval-run test** (`tests/integration/eval-run/test.mjs`, every PR, no LLM) — `eval run` over an interrupting agent, a command target, `run --capture-workdir`, and a suite written as test directories (`tests/integration/eval-suite/capitals`: `test.json` + `graders.ts` per test). The suite is run and then graded with `eval grade` against a reference solution (mean 1) and an always-wrong agent (mean 0), so a grader that cannot fail is caught. The same run is re-graded with `eval grade --suite` pointing at a copy of the suite with half-credit graders (mean 0.5). A second suite, `tests/integration/eval-suite/capital-function`, grades through a `holdout/` harness pair and opts into the gate with `"harnessMustPass": true` (a holdout pair is an ordinary scored grader by default): the reference solution passes the gate, and an agent that writes nothing fails it with exit 2 and no advisory grades.
- **Optimizer efficacy test** (`tests/integration/optimize-efficacy/test.mjs`, post-merge only, real LLM) — one `agency optimize` run per way the optimizer takes inputs and grades: `--goal` alone, a suite directory with per-test graders, `--graders` overriding them, `--validation-split`, GEPA, a custom optimizer module, a single test directory with the grader coming from `agency.json`, and writeback on a copy of the fixture. Each run must beat its baseline and answer with the bare city name. `OPTIMIZE_EFFICACY_ONLY=suite-gepa` runs one row; `OPTIMIZE_EFFICACY_KEEP_RUNS=1` keeps the run directories.

**Stdlib sandbox tests** (`tests/integration/stdlib-sandbox/run.mjs`) — exercise real side effects (filesystem, shell, network) in controlled environments. Guarded by `CI=true` so they don't run locally. Node 22 only. Includes:

- `fs.agency` — mkdir, edit, copy, move, remove in a `/tmp` sandbox
- `shell.agency` — exec, bash, ls, stat, exists, which
- `pure.agency` — math, array, path, system, agent
- `date.agency` — now, today, tomorrow, addDays, addHours, startOfDay, endOfDay
- `policy.agency` — validatePolicy
- `ui.agency` — log, status, separator, emptyLine
- `strategy.agency` — retry, firstValid
- `wikipedia.agency` — search, summary (live API, allowed to fail)
- `weather.agency` — weather lookup, unit conversion (live API, allowed to fail)
- `http` (agency-js format) — webfetch against a local mock server

**Agency execution tests** (`pnpm run test:agency`) — compile and run `.agency` files, compare output to `.test.json` fixtures. Use the deterministic LLM client in CI (`AGENCY_USE_TEST_LLM_PROVIDER=1`). Run on both Node 22 and 23.

**Agency-JS tests** (`pnpm run test:agency-js`) — multi-step JavaScript tests that import compiled agents. Same deterministic LLM mode in CI. Run on both Node 22 and 23.

**Coverage report** — on Node 22, the agency and agency-js test runs collect step coverage data. A report is generated and posted as a PR comment showing stdlib coverage percentages.

### On push to main only

**GitHub stdlib smoke test** — runs the `@agency-lang/github` package's agency tests with a real GitHub token.

**Main-only CLI command integration tests** — installs `agency-lang` from the same `npm pack` tarball used by the PR integration suite in a fresh temp project and exercises finite, non-interactive CLI commands that are broader than the PR smoke suite. Runs only on `push` to `main`, Node 22.

### Weekly live API tests

Tests against real third-party APIs run on a weekly cron
(`.github/workflows/live-api-tests.yml`), not on pushes — they spend real
quota and test other people's uptime, not our code. A failure files or
updates a single "Live API tests failing" issue; the issue closes when the
run is green again. Trigger the workflow manually (workflow_dispatch) when
debugging a connector.

Two tiers:

- **Keyless connector shape checks** — the `tests/agency-js/data-*-live`
  suites, run with `AGENCY_LIVE_TESTS=1`. One real call per connector; when
  the gate is unset (every other CI run) they pass vacuously.
- **Credential-based stdlib tests** (`tests/integration/stdlib-sandbox/credential/`),
  gated by the `ci-credentials` GitHub Environment:
  - `email.agency` — sends via Resend sandbox (no real email delivered)
  - `sms.agency` — sends via Twilio test credentials (no real SMS sent)
  - `browser.agency` — visits example.com via Browser Use API
  - `tavily.agency` / `brave.agency` — live web searches

Covered commands:
- `compile`
- `run`
- `pack`
- `trace`
- `fmt`
- `parse`
- `coverage`
- `tc`
- `bundle`
- `unbundle`
- `doc`
- `schedule add --backend github`

The suite also covers selected flags and failure paths:
- `compile --ts`
- `pack --target browser` failure
- `fmt` stdout mode and `fmt -i` idempotence
- `parse` stdin mode
- `coverage` full coverage, partial coverage, threshold failure, and clean
- `tc` stdin mode, normal type error, and `--strict`
- `doc` directory mode with `--ignore`
- `schedule --cron`, `schedule --write`, existing workflow failure, and invalid backend failure

The `pack` assertions move packed files to directories without `node_modules` before running them with Node. The `schedule` assertions check generated GitHub Actions YAML only and never install local cron/systemd/launchd entries.

**Agency and agency-js tests** - makes real llm calls

### Local only (not in CI)

**Agency tests with real LLM** — run `pnpm run test:agency` without `AGENCY_USE_TEST_LLM_PROVIDER` to use the real OpenAI client. Requires `OPENAI_API_KEY`.

**Stdlib sandbox tests** — can be run locally by setting `AGENCY_SANDBOX_TESTS=1`, but this is discouraged since they touch the real filesystem and network.
