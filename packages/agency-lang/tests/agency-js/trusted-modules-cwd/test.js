// agency.json trusts tools/, with its compiled files in dist/tools. The
// folder elsewhere/ has a tools/ and a dist/tools of its own. The trusted
// folders must be the same ones whether the program starts here or in
// elsewhere/: the real tool runs, and the look-alike is refused for
// importing TypeScript.
import { spawnSync } from "child_process";
import { cpSync, mkdirSync, readdirSync, writeFileSync } from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { safeDeleteDirectoryWithin } from "../../../dist/lib/utils.js";

const here = path.dirname(fileURLToPath(import.meta.url));

// The runner compiled every tool module beside its source. Copy that
// output to where a host's build would put it.
const build = (from, to) => {
  mkdirSync(path.join(here, to), { recursive: true });
  const compiled = readdirSync(path.join(here, from)).filter((name) => name.endsWith(".js"));
  for (const file of compiled) {
    cpSync(path.join(here, from, file), path.join(here, to, file));
  }
};
build("tools", "dist/tools");
build("elsewhere/tools", "elsewhere/dist/tools");

const startedIn = (cwd) => {
  const run = spawnSync(process.execPath, [path.join(here, "runner.mjs")], {
    cwd,
    encoding: "utf8",
  });
  const line = (run.stdout ?? "").split("\n").find((text) => text.startsWith("RESULT "));
  if (line === undefined) {
    return { failed: `${run.stdout ?? ""}${run.stderr ?? ""}` };
  }
  return JSON.parse(line.slice("RESULT ".length));
};

try {
  writeFileSync(
    "__result.json",
    JSON.stringify(
      {
        fromProjectFolder: startedIn(here),
        fromOtherFolder: startedIn(path.join(here, "elsewhere")),
      },
      null,
      2,
    ),
  );
} finally {
  safeDeleteDirectoryWithin(here, path.join(here, "dist"));
  safeDeleteDirectoryWithin(here, path.join(here, "elsewhere", "dist"));
}
