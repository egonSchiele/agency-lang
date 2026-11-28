import { execFileSync } from "child_process";
import { existsSync, mkdtempSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { fileURLToPath } from "url";
import { safeDeleteDirectoryWithin } from "../../../dist/lib/utils.js";

const program = fileURLToPath(new URL("./program.mjs", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "host-log-file-"));

// Runs program.mjs with `overrides` as the host's AGENCY_CONFIG_OVERRIDES,
// or with none. Gives the event counts the program saw in `counted`.
function run({ overrides, named, counted, mode }) {
  const env = { ...process.env };
  delete env.AGENCY_CONFIG_OVERRIDES;
  if (overrides !== undefined) {
    env.AGENCY_CONFIG_OVERRIDES = JSON.stringify(overrides);
  }
  const args = mode === undefined ? [named, counted] : [named, counted, mode];
  const out = execFileSync(process.execPath, [program, ...args], {
    env,
    encoding: "utf-8",
  });
  return JSON.parse(out);
}

let result;
try {
  const hostFile = join(dir, "host.jsonl");
  const programFile = join(dir, "program.jsonl");
  const withHost = run({
    overrides: { observability: true, log: { logFile: hostFile } },
    named: programFile,
    counted: hostFile,
  });

  const aloneFile = join(dir, "alone.jsonl");
  const alone = run({ named: aloneFile, counted: aloneFile });

  const configFile = join(dir, "host-config.jsonl");
  const fromHostConfig = run({ named: configFile, counted: configFile, mode: "--host-config" });

  result = {
    theHostFileGotTheStartAndTheResume:
      withHost.afterStart > 0 && withHost.afterResume > withHost.afterStart,
    theProgramFileWasNotWritten: !existsSync(programFile),
    withoutAHostOverrideTheProgramFileGetsTheEvents:
      alone.afterStart > 0 && alone.afterResume > alone.afterStart,
    aHostConfigNamesTheLogFileForTheStartAndTheResume:
      fromHostConfig.afterStart > 0 && fromHostConfig.afterResume > fromHostConfig.afterStart,
  };
} finally {
  safeDeleteDirectoryWithin(tmpdir(), dir);
}

writeFileSync("__result.json", JSON.stringify(result, null, 2));
