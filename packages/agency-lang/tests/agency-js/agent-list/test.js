// std::connect's list functions against a program served with `listen`:
// listAgents, connectByName, chat, and askAgent across a restart, a
// refused connection, and an unreachable one. stage.js runs in a
// temporary agency home, so nothing touches ~/.agency.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const agencyHome = mkdtempSync(path.join(os.tmpdir(), "agent-list-agency-"));

const ran = spawnSync(process.execPath, ["./stage.js"], {
  input: "",
  encoding: "utf8",
  env: { ...process.env, AGENCY_HOME: agencyHome, NO_COLOR: "1" },
  timeout: 90_000,
});
rmSync(agencyHome, { recursive: true, force: true });

// The ports are picked by the system.
const found = /RESULT=(.*)/.exec(ran.stderr)?.[1]?.replace(/127\.0\.0\.1:\d+/g, "127.0.0.1:<port>");
const result = found ? JSON.parse(found) : { failed: ran.stderr.slice(-2000) };

writeFileSync("__result.json", JSON.stringify(result, null, 2));
