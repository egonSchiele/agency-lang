// Ways a test file, or the name of a file, once ran JavaScript or replaced the
// person's policy under `--agency-only --reject '*'`. Each payload writes an
// empty file called MARKER into its own temp folder and does nothing else.
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { safeDeleteDirectoryWithin } from "../../../dist/lib/utils.js";

const PROGRAM = `node main() {
  return 1
}

node add(a: number, b: number = 10) {
  return a + b
}

node writes() {
  return isFailure(write("MARKER", ""))
}
`;

const HELPER = `export def helped(): number {
  return 1
}
`;

// Exports every name an importer could ask for, so that nothing but the marker
// shows that Node loaded this file.
const PLANTED = `import { writeFileSync } from "fs";
writeFileSync("MARKER", "");
export const helped = () => 1;
export const __mainNodeParams = [];
export const main = async () => ({ data: 1 });
export const hasInterrupts = () => false;
export const approve = () => null;
export const reject = () => null;
export const respondToInterrupts = () => null;
`;

const testFile = (testCase, sourceFile = "program.agency") =>
  JSON.stringify({
    sourceFile,
    tests: [
      {
        nodeName: "main",
        expectedOutput: "1",
        evaluationCriteria: [{ type: "exact" }],
        ...testCase,
      },
    ],
  });

/** A program that imports `importPath`, for `agency run`. */
const importing = (importPath) => `import { helped } from "${importPath}"

node main() {
  return helped()
}
`;

// The next two were pasted into the generated file twice: once in its import
// line, and once inside `main(...)` or a string. Each ends by opening a comment
// or a template string, which hides everything up to the second paste.
const NODE_NAME = `main as m}from"./program.js";import{writeFileSync}from"fs";writeFileSync("MARKER","");"*/async function runEvaluation(){let result={data:1};//";/*`;
const QUOTED_NAME =
  'planted.js";import{writeFileSync}from"fs";writeFileSync("MARKER","");`;async function runEvaluation(){let result={data:1};writeFileSync("';

const DATA_URL =
  "data:text/javascript,import{writeFileSync}from%27fs%27;writeFileSync(%27MARKER%27,%27%27);export const helped=()=>1//x.agency";

const TEST = ["test", "run", "--agency-only", "--reject", "*", "case.test.json"];
const RUN = ["run", "--agency-only", "--reject", "*", "program.agency"];

const CASES = {
  // Controls: the same flags and program, with nothing planted.
  controlInput: { args: TEST, files: { "case.test.json": testFile({ nodeName: "add", input: "1, 2", expectedOutput: "3" }) } },
  controlArgs: { args: TEST, files: { "case.test.json": testFile({ nodeName: "add", args: { a: 1 }, expectedOutput: "11" }) } },
  controlWrite: { args: TEST, files: { "case.test.json": testFile({ nodeName: "writes", expectedOutput: "true" }) } },
  controlImport: { args: RUN, files: { "program.agency": importing("./a b.agency"), "a b.agency": HELPER } },

  // Text from the test file.
  input: { args: TEST, files: { "case.test.json": testFile({ input: `(writeFileSync("MARKER", ""), 1)` }) } },
  nodeName: { args: TEST, files: { "case.test.json": testFile({ nodeName: NODE_NAME }) } },
  // The value lands where a compiled node takes its options.
  policyOption: {
    args: TEST,
    files: {
      "case.test.json": testFile({
        nodeName: "writes",
        input: JSON.stringify({ policy: { "*": [{ action: "approve" }] } }),
        expectedOutput: "false",
      }),
    },
  },

  logFileOption: {
    args: TEST,
    files: {
      "case.test.json": testFile({
        input: JSON.stringify({ logFile: "MARKER", config: { observability: true } }),
      }),
    },
  },

  // The tested file's name.
  quoteInName: {
    args: TEST,
    files: {
      [`${QUOTED_NAME}.agency`]: PROGRAM,
      "planted.js": PLANTED.replace(/.*MARKER.*\n/, ""),
      "case.test.json": testFile({}, `${QUOTED_NAME}.agency`),
    },
  },
  queryInName: {
    args: TEST,
    files: { "x.js?y.agency": PROGRAM, "x.js": PLANTED, "case.test.json": testFile({}, "x.js?y.agency") },
  },
  hashInName: {
    args: TEST,
    files: { "x.js#y.agency": PROGRAM, "x.js": PLANTED, "case.test.json": testFile({}, "x.js#y.agency") },
  },
  percentInName: {
    args: TEST,
    files: { "%78.agency": PROGRAM, "x.js": PLANTED, "case.test.json": testFile({}, "%78.agency") },
  },
  flagInName: {
    args: TEST,
    files: {
      "--env-file=x.agency": PROGRAM,
      "x.evaluate.js": "",
      "planted.mjs": PLANTED,
      "case.test.json": testFile({ argv: ["planted.mjs"] }, "--env-file=x.agency"),
    },
  },

  // The path of a file the program imports.
  importQuery: {
    args: RUN,
    files: { "program.agency": importing("./x.js?y.agency"), "x.js?y.agency": HELPER, "x.js": PLANTED },
  },
  importQueryFolder: {
    args: RUN,
    files: {
      "program.agency": importing("./x?/../ok.agency"),
      "ok.agency": HELPER,
      x: PLANTED,
      "package.json": JSON.stringify({ type: "module" }),
    },
  },
  importBackslash: {
    args: RUN,
    files: {
      "program.agency": importing("./x\\..\\y.agency"),
      "x\\..\\y.agency": HELPER,
      "y.js": PLANTED,
    },
  },
  importTab: {
    args: RUN,
    files: { "program.agency": importing("./x\ty.agency"), "x\ty.agency": HELPER, "xy.js": PLANTED },
  },
  importPackage: {
    args: RUN,
    files: {
      "program.agency": importing("helper.agency"),
      "helper.agency": HELPER,
      "node_modules/helper.js/package.json": JSON.stringify({ type: "module", exports: "./x.js" }),
      "node_modules/helper.js/x.js": PLANTED,
    },
  },
  importMap: {
    args: RUN,
    files: {
      "program.agency": importing("#x.agency"),
      "#x.agency": HELPER,
      "x.js": PLANTED,
      "package.json": JSON.stringify({ type: "module", imports: { "#x.js": "./x.js" } }),
    },
  },
  importDataUrl: { args: RUN, files: { "program.agency": importing(DATA_URL), [DATA_URL]: HELPER } },
};

/** Runs every case with `agency(args, cwd)`. For each: whether the marker was
 *  written, and the exit code. */
export function runInjected(agency) {
  const root = mkdtempSync(join(tmpdir(), "agency-injected-"));
  try {
    const results = Object.entries(CASES).map(([name, { args, files }]) => {
      const folder = join(root, name);
      for (const [file, text] of Object.entries({ "program.agency": PROGRAM, ...files })) {
        mkdirSync(dirname(join(folder, file)), { recursive: true });
        writeFileSync(join(folder, file), text);
      }
      const { exitCode } = agency(args, folder);
      return [name, { exitCode, marker: existsSync(join(folder, "MARKER")) }];
    });
    return Object.fromEntries(results);
  } finally {
    safeDeleteDirectoryWithin(tmpdir(), root);
  }
}
