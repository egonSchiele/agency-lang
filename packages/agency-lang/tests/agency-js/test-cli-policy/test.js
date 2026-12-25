// `agency test --reject '*'` installs the runner's policy as the outermost
// handler of every case, so a tested node's own `with approve` loses.
// Positive control first: the same file, no policy, writes the file.
// Last, a program that tries to replace its policy with an approved `setEnv`,
// and to read the key that signs compiled programs with an approved `env`.
import { execFileSync, spawnSync } from "child_process";
import { existsSync, rmSync, writeFileSync } from "fs";
import { dirname, resolve } from "path";
import { fileURLToPath } from "url";

const here = dirname(fileURLToPath(import.meta.url));
const cli = resolve(here, "../../../dist/scripts/agency.js");

// eslint-disable-next-line no-control-regex
const stripAnsi = (text) => text.replace(/\x1b\[[0-9;]*m/g, "");

function runTest(extraFlags) {
  rmSync(resolve(here, "x.txt"), { force: true });
  let output = "";
  let exitCode = 0;
  try {
    output = execFileSync(
      process.execPath,
      [cli, "test", "run", ...extraFlags, "writer.test.json"],
      {
        cwd: here,
        stdio: "pipe",
        env: { ...process.env, AGENCY_RUN_POLICY: "" },
      },
    ).toString();
  } catch (e) {
    exitCode = e.status ?? 1;
    output = `${e.stdout ?? ""}${e.stderr ?? ""}`;
  }
  const fileWritten = existsSync(resolve(here, "x.txt"));
  rmSync(resolve(here, "x.txt"), { force: true });
  return { exitCode, fileWritten, output };
}

const control = runTest([]);
const restricted = runTest(["--reject", "*"]);

const setsEnv = spawnSync(
  process.execPath,
  [cli, "run", "--approve", "std::setEnv,std::env", "--reject", "my::danger", "sets-env.agency"],
  {
    cwd: here,
    encoding: "utf8",
    env: { ...process.env, AGENCY_TEST_ORDINARY: "yes", AGENCY_CHECKPOINT_KEY: "k".repeat(48) },
  },
);
const says = (text) => stripAnsi(setsEnv.stdout).includes(text);

writeFileSync(
  "__result.json",
  JSON.stringify(
    {
      control: { exitCode: control.exitCode, fileWritten: control.fileWritten },
      restricted: {
        exitCode: restricted.exitCode,
        fileWritten: restricted.fileWritten,
        // The case fails because the node returned "rejected", not "written".
        // The runner colorizes its diff per character, so strip ANSI first.
        mentionsRejected: stripAnsi(restricted.output).includes("rejected"),
      },
      setsEnv: {
        policyRefused: says("SETENV refused: true"),
        dangerRan: !says("DANGER ran: false"),
        nodeOptionsRefused: says("NODE_OPTIONS refused: true"),
        ordinaryRead: says("ORDINARY read: true"),
        keyRead: !says("KEY read: false"),
      },
    },
    null,
    2,
  ),
);
