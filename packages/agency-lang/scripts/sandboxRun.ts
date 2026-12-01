// Runs a command inside the shell sandbox for a folder, the way the sandboxed
// shell host will. Usage:
//   node dist/scripts/sandboxRun.js <folder> -- <command...>   (after `make`)
// Exits with the command's code, or 2 when the folder cannot be sandboxed.

import { spawnSync } from "child_process";
import { constants } from "os";
import { definedVariables, sandboxedEnvironment } from "../lib/host/node/nodeSubprocess.js";
import { sandboxedTarget } from "../lib/host/node/seatbelt.js";
import { shellSandboxHere } from "../lib/host/node/shellSandbox.js";

const USAGE = "usage: sandboxRun.ts <folder> -- <command...>";

function main(argv: string[]): number {
  const separator = argv.indexOf("--");
  if (separator !== 1 || argv.length < 3) {
    console.error(USAGE);
    return 2;
  }
  const folder = argv[0];
  const [file, ...args] = argv.slice(separator + 1);
  const sandbox = shellSandboxHere(folder);
  if (sandbox === null) {
    console.error(
      `No sandbox for ${folder}: it does not exist, or it is, or holds, the home folder.`,
    );
    return 2;
  }
  const target = sandboxedTarget({ file, args }, sandbox);
  const env = sandboxedEnvironment(definedVariables(process.env), sandbox.environment);
  const result = spawnSync(target.file, target.args, { cwd: folder, env, stdio: "inherit" });
  if (result.error) {
    console.error(`Could not run ${file}: ${result.error.message}`);
    return 2;
  }
  if (result.signal !== null) {
    return 128 + constants.signals[result.signal];
  }
  return result.status ?? 1;
}

process.exit(main(process.argv.slice(2)));
