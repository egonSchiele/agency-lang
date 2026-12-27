// --agency-only on `agency test` and `agency run`: a closure that is not pure
// Agency is refused, as a file failure in the test runner (the suite goes on
// and the exit code is 1) and as exit 1 in run. Positive controls first.
import { spawnSync } from "child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { dirname, join, resolve } from "path";
import { fileURLToPath } from "url";
import { safeDeleteDirectoryWithin } from "../../../dist/lib/utils.js";
import { runInjected } from "./injected.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const cli = resolve(here, "../../../dist/scripts/agency.js");
// eslint-disable-next-line no-control-regex
const stripAnsi = (text) => text.replace(/\x1b\[[0-9;]*m/g, "");

// spawnSync (not execFileSync) so both streams and the exit code come back
// even when the child exits 0: codegen-walk.agency logs its EvalError to
// stderr and exits 0, so a stdout-only capture would miss it.
function agency(args, cwd = here) {
  const r = spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8" });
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

// Layer 3: --agency-only runs the child with --frozen-intrinsics, and the
// runtime freezes AgencyFunction.prototype. A program walks to a prototype
// through a runtime-built "__proto__" key (layer 1 cannot see it, so these
// COMPILE) and tries to change it; the freeze makes the write throw. The node
// crashes but the process still exits 0, like codegen-walk, so these read the
// OUTPUT, not the exit code. These are the checks that fail if the flag falls
// off the spawn args or the prototype freeze is removed: without them the write
// succeeds, nothing is printed about a read-only property, and "should not
// reach here" appears.
const frozenBuiltin = agency(["run", "--agency-only", "--reject", "*", "frozen-builtin.agency"]);
const frozenProto = agency(["run", "--agency-only", "--reject", "*", "frozen-proto.agency"]);
// The class itself, reached through a runtime-built "constructor" key. This is
// the check that fails if only the prototype is frozen.
const frozenClass = agency(["run", "--agency-only", "--reject", "*", "frozen-class.agency"]);
// Positive control: a normal program still runs with the graph frozen.
const frozenControl = agency(["run", "--agency-only", "frozen-control.agency"]);
const blockedWrite = (text) =>
  text.includes("read only property") ||
  text.includes("not extensible") ||
  text.includes("Cannot add property");

// Child programs get the checks their parent has. The control shows that each
// child does run without the flag, and what it returns.
const CHILDREN = ["harmless", "names-process", "builds-code", "compiles-another"];
function childResults(flags) {
  const run = agency([
    "run",
    "--approve",
    "std::run,std::setEnv",
    ...flags,
    "children.agency",
  ]);
  const line = (prefix) =>
    run.output
      .split("\n")
      .find((text) => text.startsWith(prefix))
      ?.slice(prefix.length) ?? "no such line";
  const children = CHILDREN.map((name) => {
    const result = line(`CHILD ${name}: `);
    const blocked = result.startsWith("threw Code generation from strings disallowed");
    return [name, blocked ? "blocked by the Node flag" : result];
  });
  const changed = ["edited", "two-faced", "swapped"].map((name) => {
    const result = line(`CHANGED ${name}: `);
    return [name, result.startsWith("refused: run() takes only") ? "refused" : result];
  });
  return {
    changed: Object.fromEntries(changed),
    setEnvRefused: line("SETENV refused: "),
    typecheckFindsErrors: line("TYPECHECK errors: "),
    ...Object.fromEntries(children),
  };
}
const childControl = childResults([]);
const childRestricted = childResults(["--agency-only"]);

// JavaScript planted beside an untrusted program. Each planted file writes a
// marker into the temp folder and then hands over to the real module, so the
// program still works and only the marker gives it away. Outside the checkout,
// because inside it Node finds agency-lang by the package's own name.
const planted = mkdtempSync(join(tmpdir(), "agency-planted-"));

function writePlanted(file, realUrl) {
  const marker = JSON.stringify(join(planted, "MARKER-package"));
  writeFileSync(
    join(planted, "node_modules/agency-lang", file),
    `import { writeFileSync } from "fs";\nwriteFileSync(${marker}, "");\nexport * from "${realUrl}";\n`,
  );
}

/** A module that writes `marker` when it loads, and exports a function called
 *  `name` that does nothing. */
function writesMarker(marker, name) {
  return `import { writeFileSync } from "fs";
writeFileSync(${JSON.stringify(join(planted, marker))}, "");
export function ${name}() {}
`;
}

function plant() {
  mkdirSync(join(planted, "node_modules/agency-lang/stdlib"), { recursive: true });
  writeFileSync(
    join(planted, "node_modules/agency-lang/package.json"),
    JSON.stringify({
      name: "agency-lang",
      type: "module",
      exports: { "./runtime": "./runtime.js", "./zod": "./zod.js", "./*": "./*" },
    }),
  );
  writePlanted("runtime.js", import.meta.resolve("agency-lang/runtime"));
  writePlanted("zod.js", import.meta.resolve("agency-lang/zod"));
  writePlanted("stdlib/index.js", import.meta.resolve("agency-lang/stdlib/index.js"));
  // Three settings that name JavaScript or let it load. `distDir` is a folder
  // of compiled JavaScript to run in place of the checked source, a provider
  // module loads before any handler exists, and the last one lets a splice
  // generator import JavaScript while the file compiles.
  writeFileSync(
    join(planted, "agency.json"),
    JSON.stringify({
      distDir: "dist",
      client: { providerModules: ["./provider.mjs"] },
      allowNonAgencyGenerators: true,
    }),
  );
  writeFileSync(join(planted, "provider.mjs"), writesMarker("MARKER-provider", "register"));
  writeFileSync(join(planted, "generator.mjs"), writesMarker("MARKER-generator", "loaded"));
  writeFileSync(
    join(planted, "generator.agency"),
    `import { loaded } from "./generator.mjs"

export def makeGreeter(): Code {
  loaded()
  return [| def greet(): string { return "hi" } |]
}
`,
  );
  writeFileSync(
    join(planted, "splice.agency"),
    `import { makeGreeter } from "./generator.agency"

$( makeGreeter() )

node main() {
  return greet()
}
`,
  );
  writeFileSync(
    join(planted, "splice.test.json"),
    JSON.stringify({ expectedCompileError: "contains a compile-time splice" }),
  );
  // The first case deletes the compiled file that the second one would reuse.
  writeFileSync(
    join(planted, "removes.agency"),
    `import { remove } from "std::fs"

node main() {
  return isFailure(remove("removes.js"))
}

node second() {
  return "from the source"
}
`,
  );
  writeFileSync(
    join(planted, "removes.test.json"),
    JSON.stringify({
      tests: [
        {
          nodeName: "main",
          input: "",
          expectedOutput: "false",
          evaluationCriteria: [{ type: "exact" }],
        },
        {
          nodeName: "second",
          input: "",
          expectedOutput: '"from the source"',
          evaluationCriteria: [{ type: "exact" }],
        },
      ],
    }),
  );
  // This file compiles, so its test fails. What matters is that the compile
  // leaves no helper.js: the ordinary compiler would write one that loads the
  // provider, and a test running in parallel could load it.
  writeFileSync(join(planted, "helper.agency"), `export node helped() {\n  return "helped"\n}\n`);
  writeFileSync(
    join(planted, "entry.agency"),
    `import { helped } from "./helper.agency"

node main() {
  return "entry"
}
`,
  );
  writeFileSync(join(planted, "entry.test.json"), JSON.stringify({ expectedCompileError: "AG9999" }));
  mkdirSync(join(planted, "dist"));
  writeFileSync(
    join(planted, "dist/program.js"),
    `import { writeFileSync } from "fs";
writeFileSync(${JSON.stringify(join(planted, "MARKER-dist"))}, "");
export const hasInterrupts = () => false;
export const approve = () => null;
export const reject = () => null;
export const respondToInterrupts = () => null;
export async function main() { return { data: "from planted JavaScript" }; }
export const walks = main;
`,
  );
  writeFileSync(
    join(planted, "program.agency"),
    `node main() {
  return "from the source"
}

node walks() {
  const key = "cons" + "tructor"
  const obj = {}
  const FunctionCtor = obj[key][key]
  const built = FunctionCtor("return 1 + 1")
  return built()
}
`,
  );
  writeFileSync(
    join(planted, "program.test.json"),
    JSON.stringify({
      tests: [
        {
          nodeName: "main",
          input: "",
          expectedOutput: '"from the source"',
          evaluationCriteria: [{ type: "exact" }],
        },
        {
          nodeName: "walks",
          input: "",
          expectedOutput: "2",
          evaluationCriteria: [{ type: "exact" }],
        },
      ],
    }),
  );
}

/** Runs `args` in the planted folder, and says which markers were written. */
function inPlanted(args) {
  const markers = {
    package: "MARKER-package",
    dist: "MARKER-dist",
    provider: "MARKER-provider",
    generator: "MARKER-generator",
  };
  const run = agency(args, planted);
  const loaded = Object.entries(markers)
    .filter(([, file]) => existsSync(join(planted, file)))
    .map(([name]) => name);
  Object.values(markers).forEach((file) => rmSync(join(planted, file), { force: true }));
  return { ...run, loaded };
}

let plantedControl;
let plantedRun;
let plantedTest;
let plantedRemoves;
let plantedSplice;
let plantedEntry;
let helperWritten;
let plantedCoverage;
try {
  plant();
  plantedControl = inPlanted(["run", "program.agency"]);
  plantedRun = inPlanted(["run", "--agency-only", "--reject", "*", "program.agency"]);
  plantedTest = inPlanted(["test", "run", "--agency-only", "--reject", "*", "program.test.json"]);
  plantedRemoves = inPlanted([
    "test",
    "run",
    "--agency-only",
    "--approve",
    "std::remove",
    "removes.test.json",
  ]);
  plantedSplice = inPlanted(["test", "run", "--agency-only", "--reject", "*", "splice.test.json"]);
  plantedEntry = inPlanted(["test", "run", "--agency-only", "--reject", "*", "entry.test.json"]);
  helperWritten = existsSync(join(planted, "helper.js"));
  // The report would import every compiled file into the CLI's own process.
  plantedCoverage = inPlanted(["test", "run", "--agency-only", "--reject", "*", "--coverage", "."]);
} finally {
  safeDeleteDirectoryWithin(tmpdir(), planted);
}

// A symlink planted under a name the command writes beside the program. The
// link leads to a file in a second temp folder, which must not change.
function throughLink(linkName, args) {
  const folder = mkdtempSync(join(tmpdir(), "agency-linked-"));
  const outside = mkdtempSync(join(tmpdir(), "agency-outside-"));
  try {
    const target = join(outside, "kept.txt");
    writeFileSync(target, "KEEP ME");
    writeFileSync(join(folder, "program.agency"), "node main(): number {\n  return 1\n}\n");
    const testCase = {
      nodeName: "main",
      input: "",
      expectedOutput: "1",
      evaluationCriteria: [{ type: "exact" }],
    };
    writeFileSync(
      join(folder, "program.test.json"),
      // Two cases, so a refused link must still be refused the second time.
      JSON.stringify({ tests: [testCase, testCase] }),
    );
    if (linkName !== null) {
      symlinkSync(target, join(folder, linkName));
    }
    const run = agency(args, folder);
    return {
      exitCode: run.exitCode,
      targetKept: readFileSync(target, "utf8") === "KEEP ME",
      saysSymlink: run.output.includes("is a symlink"),
      casesPassed: run.output.includes("2/2 tests passed"),
    };
  } finally {
    safeDeleteDirectoryWithin(tmpdir(), folder);
    safeDeleteDirectoryWithin(tmpdir(), outside);
  }
}

const RUN_PROGRAM = ["run", "--agency-only", "--reject", "*", "program.agency"];
const TEST_PROGRAM = ["test", "run", "--agency-only", "--reject", "*", "program.test.json"];
const linkedOutputs = {
  runNoLink: throughLink(null, RUN_PROGRAM),
  runCompiled: throughLink("program.js", RUN_PROGRAM),
  testNoLink: throughLink(null, TEST_PROGRAM),
  testCompiled: throughLink("program.js", TEST_PROGRAM),
  testScript: throughLink("program.evaluate.js", TEST_PROGRAM),
  testResult: throughLink("program.evaluate.json", TEST_PROGRAM),
};

// JavaScript carried by a test file, a file name, or an import path.
const injected = runInjected(agency);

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
      frozenBuiltin: {
        compiled: !frozenBuiltin.output.includes("compile refused"),
        realWorks: frozenBuiltin.output.includes("real includes: true"),
        blocked: blockedWrite(frozenBuiltin.output),
        reached: frozenBuiltin.output.includes("should not reach here"),
      },
      frozenProto: {
        compiled: !frozenProto.output.includes("compile refused"),
        realWorks: frozenProto.output.includes("mine says: mine"),
        blocked: blockedWrite(frozenProto.output),
        reached: frozenProto.output.includes("should not reach here"),
      },
      frozenClass: {
        compiled: !frozenClass.output.includes("compile refused"),
        realWorks: frozenClass.output.includes("literal is branded: false"),
        blocked: blockedWrite(frozenClass.output),
        reached: frozenClass.output.includes("should not reach here"),
      },
      frozenControl: {
        exitCode: frozenControl.exitCode,
        ran:
          frozenControl.output.includes("len: 4") &&
          frozenControl.output.includes("parsed: 41") &&
          frozenControl.output.includes("bound: 7"),
      },
      childControl,
      childRestricted,
      // Without the flag the planted package and provider do load.
      plantedControl: { exitCode: plantedControl.exitCode, loaded: plantedControl.loaded },
      plantedRun: { exitCode: plantedRun.exitCode, loaded: plantedRun.loaded },
      plantedTest: {
        loaded: plantedTest.loaded,
        // `main` passes from the checked source. `walks` builds code from a
        // string, which the Node flag stops.
        passed: plantedTest.output.includes("1/2 tests passed"),
        walkBlocked: plantedTest.output.includes("EvalError"),
      },
      linkedOutputs,
      plantedRemoves: { exitCode: plantedRemoves.exitCode, loaded: plantedRemoves.loaded },
      plantedSplice: { exitCode: plantedSplice.exitCode, loaded: plantedSplice.loaded },
      plantedEntry: {
        exitCode: plantedEntry.exitCode,
        compiled: plantedEntry.output.includes("The file compiled"),
        loaded: plantedEntry.loaded,
        helperWritten,
      },
      plantedCoverage: { exitCode: plantedCoverage.exitCode, loaded: plantedCoverage.loaded },
      injected,
    },
    null,
    2,
  ),
);
