import { exportCheckpoint } from "../runtime/checkpointIO.js";
import { memoryHost } from "../host/memoryHost.js";
import { execFile } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

const execFileAsync = promisify(execFile);
const CLI = path.resolve("dist/scripts/agency.js");

const SOURCE = `import { args } from "std::system"

let status = "old"

node main(name: string = "before") {
  let mood = "sad"
  const id = checkpoint()
  print("CHECKPOINT_BEGIN")
  printJSON(getCheckpoint(id))
  print("CHECKPOINT_END")
  const argv = args()
  print("VALUES:" + mood + ":" + name + ":" + status + ":" + argv[0])
}
`;

// The agent's own save and resume of a session.
const LOCKED_SESSION_SOURCE = `import { newSessionRecord, resumeSession } from "../dist/lib/agents/agency-agent/lib/resume.agency"
import { SessionRecord, saveSession } from "../dist/lib/agents/agency-agent/lib/sessions.agency"

def sessionRecord(): SessionRecord {
  const record = newSessionRecord("test")
  record.id = "locked"
  return record
}

node save() {
  const saved = saveSession(sessionRecord(), getCheckpoint(checkpoint()))
  print("SAVED:\${isSuccess(saved)}")
}

node resume() {
  resumeSession(sessionRecord())
  print("AFTER_RESUME")
}
`;

const REINTERRUPT_SOURCE = `effect test::gate { label: string }

node main() {
  const id = checkpoint()
  print("CHECKPOINT_BEGIN")
  printJSON(getCheckpoint(id))
  print("CHECKPOINT_END")
  interrupt test::gate("pause", { label: "again" })
  print("AFTER_GATE")
}
`;

// One list under two local names, and a global's list under a local name.
const SHARED_LIST_SOURCE = `let shopping: string[] = []

node main() {
  const list: string[] = []
  const sameList = list
  const local = shopping
  const id = checkpoint()
  print("CHECKPOINT_BEGIN")
  printJSON(getCheckpoint(id))
  print("CHECKPOINT_END")
  sameList.push("milk")
  local.push("eggs")
  print("LISTS:\${list.length}:\${shopping.length}")
}
`;

const FUNCTION_SOURCE = `def greet(name: string): string {
  const id = checkpoint()
  print("CHECKPOINT_BEGIN")
  printJSON(getCheckpoint(id))
  print("CHECKPOINT_END")
  return name
}

node main() {
  const greeting = greet("before")
  print("FUNCTION_VALUE:" + greeting)
}
`;

const NESTED_FUNCTION_SOURCE = `def inner(name: string): string {
  const id = checkpoint()
  print("CHECKPOINT_BEGIN")
  printJSON(getCheckpoint(id))
  print("CHECKPOINT_END")
  return name
}

def outer(name: string): string {
  return inner("inner-before")
}

node main() {
  const greeting = outer("outer-before")
  print("NESTED_FUNCTION_VALUE:" + greeting)
}
`;

const CHECKED_FUNCTION_SOURCE = `def plan(spec: { type: "daily" }!): Result<string> {
  const id = checkpoint()
  print("CHECKPOINT_BEGIN")
  printJSON(getCheckpoint(id))
  print("CHECKPOINT_END")
  print("CHECKED_SPEC:" + JSON.stringify(spec))
  return success("planned")
}

node main() {
  const planned = plan({ type: "daily" })
  if (isFailure(planned)) {
    print("CHECKED_FAILURE:" + planned.error)
  } else {
    print("CHECKED_VALUE:" + planned.value)
  }
}
`;

function checkpointFrom(output: string): string {
  const match = output.match(/CHECKPOINT_BEGIN\s*([\s\S]*?)\s*CHECKPOINT_END/);
  expect(match).not.toBeNull();
  return match![1];
}

type LoggedEvent = { trace_id: string; span_id: string | null; data: { type: string } };
function eventsIn(file: string): LoggedEvent[] {
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as LoggedEvent);
}

