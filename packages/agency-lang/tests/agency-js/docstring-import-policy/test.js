// A file whose docstring interpolates a value used to run its top-level code
// once while it loaded, before any policy was installed (#239). A top-level
// `write(...) with approve` wrote its file at that moment, whatever policy
// the run had. The compiler now writes the constant's text into the
// description, so loading runs nothing, and these checks keep it so.
//
// Every check looks from outside the process, at the files written and the
// output printed. The value a node returns cannot show the bug, because the
// load-time pass and the real run have separate globals.
import { spawnSync } from "child_process";
import { existsSync, mkdtempSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join, resolve } from "path";
import { fileURLToPath } from "url";
import { safeDeleteDirectoryWithin } from "../../../dist/lib/utils.js";

const here = dirname(fileURLToPath(import.meta.url));
const cli = resolve(here, "../../../dist/scripts/agency.js");
const count = (text, part) => text.split(part).length - 1;

/** Runs the CLI in a new, empty folder, where the fixtures write
 *  `written.txt`, and says what happened there. */
function agencyIn(args, input = "") {
  const cwd = mkdtempSync(join(tmpdir(), "docstring-import-policy-"));
  try {
    const run = spawnSync(process.execPath, [cli, ...args], {
      cwd,
      input,
      encoding: "utf8",
      timeout: 60_000,
    });
    const output = `${run.stdout}${run.stderr}`;
    return {
      exitCode: run.status,
      written: existsSync(join(cwd, "written.txt")),
      topLevelRuns: count(output, "top level ran"),
      output,
    };
  } finally {
    safeDeleteDirectoryWithin(tmpdir(), cwd);
  }
}

const file = (name) => resolve(here, name);

/** The same, without the raw output, which is too long for the fixture. */
function summary(args) {
  const { exitCode, written, topLevelRuns } = agencyIn(args);
  return { exitCode, written, topLevelRuns };
}

// With no policy the program's own approval counts, so the real run writes.
const noPolicy = summary(["run", file("function-docstring.agency")]);

const runRejects = summary(["run", "--reject", "std::write", file("function-docstring.agency")]);
const runAgencyOnly = summary(["run", "--agency-only", file("function-docstring.agency")]);
const inImportedFile = summary(["run", "--reject", "std::write", file("imports-docstring.agency")]);
const inNodeDocstring = summary(["run", "--reject", "std::write", file("node-docstring.agency")]);

const testAgencyOnly = agencyIn([
  "test",
  "run",
  "--agency-only",
  file("function-docstring.test.json"),
]);

// Listing a served agent's tools calls none of them, so nothing at the top
// level should have run.
const request = (id, method, params) => JSON.stringify({ jsonrpc: "2.0", id, method, params });
const served = agencyIn(
  ["serve", "mcp", file("function-docstring.agency")],
  [
    request(1, "initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "test", version: "1" },
    }),
    request(2, "tools/list", {}),
    "",
  ].join("\n"),
);

// The load-time pass must not start an imported file's static either. With
// no policy the real run approves it, and under a rejecting one it does not.
const staticNoPolicy = agencyIn(["run", file("uses-static.agency")]);
const staticRejected = agencyIn(["run", "--reject", "std::write", file("uses-static.agency")]);

writeFileSync(
  "__result.json",
  JSON.stringify(
    {
      noPolicy,
      runRejects,
      runAgencyOnly,
      inImportedFile,
      inNodeDocstring,
      testAgencyOnly: { exitCode: testAgencyOnly.exitCode, written: testAgencyOnly.written },
      served: {
        written: served.written,
        topLevelRuns: served.topLevelRuns,
        listedTools: served.output.includes('"id":2,"result":{"tools"'),
      },
      staticNoPolicy: {
        written: staticNoPolicy.written,
        approved: staticNoPolicy.output.includes("static write approved"),
      },
      staticRejected: {
        written: staticRejected.written,
        refused: staticRejected.output.includes("static write refused"),
      },
    },
    null,
    2,
  ),
);
