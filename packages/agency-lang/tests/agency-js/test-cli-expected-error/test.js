// `expectedError` in a .test.json: the runs that must not count as the
// expected error. They cannot sit in tests/agency, because each one is a case
// that fails. The runs that do count are in tests/agency/expectedError.
import { spawnSync } from "child_process";
import { mkdtempSync, copyFileSync, writeFileSync } from "fs";
import { dirname, join, resolve } from "path";
import { fileURLToPath } from "url";
import { safeDeleteDirectoryWithin } from "../../../dist/lib/utils.js";

const here = dirname(fileURLToPath(import.meta.url));
const cli = resolve(here, "../../../dist/scripts/agency.js");

const TEXT = "n must be positive";
const reject = { action: "reject" };
const approve = { action: "approve" };

const CASES = {
  control: { nodeName: "main", args: { n: -1 }, expectedError: TEXT },
  succeeded: { nodeName: "main", expectedError: TEXT },
  otherError: { nodeName: "main", args: { n: -1 }, expectedError: "disk full" },
  onlyOnStdout: { nodeName: "saysThenThrows", expectedError: TEXT },
  unknownArgument: { nodeName: "main", args: { typo: 1 }, expectedError: "typo" },
  // The same mistake in a case that expects an output.
  unknownArgumentForOutput: {
    nodeName: "main",
    args: { typo: 1 },
    expectedOutput: '"n must be positive"',
    evaluationCriteria: [{ type: "exact" }],
  },
  unknownNode: { nodeName: "missing", expectedError: "missing" },
  timedOut: { nodeName: "slow", timeoutMs: 1500, expectedError: "timeout" },
  // The mocks complain, and their complaints hold the expected text.
  fetchMockNeverUsed: {
    nodeName: "fetches",
    fetchMocks: [{ url: "https://api.example.com/v1/forecast", status: 503, return: {} }],
    expectedError: "forecast",
  },
  noLlmMock: {
    nodeName: "asksModel",
    useTestLLMProvider: true,
    llmMocks: [],
    expectedError: "llm()",
  },

  paused: { nodeName: "asks", expectedError: "May I?" },
  wrongMessage: {
    nodeName: "asks",
    interruptHandlers: [{ ...approve, expectedMessage: "Other?" }],
    expectedError: "May I?",
  },
  leftOverAnswer: {
    nodeName: "main",
    args: { n: -1 },
    interruptHandlers: [approve],
    expectedError: "interrupts",
  },
  rejectedButNotNamed: {
    nodeName: "asks",
    interruptHandlers: [{ ...reject, value: "not allowed here" }],
    expectedError: "not allowed",
  },
  wrappedButNotNamed: {
    nodeName: "wraps",
    interruptHandlers: [reject],
    expectedError: "could not ask",
  },
  wrappedAndNamed: {
    nodeName: "wraps",
    interruptHandlers: [reject],
    expectedError: "could not ask: interrupt rejected",
  },
};

/** Runs `cases` in a folder of their own, and returns what the command
 *  printed. `extra` holds more files for the folder, or other text for the
 *  usual ones. */
function outputOf(cases, flags = [], extra = {}) {
  // Beside this file, because the compiled program imports agency-lang.
  const folder = mkdtempSync(join(here, "run-"));
  try {
    for (const file of ["main.agency", "say.mjs"]) {
      copyFileSync(join(here, file), join(folder, file));
    }
    writeFileSync(
      join(folder, "main.test.json"),
      JSON.stringify({
        tests: Object.entries(cases).map(([description, c]) => ({ ...c, description })),
      }),
    );
    for (const [file, text] of Object.entries(extra)) {
      writeFileSync(join(folder, file), text);
    }
    const result = spawnSync(
      process.execPath,
      [cli, "test", "run", ...flags, join(folder, "main.test.json")],
      { cwd: here, encoding: "utf-8" },
    );
    return { stdout: result.stdout, all: result.stdout + result.stderr };
  } finally {
    safeDeleteDirectoryWithin(here, folder);
  }
}