/** Every distinct trace id in a statelog file, in order of first appearance. */
function traceIdsIn(file: string): string[] {
  const seen: string[] = [];
  for (const event of eventsIn(file)) {
    if (!seen.includes(event.trace_id)) {
      seen.push(event.trace_id);
    }
  }
  return seen;
}

function removeTemp(dir: string): void {
  const root = realpathSync(process.cwd());
  const resolved = realpathSync(dir);
  if (
    path.dirname(resolved) === root &&
    path.basename(resolved).startsWith(".agency-resume-spawn-")
  ) {
    rmSync(resolved, { recursive: true, force: true });
  }
}

async function invoke(dir: string, args: string[], env?: NodeJS.ProcessEnv) {
  try {
    const result = await execFileAsync(process.execPath, [CLI, ...args], {
      cwd: dir,
      timeout: 60_000,
      env: { ...process.env, ...env },
    });
    return { ...result, code: 0 };
  } catch (error: any) {
    return { stdout: error.stdout ?? "", stderr: error.stderr ?? "", code: error.code ?? 1 };
  }
}

describe.skipIf(!existsSync(CLI))("agency resume (end-to-end)", () => {
  it("resumes encrypted state in a child and refuses trace files before truncating or appending", async () => {
    const dir = mkdtempSync(path.join(process.cwd(), ".agency-resume-spawn-"));
    try {
      const env = { AGENCY_CHECKPOINT_ENCRYPTION_KEY: "ab".repeat(32) };
      writeFileSync(path.join(dir, "agent.agency"), SOURCE);
      const fresh = await invoke(dir, ["run", "agent.agency"], env);
      expect(fresh.code, fresh.stderr).toBe(0);
      const checkpoint = JSON.parse(checkpointFrom(fresh.stdout));
      const saved = await exportCheckpoint(checkpoint, memoryHost({ variables: env }).settings);
      const filename = path.join(dir, "checkpoint.json");
      writeFileSync(filename, JSON.stringify(saved));
      const resume = ["resume", "checkpoint.json", "agent.agency"];
      const resumed = await invoke(dir, resume, env);
      expect(resumed.code, resumed.stderr).toBe(0);
      expect(resumed.stdout).toContain("VALUES:sad:before:old");
      const trace = path.join(dir, "existing.trace");
      writeFileSync(trace, "sentinel");
      const traced = ["--trace-file", trace];
      for (const args of [
        ["run", ...traced, "agent.agency"],
        [...resume, ...traced],
      ]) {
        const refused = await invoke(dir, args, env);
        expect(refused.code, args[0]).not.toBe(0);
        expect(refused.stderr).toContain("encrypted traces");
        expect(readFileSync(trace, "utf8")).toBe("sentinel");
      }
      writeFileSync(filename, JSON.stringify(checkpoint));
      const forced = await invoke(dir, [...resume, "--force"], env);
      expect(forced.code).not.toBe(0);
      expect(forced.stderr).toContain("Plaintext");
    } finally {
      removeTemp(dir);
    }
  }, 120_000);

  it("exits with the reason when an agent session is locked", async () => {
    const dir = mkdtempSync(path.join(process.cwd(), ".agency-resume-spawn-"));
    try {
      writeFileSync(path.join(dir, "session.agency"), LOCKED_SESSION_SOURCE);
      const name = "AGENCY_CHECKPOINT_ENCRYPTION_KEY";
      const home = { AGENCY_HOME: dir, AGENCY_AGENT_HOME: dir };
      const key = { ...home, [name]: "ab".repeat(32) };
      const saved = await invoke(dir, ["run", "session.agency:save"], key);
      expect(saved.stdout, saved.stderr).toContain("SAVED:true");

      const locked = await invoke(dir, ["run", "session.agency:resume"], {
        ...home,
        [name]: undefined,
      });
      expect(locked.code).toBe(1);
      expect(locked.stdout).toContain(`Set ${name} to decrypt it`);
      expect(locked.stdout).not.toContain("AFTER_RESUME");
      expect(locked.stderr).not.toContain("    at ");

      const wrong = { ...home, [name]: "cd".repeat(32) };
      const refused = await invoke(dir, ["run", "session.agency:resume"], wrong);
      expect(refused.code).toBe(1);
      expect(refused.stdout).toContain("Unable to decrypt checkpoint");
    } finally {
      removeTemp(dir);
    }
  }, 120_000);

  it("resumes with all override buckets, program argv, and a complete trace", async () => {
    const dir = mkdtempSync(path.join(process.cwd(), ".agency-resume-spawn-"));
    try {
      writeFileSync(path.join(dir, "agent.agency"), SOURCE);
      const fresh = await invoke(dir, ["run", "--trace-file", "resume.trace", "agent.agency"]);
      expect(fresh.code, fresh.stderr).toBe(0);
      writeFileSync(path.join(dir, "checkpoint.json"), checkpointFrom(fresh.stdout));
      rmSync(path.join(dir, "resume.trace"));

      const resumed = await invoke(dir, [
        "resume",
        "checkpoint.json",
        "agent.agency",
        "--local-var",
        "mood=happy",
        "--arg",
        'name="Ada"',
        "--global-var",
        'status="ready"',
        "--program-arg",
        "hello",
        "--trace-file",
        "resume.trace",
      ]);

      expect(resumed.code, resumed.stderr).toBe(0);
      expect(resumed.stdout).toContain("VALUES:happy:Ada:ready:hello");
      const trace = readFileSync(path.join(dir, "resume.trace"), "utf8");
      expect(trace).toMatch(/"type":"header"/);
      expect(trace).toMatch(/"type":"footer"/);
    } finally {
      removeTemp(dir);
    }
  }, 120_000);

  it("applies --edit to the checkpoint, and refuses a malformed one before the child starts", async () => {
    const dir = mkdtempSync(path.join(process.cwd(), ".agency-resume-spawn-"));
    try {
      writeFileSync(path.join(dir, "agent.agency"), SOURCE);
      const fresh = await invoke(dir, ["run", "agent.agency"]);
      expect(fresh.code, fresh.stderr).toBe(0);
      writeFileSync(path.join(dir, "checkpoint.json"), checkpointFrom(fresh.stdout));
      writeFileSync(
        path.join(dir, "edits.json"),
        JSON.stringify([{ op: "setGlobal", name: "status", value: "edited" }]),
      );

      const resumed = await invoke(dir, [
        "resume",
        "checkpoint.json",
        "agent.agency",
        "--edit",
        '{"op":"setLocal","name":"mood","value":"glad"}',
        "--edits",
        "edits.json",
        "--program-arg",
        "hi",
      ]);
      expect(resumed.code, resumed.stderr).toBe(0);
      expect(resumed.stdout).toContain("VALUES:glad:before:edited:hi");

      const refused = await invoke(dir, [
        "resume",
        "checkpoint.json",
        "agent.agency",
        "--edit",
        '{"op":"bogus"}',
      ]);
      expect(refused.code).toBe(2);
      expect(refused.stderr).toContain("--edit is not an edit");
    } finally {
      removeTemp(dir);
    }
  }, 120_000);

  it("surfaces another interrupt, or handles it with the resumed root policy", async () => {
    const dir = mkdtempSync(path.join(process.cwd(), ".agency-resume-spawn-"));
    try {
      writeFileSync(path.join(dir, "agent.agency"), REINTERRUPT_SOURCE);
      const fresh = await invoke(dir, ["run", "agent.agency"]);
      expect(fresh.code).not.toBe(0);
      writeFileSync(path.join(dir, "checkpoint.json"), checkpointFrom(fresh.stdout));

      const unhandled = await invoke(dir, ["resume", "checkpoint.json", "agent.agency"]);
      expect(unhandled.code).not.toBe(0);
      expect(unhandled.stderr).toMatch(/was not handled/i);

      const approved = await invoke(dir, [
        "resume",
        "checkpoint.json",
        "agent.agency",
        "--approve",
        "test::gate",
      ]);
      expect(approved.code, approved.stderr).toBe(0);
      expect(approved.stdout).toContain("AFTER_GATE");
    } finally {
      removeTemp(dir);
    }
  }, 120_000);

  it("keeps one object under two names when the resume is a new process", async () => {
    const dir = mkdtempSync(path.join(process.cwd(), ".agency-resume-spawn-"));
    try {
      writeFileSync(path.join(dir, "agent.agency"), SHARED_LIST_SOURCE);
      const fresh = await invoke(dir, ["run", "agent.agency"]);
      expect(fresh.code, fresh.stderr).toBe(0);
      writeFileSync(path.join(dir, "checkpoint.json"), checkpointFrom(fresh.stdout));

      const resumed = await invoke(dir, ["resume", "checkpoint.json", "agent.agency"]);
      expect(resumed.code, resumed.stderr).toBe(0);
      expect(resumed.stdout).toContain("LISTS:1:1");
    } finally {
      removeTemp(dir);
    }
  }, 120_000);

  it("applies an argument override to a paused function", async () => {
    const dir = mkdtempSync(path.join(process.cwd(), ".agency-resume-spawn-"));
    try {
      writeFileSync(path.join(dir, "agent.agency"), FUNCTION_SOURCE);
      const fresh = await invoke(dir, ["run", "agent.agency"]);
      expect(fresh.code, fresh.stderr).toBe(0);
      writeFileSync(path.join(dir, "checkpoint.json"), checkpointFrom(fresh.stdout));

      const resumed = await invoke(dir, [
        "resume",
        "checkpoint.json",
        "agent.agency",
        "--arg",
        'name="after"',
      ]);

      expect(resumed.code, resumed.stderr).toBe(0);
      expect(resumed.stdout).toContain("FUNCTION_VALUE:after");
    } finally {
      removeTemp(dir);
    }
  }, 120_000);

  it("applies an argument override to the deepest paused function", async () => {
    const dir = mkdtempSync(path.join(process.cwd(), ".agency-resume-spawn-"));
    try {
      writeFileSync(path.join(dir, "agent.agency"), NESTED_FUNCTION_SOURCE);
      const fresh = await invoke(dir, ["run", "agent.agency"]);
      expect(fresh.code, fresh.stderr).toBe(0);
      writeFileSync(path.join(dir, "checkpoint.json"), checkpointFrom(fresh.stdout));

      const resumed = await invoke(dir, [
        "resume",
        "checkpoint.json",
        "agent.agency",
        "--arg",
        'name="after"',
      ]);

      expect(resumed.code, resumed.stderr).toBe(0);
      expect(resumed.stdout).toContain("NESTED_FUNCTION_VALUE:after");
    } finally {
      removeTemp(dir);
    }
  }, 120_000);

  it("applies an overridden bang argument as given, without checking it (#1198)", async () => {
    const dir = mkdtempSync(path.join(process.cwd(), ".agency-resume-spawn-"));
    try {
      writeFileSync(path.join(dir, "agent.agency"), CHECKED_FUNCTION_SOURCE);
      const fresh = await invoke(dir, ["run", "agent.agency"]);
      expect(fresh.code, fresh.stderr).toBe(0);
      writeFileSync(path.join(dir, "checkpoint.json"), checkpointFrom(fresh.stdout));

      const valid = await invoke(dir, [
        "resume",
        "checkpoint.json",
        "agent.agency",
        "--arg",
        'spec={"type":"daily","extra":1}',
      ]);
      expect(valid.code, valid.stderr).toBe(0);
      expect(valid.stdout).toContain("CHECKED_VALUE:planned");
      // The check did not run again: the key zod would drop is still there.
      expect(valid.stdout).toContain('CHECKED_SPEC:{"type":"daily","extra":1}');

      const invalid = await invoke(dir, [
        "resume",
        "checkpoint.json",
        "agent.agency",
        "--arg",
        'spec="nope"',
      ]);
      expect(invalid.code, invalid.stderr).toBe(0);
      expect(invalid.stdout).toContain('CHECKED_SPEC:"nope"');
      expect(invalid.stdout).toContain("CHECKED_VALUE:planned");
    } finally {
      removeTemp(dir);
    }
  }, 120_000);

  it("requires force to resume a checkpoint with an invalid signature", async () => {
    const dir = mkdtempSync(path.join(process.cwd(), ".agency-resume-spawn-"));
    const env = { AGENCY_CHECKPOINT_KEY: "a".repeat(32) };
    try {
      writeFileSync(path.join(dir, "agent.agency"), SOURCE);
      const fresh = await invoke(dir, ["run", "agent.agency"], env);
      expect(fresh.code, fresh.stderr).toBe(0);
      const checkpoint = JSON.parse(checkpointFrom(fresh.stdout));
      checkpoint.stack.stack.at(-1).locals.mood = "forced";
      writeFileSync(path.join(dir, "checkpoint.json"), JSON.stringify(checkpoint));

      const refused = await invoke(dir, ["resume", "checkpoint.json", "agent.agency"], env);
      expect(refused.code).not.toBe(0);
      expect(refused.stderr).toMatch(/checksum verification/i);

      const forced = await invoke(
        dir,
        ["resume", "checkpoint.json", "agent.agency", "--force"],
        env,
      );
      expect(forced.code, forced.stderr).toBe(0);
      expect(forced.stdout).toContain("VALUES:forced:before:old:null");
    } finally {
      removeTemp(dir);
    }
  }, 120_000);

  it("keeps capture output under the capture trace id", async () => {
    const dir = mkdtempSync(path.join(process.cwd(), ".agency-resume-spawn-"));
    try {
      writeFileSync(path.join(dir, "agent.agency"), SOURCE);
      const fresh = await invoke(dir, ["run", "agent.agency"]);
      expect(fresh.code, fresh.stderr).toBe(0);
      writeFileSync(path.join(dir, "checkpoint.json"), checkpointFrom(fresh.stdout));

      const resumed = await invoke(dir, [
        "resume",
        "checkpoint.json",
        "agent.agency",
        "--capture-workdir",
        "captures",
      ]);

      expect(resumed.code, resumed.stderr).toBe(0);
      const match = resumed.stdout.match(/Captured trace ([^ ]+) into (.+)\n?/);
      expect(match).not.toBeNull();
      expect(readdirSync(path.join(dir, "captures"))).toEqual([match![1]]);
      expect(path.basename(match![2].trim())).toBe(match![1]);
    } finally {
      removeTemp(dir);
    }
  }, 120_000);

  it("logs the resumed run into the paused run's statelog trace", async () => {
    const dir = mkdtempSync(path.join(process.cwd(), ".agency-resume-spawn-"));
    try {
      writeFileSync(path.join(dir, "agent.agency"), SOURCE);
      writeFileSync(
        path.join(dir, "agency.json"),
        JSON.stringify({ observability: true, log: { logFile: "statelog.jsonl" } }),
      );
      const fresh = await invoke(dir, ["run", "agent.agency"]);
      expect(fresh.code, fresh.stderr).toBe(0);
      writeFileSync(path.join(dir, "checkpoint.json"), checkpointFrom(fresh.stdout));
      const freshTraces = traceIdsIn(path.join(dir, "statelog.jsonl"));
      expect(freshTraces).toHaveLength(1);

      const resumed = await invoke(dir, ["resume", "checkpoint.json", "agent.agency"]);
      expect(resumed.code, resumed.stderr).toBe(0);
      expect(traceIdsIn(path.join(dir, "statelog.jsonl"))).toEqual(freshTraces);
      // The restore is logged inside the resumed run's span.
      const restored = eventsIn(path.join(dir, "statelog.jsonl")).filter(
        (event) => event.data.type === "checkpointRestored",
      );
      expect(restored).toHaveLength(1);
      expect(restored[0].span_id).toEqual(expect.any(String));

      // A checkpoint file is not used up by a resume. Resuming it again
      // joins the same trace: two attempts, one story.
      const again = await invoke(dir, ["resume", "checkpoint.json", "agent.agency"]);
      expect(again.code, again.stderr).toBe(0);
      expect(traceIdsIn(path.join(dir, "statelog.jsonl"))).toEqual(freshTraces);
      expect(
        eventsIn(path.join(dir, "statelog.jsonl")).filter(
          (event) => event.data.type === "agentStart",
        ),
      ).toHaveLength(3);

      // A harness that names the trace itself still wins.
      const named = await invoke(dir, ["resume", "checkpoint.json", "agent.agency"], {
        AGENCY_TRACE_ID: "harness-trace",
      });
      expect(named.code, named.stderr).toBe(0);
      expect(traceIdsIn(path.join(dir, "statelog.jsonl"))).toEqual([
        ...freshTraces,
        "harness-trace",
      ]);
    } finally {
      removeTemp(dir);
    }
  }, 120_000);

  it("preserves --agency-only compilation refusal", async () => {
    const dir = mkdtempSync(path.join(process.cwd(), ".agency-resume-spawn-"));
    try {
      writeFileSync(path.join(dir, "checkpoint.json"), "{}");
      writeFileSync(path.join(dir, "helper.js"), "export const value = 1;\n");
      writeFileSync(
        path.join(dir, "agent.agency"),
        'import { value } from "./helper.js"\nnode main() { return value }\n',
      );

      const result = await invoke(dir, [
        "resume",
        "checkpoint.json",
        "agent.agency",
        "--agency-only",
      ]);

      expect(result.code).not.toBe(0);
      expect(result.stderr).toMatch(/agency-only compile refused/i);
    } finally {
      removeTemp(dir);
    }
  }, 120_000);

  it("refuses a checkpoint after the Agency source changes", async () => {
    const dir = mkdtempSync(path.join(process.cwd(), ".agency-resume-spawn-"));
    try {
      writeFileSync(path.join(dir, "agent.agency"), SOURCE);
      const fresh = await invoke(dir, ["run", "agent.agency"]);
      expect(fresh.code, fresh.stderr).toBe(0);
      writeFileSync(path.join(dir, "checkpoint.json"), checkpointFrom(fresh.stdout));
      writeFileSync(path.join(dir, "agent.agency"), SOURCE.replace("VALUES:", "CHANGED:"));

      const resumed = await invoke(dir, ["resume", "checkpoint.json", "agent.agency"]);

      expect(resumed.code).not.toBe(0);
      expect(resumed.stderr).toMatch(/code .* has changed/i);
    } finally {
      removeTemp(dir);
    }
  }, 120_000);

  it("refuses changed Agency source in agency-only mode", async () => {
    const dir = mkdtempSync(path.join(process.cwd(), ".agency-resume-spawn-"));
    try {
      writeFileSync(path.join(dir, "agent.agency"), SOURCE);
      const fresh = await invoke(dir, ["run", "--agency-only", "agent.agency"]);
      expect(fresh.code, fresh.stderr).toBe(0);
      writeFileSync(path.join(dir, "checkpoint.json"), checkpointFrom(fresh.stdout));

      const unchanged = await invoke(dir, [
        "resume",
        "checkpoint.json",
        "agent.agency",
        "--agency-only",
      ]);
      expect(unchanged.code, unchanged.stderr).toBe(0);

      writeFileSync(path.join(dir, "agent.agency"), SOURCE.replace("VALUES:", "CHANGED:"));

      const resumed = await invoke(dir, [
        "resume",
        "checkpoint.json",
        "agent.agency",
        "--agency-only",
      ]);

      expect(resumed.code).not.toBe(0);
      expect(resumed.stderr).toMatch(/code .* has changed/i);
    } finally {
      removeTemp(dir);
    }
  }, 120_000);
});
