// `agency test --json`: stdout is exactly one parseable document; every
// human line (including the shard line and the summary) is on stderr.
// Also pins the edges of that contract: a file that does not compile, or
// whose agency.json or `input` is malformed, is an entry in the document and the other
// files still run, with and without --agency-only; a verbose config prints
// nothing on stdout; and --coverage is refused alongside --json.
import { execFileSync, spawn } from "child_process";
import { copyFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from "fs";
import { dirname, resolve } from "path";
import { fileURLToPath } from "url";
import { safeDeleteDirectoryWithin } from "../../../dist/lib/utils.js";

const here = dirname(fileURLToPath(import.meta.url));
const cli = resolve(here, "../../../dist/scripts/agency.js");

function agencyTest(args) {
  try {
    const stdout = execFileSync(process.execPath, [cli, "test", "run", "--json", ...args], {
      cwd: here,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { exitCode: 0, stdout: stdout.toString(), stderr: "" };
  } catch (e) {
    return { exitCode: e.status ?? 1, stdout: `${e.stdout ?? ""}`, stderr: `${e.stderr ?? ""}` };
  }
}

function summarize(run) {
  const lines = run.stdout.split("\n").filter((l) => l.length > 0);
  let doc = null;
  try {
    doc = lines.length === 1 ? JSON.parse(lines[0]) : null;
  } catch {
    doc = null;
  }
  return { lines, doc };
}

const normal = agencyTest(["one.test.json"]);
const n = summarize(normal);
const failing = n.doc?.files?.[0]?.cases?.find((c) => c.node === "fails");

const sharded = agencyTest(["--shard", "1/2", "one.test.json", "two.test.json"]);
const s = summarize(sharded);

// What a run over one bad file and one good one must report.
function badAndGood(args) {
  const run = agencyTest(args);
  const { lines, doc } = summarize(run);
  return {
    exitCode: run.exitCode,
    stdoutLines: lines.length,
    fileStatuses: doc?.files?.map((f) => f.status) ?? null,
    badCases: doc?.files?.[0]?.cases?.map((c) => c.status) ?? null,
    filesFailed: doc?.filesFailed ?? null,
    passed: doc?.passed ?? null,
  };
}

// broken.agency has a parse error. Written here, not checked in: the js test
// runner compiles the first .agency in this directory before running this
// script. broken.js stands for the output of an earlier compile. It must not
// run, so it leaves a file behind if it does.
const brokenPath = resolve(here, "broken.agency");
const oldOutput = resolve(here, "broken.js");
const oldOutputRan = resolve(here, "old-output-ran.txt");
let broken;
let brokenAgencyOnly;
let ranOldOutput;
try {
  writeFileSync(brokenPath, "node main(: number {\n  return 1\n}\n");
  writeFileSync(
    oldOutput,
    `import { writeFileSync } from "fs";\nwriteFileSync(${JSON.stringify(oldOutputRan)}, "");\n`,
  );
  broken = badAndGood(["broken.test.json", "two.test.json"]);
  brokenAgencyOnly = badAndGood(["--agency-only", "broken.test.json", "two.test.json"]);
  ranOldOutput = existsSync(oldOutputRan);
} finally {
  rmSync(oldOutputRan, { force: true });
  rmSync(brokenPath, { force: true });
  rmSync(oldOutput, { force: true });
}

// The same with a folder whose agency.json cannot be read, and then with one
// that turns verbose output on.
const configured = resolve(here, "configured");
let badConfig;
let badConfigAgencyOnly;
let verbose;
let badInput;
let badInputAgencyOnly;
try {
  mkdirSync(configured, { recursive: true });
  copyFileSync(resolve(here, "two.agency"), resolve(configured, "two.agency"));
  copyFileSync(resolve(here, "two.test.json"), resolve(configured, "two.test.json"));
  writeFileSync(resolve(configured, "agency.json"), "{ not json");
  badConfig = badAndGood(["configured/two.test.json", "two.test.json"]);
  badConfigAgencyOnly = badAndGood(["--agency-only", "configured/two.test.json", "two.test.json"]);
  writeFileSync(resolve(configured, "agency.json"), '{"verbose": true}');
  verbose = summarize(agencyTest(["configured/two.test.json"]));
  // A test file the runner refuses to load: its `input` is not JSON values.
  writeFileSync(
    resolve(configured, "input.test.json"),
    JSON.stringify({
      sourceFile: "two.agency",
      tests: [
        {
          nodeName: "main",
          input: "(1, 2",
          expectedOutput: "1",
          evaluationCriteria: [{ type: "exact" }],
        },
      ],
    }),
  );
  badInput = badAndGood(["configured/input.test.json", "two.test.json"]);
  badInputAgencyOnly = badAndGood(["--agency-only", "configured/input.test.json", "two.test.json"]);
} finally {
  safeDeleteDirectoryWithin(here, configured);
}

const withCoverage = agencyTest(["--coverage", "one.test.json"]);

// A suite abort keeps every file and case in the document. slow.agency
// spins forever; Ctrl+C arrives once the runner is past its precompile
// (slow.js exists), so two.test.json never starts.
async function abortedRun() {
  rmSync(resolve(here, "slow.js"), { force: true });
  const child = spawn(
    process.execPath,
    [cli, "test", "run", "--json", "-p", "1", "slow.test.json", "two.test.json"],
    { cwd: here, stdio: ["ignore", "pipe", "pipe"] },
  );
  let stdout = "";
  child.stdout.on("data", (d) => (stdout += d));
  child.stderr.on("data", () => {});
  const exitCode = new Promise((done) => child.on("exit", (code) => done(code)));
  while (!existsSync(resolve(here, "slow.js"))) await new Promise((r) => setTimeout(r, 100));
  await new Promise((r) => setTimeout(r, 500));
  child.kill("SIGINT");
  return { exitCode: await exitCode, stdout };
}
const aborted = await abortedRun();
const a = summarize(aborted);

writeFileSync(
  "__result.json",
  JSON.stringify(
    {
      normal: {
        exitCode: normal.exitCode,
        stdoutLines: n.lines.length,
        version: n.doc?.version ?? null,
        passed: n.doc?.passed ?? null,
        failed: n.doc?.failed ?? null,
        fileStatus: n.doc?.files?.[0]?.status ?? null,
        failingAttempts: failing?.attempts ?? null,
        failingFeedbackHasBoth:
          !!failing?.feedback?.includes("3") && !!failing?.feedback?.includes("2"),
        summaryOnStderr: normal.stderr.includes("tests passed"),
      },
      sharded: {
        stdoutLines: s.lines.length,
        files: s.doc?.files?.length ?? null,
        shardLineOnStderr: sharded.stderr.includes("Shard 1/2"),
        shardLineOnStdout: sharded.stdout.includes("Shard 1/2"),
      },
      broken,
      brokenAgencyOnly,
      ranOldOutput,
      badConfig,
      badConfigAgencyOnly,
      badInput,
      badInputAgencyOnly,
      verbose: { stdoutLines: verbose.lines.length, passed: verbose.doc?.passed ?? null },
      withCoverage: {
        exitCode: withCoverage.exitCode,
        stdoutEmpty: withCoverage.stdout.trim() === "",
        refusedOnStderr: withCoverage.stderr.includes("--collect-only"),
      },
      aborted: {
        exitCode: aborted.exitCode,
        stdoutLines: a.lines.length,
        fileStatuses: a.doc?.files?.map((f) => f.status) ?? null,
        slowCaseStatuses: a.doc?.files?.[0]?.cases?.map((c) => c.status) ?? null,
        filesFailed: a.doc?.filesFailed ?? null,
      },
    },
    null,
    2,
  ),
);