/** The `--json` report on the file that holds `cases`. */
function reportOn(cases, flags = [], extra = {}) {
  return JSON.parse(outputOf(cases, ["--json", ...flags], extra).stdout).files[0];
}

/** For each case: whether it passed, and the first line of the reason. */
function summaryOf(report) {
  return Object.fromEntries(
    report.cases.map((c) => [
      c.description,
      c.status === "passed" ? "passed" : `failed: ${(c.feedback ?? "").split("\n")[0]}`,
    ]),
  );
}

function run(cases, flags = []) {
  return summaryOf(reportOn(cases, flags));
}

/** What a person sees for one case that expects `expectedError`: whether the
 *  child's own error output is printed above the verdict. */
function printed(testCase) {
  const { all } = outputOf({ only: testCase });
  return {
    passed: all.includes("Failed with the expected error"),
    whatTheProgramPrinted: all.includes(TEXT),
    crashOfTheNode: all.includes("crashed"),
    stackTrace: /^ +at /m.test(all),
  };
}

/** For a file whose cases never ran: its status, how its cases count, and
 *  whether its error holds `text`. */
function notRun(text, cases, flags, extra) {
  const { status, error, cases: reported } = reportOn(cases, flags, extra);
  return { status, holdsText: error.includes(text), cases: reported.map((c) => c.status) };
}

// The compile error holds the expected text, and an earlier compile left a
// program behind that would fail with that text too.
const expectsEval = { broken: { nodeName: "main", expectedError: "eval" } };
const broken = {
  "main.agency": 'node main() {\n  return eval("1")\n}\n',
  "main.js": 'throw new Error("eval");\n',
};

const { control, rejectedButNotNamed } = CASES;
const readsEnv = { nodeName: "readsEnv", expectedError: TEXT };

const overBudget = run(
  { slow: { nodeName: "slow", expectedError: "exceeded its time budget" } },
  ["--max-time", "500ms"],
).slow;

const ordinary = reportOn(CASES);

const results = {
  doesNotCompile: notRun("eval", expectsEval, [], broken),
  doesNotCompileAgencyOnly: notRun("eval", expectsEval, ["--agency-only"], broken),
  // Refused as the files are read, before any compile.
  badConfig: notRun("agency.json", { control }, [], { "agency.json": "{ not json" }),
  emptyExpectedError: notRun("must not be empty", { empty: { ...control, expectedError: "" } }),
  ordinary: summaryOf(ordinary),
  // The whole reason, which goes into the report as it is printed.
  otherErrorInFull: ordinary.cases.find((c) => c.description === "otherError").feedback,
  colourCodesInTheReport: ordinary.cases.some((c) => (c.feedback ?? "").includes("\u001b")),
  // A node that throws makes the runtime print the error and its stack. That
  // is noise in a case that expected the error, and wanted in one that fails.
  printedWhenTheErrorWasExpected: printed({ nodeName: "saysThenThrows", expectedError: "disk full" }),
  printedWhenItWasNot: printed(CASES.onlyOnStdout),
  printedWhenTheRunnerStoppedTheCase: printed(CASES.unknownArgument),
  // The run's own budget, which prints the same words as a guard's trip.
  // The figure after "spent" differs from run to run.
  overBudget: overBudget.replace(/ spent .*/, ""),
  // A rejection from the person's policy is a rejection like any other.
  rejectedByPolicy: run(
    {
      notNamed: { nodeName: "wraps", expectedError: "could not ask" },
      named: { nodeName: "asks", expectedError: "interrupt rejected" },
    },
    ["--reject", "*"],
  ),
  // The expected error does not excuse a missing capability tag.
  checkCapabilities: run({ control, readsEnv }, ["--check-capabilities"]),
};

writeFileSync("__result.json", JSON.stringify(results, null, 2));
