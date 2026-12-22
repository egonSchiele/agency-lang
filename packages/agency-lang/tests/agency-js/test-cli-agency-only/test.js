// --agency-only on `agency test` and `agency run`: a closure that is not pure
// Agency is refused, as a file failure in the test runner (the suite goes on
// and the exit code is 1) and as exit 1 in run. Positive controls first.
import { spawnSync } from "child_process";
import { existsSync, rmSync, writeFileSync } from "fs";
import { dirname, resolve } from "path";
import { fileURLToPath } from "url";

const here = dirname(fileURLToPath(import.meta.url));
const cli = resolve(here, "../../../dist/scripts/agency.js");
// eslint-disable-next-line no-control-regex
const stripAnsi = (text) => text.replace(/\x1b\[[0-9;]*m/g, "");

// spawnSync (not execFileSync) so both streams and the exit code come back
// even when the child exits 0: codegen-walk.agency logs its EvalError to
// stderr and exits 0, so a stdout-only capture would miss it.
function agency(args) {
  const r = spawnSync(process.execPath, [cli, ...args], { cwd: here, encoding: "utf8" });
  return {
    exitCode: r.status ?? 1,
    output: stripAnsi(`${r.stdout ?? ""}${r.stderr ?? ""}`),
    stdout: r.stdout ?? "",
    stderr: r.stderr ?? "",
  };
}

// The line a run prints the first time it rejects an effect because it
// cannot ask anyone.
const NOTE = "this run cannot ask you";
const notes = (text) => text.split(NOTE).length - 1;

/** Runs `args` with `files` removed before and after, and says whether any
 *  of them was written. */
function agencyWriting(files, args) {
  const paths = files.map((file) => resolve(here, file));
  paths.forEach((file) => rmSync(file, { force: true }));
  const run = agency(args);
  const written = paths.some((file) => existsSync(file));
  paths.forEach((file) => rmSync(file, { force: true }));
  return { ...run, written };
}

const testControl = agency(["test", "run", "bad.test.json"]);
const testRestricted = agency(["test", "run", "--agency-only", "good.test.json", "bad.test.json"]);

const runControl = agency(["run", "bad.agency"]);
const runRestricted = agency(["run", "--agency-only", "bad.agency"]);

rmSync(resolve(here, "y.txt"), { force: true });
const writeControl = agency(["run", "writes.agency"]);
const writeControlFile = existsSync(resolve(here, "y.txt"));
rmSync(resolve(here, "y.txt"), { force: true });
const writeRestricted = agency(["run", "--agency-only", "--reject", "*", "writes.agency"]);
const writeRestrictedFile = existsSync(resolve(here, "y.txt"));
rmSync(resolve(here, "y.txt"), { force: true });

// --agency-only sends the person every effect their policy does not decide,
// so the program's own `with approve` settles nothing. With nobody to ask,
// the write is rejected and the run says so once, on stderr.
const writeDefault = agencyWriting(["y.txt"], ["run", "--agency-only", "writes.agency"]);
const writeApproveOther = agencyWriting(
  ["y.txt"],
  ["run", "--agency-only", "--approve", "std::read", "writes.agency"],
);
const writeApproved = agencyWriting(
  ["y.txt"],
  ["run", "--agency-only", "--approve", "std::write", "writes.agency"],
);
const noteOnce = agencyWriting(
  ["y1.txt", "y2.txt"],
  ["run", "--agency-only", "writes-twice.agency"],
);

// The same for `agency test run`: the tested code's approval does not count,
// and neither does a scripted approval in the test file.
const testDefault = agencyWriting(["y.txt"], ["test", "run", "--agency-only", "writes.test.json"]);
const scriptedControl = agencyWriting(["z.txt"], ["test", "run", "writes-plain.test.json"]);
const scriptedRestricted = agencyWriting(
  ["z.txt"],
  ["test", "run", "--agency-only", "writes-plain.test.json"],
);

// Bound names under --agency-only (SANDBOX_JS_GLOBALS). Each refused fixture
// references a capability but performs no destructive action, so a regression
// that let one compile still could not do harm when only the exit code is
// asserted (anti-patterns.md: no catastrophic-on-failure tests).
const boundRefused = [
  "bound-globals",
  "bound-new",
  "bound-ctor",
  "bound-tag",
  "bound-default",
  "bound-docstring",
].map((name) => {
  const r = agency(["run", "--agency-only", "--reject", "*", `${name}.agency`]);
  return { name, exitCode: r.exitCode, refused: r.output.includes("compile refused") };
});
const boundGood = agency(["run", "--agency-only", "bound-good.agency"]);

// Layer 2: --agency-only runs the child Node process with
// --disallow-code-generation-from-strings. codegen-walk.agency reaches
// Function through a runtime-computed key, which layer 1 cannot see, so it
// COMPILES; the flag makes the call throw EvalError at runtime. This is the
// one check that fails if the flag falls off the spawn args: without it the
// Function call succeeds and no EvalError is printed.
const codegenWalk = agency(["run", "--agency-only", "--reject", "*", "codegen-walk.agency"]);

writeFileSync(
  "__result.json",
  JSON.stringify(
    {
      testControl: { exitCode: testControl.exitCode },
      testRestricted: {
        exitCode: testRestricted.exitCode,
        refused: testRestricted.output.includes("not Agency source"),
        // The good file still ran and reported: no process.exit on the refusal.
        goodReported: testRestricted.output.includes("1/1 tests passed"),
      },
      runControl: { exitCode: runControl.exitCode },
      runRestricted: {
        exitCode: runRestricted.exitCode,
        refused: runRestricted.output.includes("not Agency source"),
      },
      writeControl: { exitCode: writeControl.exitCode, fileWritten: writeControlFile },
      writeRestricted: {
        exitCode: writeRestricted.exitCode,
        fileWritten: writeRestrictedFile,
        // A policy rule rejected the write, so nobody needed asking.
        noted: notes(writeRestricted.stderr) > 0,
      },
      writeDefault: {
        exitCode: writeDefault.exitCode,
        fileWritten: writeDefault.written,
        noted: notes(writeDefault.stderr) > 0,
      },
      writeApproveOther: { fileWritten: writeApproveOther.written },
      writeApproved: {
        exitCode: writeApproved.exitCode,
        fileWritten: writeApproved.written,
        noted: notes(writeApproved.stderr) > 0,
      },
      noteOnce: {
        fileWritten: noteOnce.written,
        notesOnStderr: notes(noteOnce.stderr),
        notesOnStdout: notes(noteOnce.stdout),
      },
      testDefault: { exitCode: testDefault.exitCode, fileWritten: testDefault.written },
      testScriptedApprove: {
        control: { exitCode: scriptedControl.exitCode, fileWritten: scriptedControl.written },
        agencyOnly: {
          exitCode: scriptedRestricted.exitCode,
          fileWritten: scriptedRestricted.written,
        },
      },
      boundRefused,
      boundGood: { exitCode: boundGood.exitCode },
      codegenWalk: {
        compiled: !codegenWalk.output.includes("compile refused"),
        blocked: codegenWalk.output.includes("EvalError"),
      },
    },
    null,
    2,
  ),
);
