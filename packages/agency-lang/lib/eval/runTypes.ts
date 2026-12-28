import type { InputBreakdown } from "./grading/gradeBreakdown.js";

/** One test case: what the agent is told, plus grading metadata. Nothing in
 *  here describes the agent — which file, which node, how the task lands is
 *  the runner's side of the line (--agent). Shared by the eval runner and
 *  every optimizer. */
export type AgencyTestVisibility = "visible" | "holdout";
/** A harness pair, `<name>.agency` + `<name>.test.json`, from the test's
 *  `files/` (the agent sees it) or `holdout/` (it does not). Absolute paths. */
export type AgencyTestDefinition = {
  name: string;
  agencyFile: string;
  testJsonFile: string;
  visibility: AgencyTestVisibility;
};

export type TestInput = string | Record<string, any>;

export type Test<T = TestInput> = {
  /** Stable identifier. Auto-derived when omitted: the loader generates one
   *  via nanoid, the optimizer derives it positionally (`input-<index>`). */
  id?: string;
  /** Why the test exists. Documentation only: never shown to the agent or
   *  a judge (the grading criterion is `goal`). */
  description?: string;
  /** Labels for selecting subsets of a suite (`eval run --tags`, previewed
   *  with `eval ls`): difficulty ("easy"), kind ("coding", "research"), or
   *  anything else. A test may carry several. Selection only — tags never
   *  reach the agent or a judge. */
  tags?: string[];
  /** What the agent is given: an instruction string, or a JSON object for
   *  agents that take structured data. Delivered as the entry node's single
   *  positional parameter (or as `{input}` for a command agent). Optional:
   *  an agent that takes no input runs a test with none, and then the entry
   *  node takes no parameter. Within one suite, either every test has an
   *  input or none does. */
  input?: T;
  /** The success criterion — read by the goal judge and the pairwise judge
   *  suite, never shown to the agent. Optional; required only when the
   *  default LLM judge will run. */
  goal?: string;
  /** Gold/expected output for this input (any JSON). Read by match graders
   *  (default matchOn) and surfaced to the optimizer's reflection. */
  expected?: any;
  /** The test's fixture directory. Contents are copied into the workdir root;
   *  the agent's own files are seeded automatically from its import closure.
   *  A raw spec may hold a relative path (resolved against the inputs file) —
   *  after loading it is always an absolute directory path. */
  files?: string;
  /** The test's own graders: a `graders.ts` module default-exporting
   *  graders, or a `graders.json` file holding them as data (see
   *  docs/dev/evals/graders-json.md). Success criteria are test-side, like
   *  goal and expected. Relative in a raw spec, absolute after loading.
   *  Auto-discovered in the test-directory form: either file beside
   *  test.json, never both. A test without one is scored by the bundled
   *  goal judge against its `goal`.
   *  Trust note: a module is code the harness executes — pulling a remote
   *  suite means trusting it. */
  graders?: string;
  /** A directory of files for the graders alone, never seeded into the
   *  agent's workdir: reference answers, editing notes, expected output.
   *  Auto-discovered in the test-directory form as `graderFiles/` beside
   *  test.json. Relative in a raw spec, absolute after loading. Graders
   *  read it as `ctx.graderFiles`; `eval run` stores a copy in the run
   *  directory so a run grades the same later, anywhere. */
  graderFiles?: string;
  /** Discovered harness pairs (`files/*.test.json` visible, `holdout/*.test.json`
   *  hidden). Set by directory-convention discovery, never by suite JSON. */
  agencyTests?: AgencyTestDefinition[];
  /** Dollars each harness case may spend on LLM calls while being graded;
   *  the grader's default applies when absent. */
  harnessMaxCost?: number;
  /** Make the test's harness pairs gates: the test scores 0 unless every
   *  case passes. Off by default, so partial progress still scores. */
  harnessMustPass?: boolean;
  /** Per-test wall-clock override in seconds, test-side like terminal-bench's
   *  task.toml timeout_sec — a hard task may deserve more time than the
   *  suite default (eval.limits.wallClockSec). */
  timeoutSec?: number;
  /** A shell command run in the workdir after `files` is seeded and before
   *  the agent starts: fetch a repo, install dependencies, create a user.
   *  It gets `AGENCY_EVAL_TEST_DIR` (this test's `dir`) and
   *  `AGENCY_EVAL_AGENT_DIR` (the folder the agent writes its statelog
   *  into). A non-zero exit or a timeout makes the test an error and the
   *  agent does not start.
   *  Trust note: like `graders`, this is code the harness executes. */
  setup?: string;
  /** The folder this test's relative paths resolve from: the test's own
   *  folder in the directory form. Set by loading, when `setup` is given. */
  dir?: string;
  /** Run this test's graders even when the agent's run did not end cleanly
   *  (it exited non-zero, or was stopped at the time limit or the cost cap),
   *  as long as it left a trace. Without it such a run scores 0 and no
   *  grader sees it. For a test whose graders check what the agent left in
   *  the workdir, where a run that stopped early may still have done most
   *  of the work. Not for a test graded by a judge reading the agent's
   *  reply: a judge cannot tell that the reply was cut short. Loading
   *  refuses it on a test with no graders of its own, and it does not
   *  apply to graders passed in to replace the test's. */
  gradeWhenAgentFails?: boolean;
  /** Freeform, grader-agnostic metadata (tags, expectedOutput, …). */
  metadata?: Record<string, any>;
};

/** What `runSuite` returns, in memory: which tests ran, as which traces, and
 *  how each ended. Everything durable is in the run directory. */
export type SuiteTestResult = {
  testId: string;
  /** Which repetition of the test this was, 1-based; 1 for a single-trial suite. */
  trial: number;
  traceId: string;
  /** This test's run directory: `<group>/<testId>/`, or
   *  `<group>/<testId>/<trial>/` when the suite ran more than one trial. */
  runDir: string;
  status: "success" | "error";
  errorMessage?: string;
  /** The run's grades, when `eval run --grade` graded it. */
  grading?: EvalRunGrading;
  /** What that grading spent on LLM judges, in USD. */
  judgeCostUsd?: number;
};

export type SuiteRunResult = {
  /** The group directory holding one run directory per test. */
  runDir: string;
  /** Display label, "<absolute agent path>:<node>" or the command string. */
  agentLabel: string;
  tests: SuiteTestResult[];
  okCount: number;
  errorCount: number;
  /** LLM spend summed from the finished runs' statelogs. */
  costUsd: number;
  /** The runs were made with `--no-agent-statelog`, so `costUsd` is 0 whatever
   *  they spent. */
  usageUnknown?: true;
  /** True when `eval.limits.maxBatchCostUsd` was crossed: the tests after
   *  the crossing never started, so `tests` is shorter than the suite. */
  batchCostCapExceeded: boolean;
};

/** A run's score, as `eval grade` reports it. */
export type EvalRunGrading = {
  graders: string[];
  /** The run's aggregate grade, 0..1 (strictly: the objective function's
   *  VALUE for this run). Decided 2026-07-30: stays "objective" — one
   *  borrowed name beats two names across the eval/optimize seam. */
  objective: number;
  gatesPassed: boolean;
  perInput: InputBreakdown[];
};
