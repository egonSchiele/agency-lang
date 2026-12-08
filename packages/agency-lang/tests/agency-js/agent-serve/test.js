// `agency agent --listen`: another agent on the machine connects with the
// key from the registry and asks a question. A new agent answers it, under
// the built-in `recommended` policy whatever the user's own policy says,
// and nothing is printed in the serving session's terminal.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const home = mkdtempSync(path.join(os.tmpdir(), "agent-serve-home-"));
const agencyHome = mkdtempSync(path.join(os.tmpdir(), "agent-serve-agency-"));
// Where the answering agent's model tries to write: the scratch folder of
// the serving session. The built-in `recommended` policy approves writes
// there, so this is the write most likely to get through.
const project = path.join(home, "scratch", "session-1");
mkdirSync(project, { recursive: true });
// The user's own policy approves every write. The answering agent must not
// run under it.
writeFileSync(
  path.join(home, "policy.json"),
  JSON.stringify({ "std::write": [{ action: "approve" }] }),
);
writeFileSync(path.join(home, "settings.json"), JSON.stringify({ search: { backend: "hosted" } }));

const ran = spawnSync(process.execPath, ["./stage.js"], {
  input: "",
  encoding: "utf8",
  env: {
    ...process.env,
    AGENCY_AGENT_HOME: home,
    AGENCY_HOME: agencyHome,
    ANTHROPIC_API_KEY: "test-key",
    SERVE_PROJECT: project,
    NO_COLOR: "1",
  },
  timeout: 90_000,
});

const found = /RESULT=(.*)/.exec(ran.stderr)?.[1];
const result = found ? JSON.parse(found) : { failed: ran.stderr.slice(-2000) };
const serving = path.join(agencyHome, "agents");
const entriesLeft = existsSync(serving)
  ? readdirSync(serving).filter((file) => file.endsWith(".json"))
  : [];

writeFileSync(
  "__result.json",
  JSON.stringify(
    {
      ...result,
      names: (result.names ?? []).map((name) => name.replace(/^agent-serve$/, "<folder>")),
      printedInTheSession: ran.stdout,
      noteWritten: existsSync(path.join(project, "note.txt")),
      // An answering run makes no scratch folder of its own.
      scratchFolders: readdirSync(path.join(home, "scratch")),
      entriesLeftAfterExit: entriesLeft,
    },
    null,
    2,
  ),
);
