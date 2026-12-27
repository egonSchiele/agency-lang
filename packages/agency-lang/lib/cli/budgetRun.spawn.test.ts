import { describe, it, expect } from "vitest";
import { execFileSync } from "child_process";
import { existsSync, readFileSync, writeFileSync } from "fs";
import path from "path";
import {
  ROUTE_TO_COORDINATOR,
  cliIsBuilt,
  makeTempDir,
  removeTempDir,
  runAgency,
  runAgentWithMocks,
} from "./cliSpawnTestHelpers.js";

// End-to-end: run the BUILT CLI and observe the budget-exceeded exit code
// and message.

// Sleeps far past the tiny time budget the tests set. The direction is
// jitter-safe: the EXPECTED outcome is the trip, and a slow runner only
// makes the sleep overshoot harder.
const SLEEPER = `node main() {
  sleep(2s)
  return "done"
}
`;

// The tripping work sits inside a USER guard block whose own (time) guard
// has plenty of budget. The user boundary owns only its OWN guardId, so it
// must NOT absorb the root budget's trip — the trip propagates to the
// compiled entry and exits 3. If the boundary wrongly converted it, the
// program would print GUARD_ABSORBED and exit 0.
const GUARDED_SLEEPER = `
node main() {
  const inner = guard(time: 60s) {
    sleep(2s)
    return "inner done"
  }
  if (isFailure(inner)) {
    print("GUARD_ABSORBED:\${inner.data.type}")
    return "absorbed"
  }
  return inner.value
}
`;

// The time is spent in statements, with nothing that waits, so the limit's
// timer never gets to run. The user's guard has plenty of budget, and the
// handler approves everything: neither may let the run past --max-time. Every
// loop here ends by itself after 5 seconds, so a broken limit fails the test
// and does not hang it.
const BUSY_LOOP = `
import { now } from "std::date"

def spin(): number {
  const started = now()
  let rounds = 0
  while (now() - started < 5000) {
    rounds += 1
  }
  return rounds
}

node main() {
  handle {
    const inner = guard(time: 60s) {
      return spin()
    }
    print("LOOP_ENDED")
  } with approve
}
`;

// A fork branch holds its own copy of the limit.
const BUSY_BRANCHES = `
import { now } from "std::date"

node main() {
  const rounds = fork([1, 2]) as branch {
    const started = now()
    let count = 0
    while (now() - started < 5000) {
      count += 1
    }
    return count
  }
  print("LOOP_ENDED")
}
`;

// The limit passes inside a callback. The loop after it must not run on.
const BUSY_CALLBACK = `
import { now } from "std::date"

def spin(): number {
  const started = now()
  let rounds = 0
  while (now() - started < 5000) {
    rounds += 1
  }
  return rounds
}

def quick(): string {
  return "quick"
}

node main() {
  callback("onFunctionStart") as data {
    if (data.functionName == "quick") {
      spin()
    }
  }
  quick()
  spin()
  print("LOOP_ENDED")
}
`;

// The time is spent in a child process that run() started. The child sleeps
// for 12 seconds and then returns, so a broken limit makes the run finish
// late with CHILD_ENDED instead of hanging the test.
const SLEEPING_CHILD = `
import { compile, run } from "std::agency"

node main() {
  const compiled = compile("node main() {\\n  sleep(12s)\\n  return 1\\n}")
  if (isFailure(compiled)) {
    print("COMPILE_FAILED")
    return "compile failed"
  }
  const result = run(compiled: compiled.value, node: "main", args: {}, wallClock: 30s) with approve
  print("CHILD_ENDED")
  return "done"
}
`;

// The child runs a shell command in one arm and writes the command's pid to
// a file. Its other arm waits for that file and then holds the event loop
// for 200 ms at a time, so the child reads a message from its parent only
// between stretches. The sleep lasts under three minutes, so one that is
// never signalled still ends.
const CHILD_COMMAND = "sleep 174.5";
const CHILD_COMMAND_PID_FILE = "budget-child-command.pid";
const BUSY_CHILD_WITH_COMMAND = `
import { compile, run } from "std::agency"

const CHILD = """
import { bash } from "std::shell"
import { now } from "std::date"
node main() {
  const arms = fork(["command", "busy"]) as arm {
    if (arm == "command") {
      const ran = bash("${CHILD_COMMAND} & echo $! > ${CHILD_COMMAND_PID_FILE}; wait")
      return "command ended"
    }
    const waited = bash("for i in $(seq 1 200); do [ -s ${CHILD_COMMAND_PID_FILE} ] && exit 0; sleep 0.1; done; exit 1")
    while (true) {
      const started = now()
      while (now() - started < 200) {}
      sleep(1)
    }
    return "busy ended"
  }
  return arms
}
"""

node main() {
  const compiled = compile(CHILD)
  if (isFailure(compiled)) {
    print("COMPILE_FAILED")
    return "compile failed"
  }
  handle {
    const result = run(compiled: compiled.value, node: "main", args: {}, wallClock: 50s)
    print("CHILD_ENDED")
    return "done"
  } with (e) {
    return approve()
  }
}
`;

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Whether the process ends within 10 seconds. */
async function endsSoon(pid: number): Promise<boolean> {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (!isRunning(pid)) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
}

/** The pid the child wrote, or null when the file is missing or not a pid. */
function writtenPid(pidFile: string): number | null {
  if (!existsSync(pidFile)) {
    return null;
  }
  const pid = Number(readFileSync(pidFile, "utf-8").trim());
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

/** Kill the child's command if it is still running, however the test went.
 *  Only a process whose command line is exactly this test's command is
 *  signalled. */
function stopLeftoverCommand(pidFile: string): void {
  const pid = writtenPid(pidFile);
  if (pid === null || !isRunning(pid)) {
    return;
  }
  let commandLine = "";
  try {
    commandLine = execFileSync("ps", ["-p", String(pid), "-o", "command="], {
      encoding: "utf-8",
    }).trim();
  } catch {
    // The process ended between the two checks.
    return;
  }
  if (commandLine === CHILD_COMMAND) {
    process.kill(pid);
  }
}

// A callback calls an Agency function just before each model request, as
// the agent's trace callbacks do. Time spent waiting on the model must still
// count against --max-time.
const CALLBACK_THEN_SLOW_MODEL = `
let loud = false

def isLoud(): boolean {
  return loud
}

callback("onLLMCallStart") as data {
  if (isLoud()) {
    print("starting")
  }
}

node main() {
  const r: string = llm("go")
  print(r)
}
`;

// The scripted reply takes 8 seconds and then returns, so a broken limit
// makes the run finish late instead of hanging the test.
const SLOW_REPLY_MOCKS = JSON.stringify([{ return: "done", delayMs: 8000 }]);

// The statelog event a model request the limit cut off writes. Its presence
// proves the limit tripped while the model call was out, not earlier, so a
// slow start-up cannot make these tests pass without exercising the wait.
const CANCELLED_REQUEST = '"type":"promptCancelled"';

function makeDir(fixture: string = SLEEPER): string {
  const dir = makeTempDir("budget-spawn-");
  writeFileSync(path.join(dir, "sleeper.agency"), fixture);
  return dir;
}

async function runCli(dir: string, args: string[], env: Record<string, string> = {}) {
  // Agency's flags go before the filename; everything after it is the
  // program's own command line.
  return runAgency(dir, ["run", ...args, "sleeper.agency"], env);
}

// Requires the built CLI; skip in a clean checkout (CI runs make first).
describe.skipIf(!cliIsBuilt)("root budget (end-to-end)", () => {
  it("--max-time flag trips the root guard: exit 3 + overrun message", async () => {
    const dir = makeDir();
    try {
      const r = await runCli(dir, ["--max-time", "100ms"]);
      expect(r.stderr).toMatch(/Exceeded time limit/);
      expect(r.code).toBe(3);
    } finally {
      removeTempDir(dir);
    }
  }, 90_000);

  it("a user guard() boundary does not absorb the root budget's trip", async () => {
    const dir = makeDir(GUARDED_SLEEPER);
    try {
      const r = await runCli(dir, ["--max-time", "100ms"]);
      expect(r.stdout).not.toMatch(/GUARD_ABSORBED/);
      expect(r.stderr).toMatch(/Exceeded time limit/);
      expect(r.code).toBe(3);
    } finally {
      removeTempDir(dir);
    }
  }, 90_000);

  it.each([
    ["a loop that waits on nothing, whatever a handler approves", BUSY_LOOP],
    ["the same loop in the branches of a fork", BUSY_BRANCHES],
    ["a run whose limit passes inside a callback", BUSY_CALLBACK],
  ])(
    "--max-time stops %s",
    async (_name, fixture) => {
      const dir = makeDir(fixture);
      try {
        const r = await runCli(dir, ["--max-time", "1s"]);
        expect(r.stdout).not.toMatch(/LOOP_ENDED/);
        expect(r.stderr).toMatch(/Exceeded time limit/);
        expect(r.code).toBe(3);
      } finally {
        removeTempDir(dir);
      }
    },
    90_000,
  );

  it("--max-time stops a run() child: exit 3, and the child does not run on", async () => {
    const dir = makeDir(SLEEPING_CHILD);
    try {
      const r = await runCli(dir, ["--max-time", "2s"]);
      expect(r.stdout).not.toMatch(/COMPILE_FAILED|CHILD_ENDED/);
      // The limit the flag named, as for work that is not in a child.
      expect(r.stderr).toMatch(/Exceeded time limit of 2000ms \(ran \d+ms\)/);
      expect(r.code).toBe(3);
    } finally {
      removeTempDir(dir);
    }
  }, 90_000);

  it("--max-time leaves no shell command of a busy run() child running", async () => {
    const dir = makeDir(BUSY_CHILD_WITH_COMMAND);
    const pidFile = path.join(dir, CHILD_COMMAND_PID_FILE);
    try {
      const r = await runCli(dir, ["--max-time", "8s"]);
      expect(r.stdout).not.toMatch(/COMPILE_FAILED|CHILD_ENDED/);
      expect(r.code).toBe(3);
      // The child had started its command before the limit ended the run.
      const pid = writtenPid(pidFile);
      expect(pid).not.toBeNull();
      expect(await endsSoon(pid as number)).toBe(true);
    } finally {
      stopLeftoverCommand(pidFile);
      removeTempDir(dir);
    }
  }, 90_000);

  it("--max-time counts time spent waiting on a model after a callback ran", async () => {
    const dir = makeDir(CALLBACK_THEN_SLOW_MODEL);
    try {
      const log = path.join(dir, "log.jsonl");
      const r = await runCli(dir, ["--max-time", "2s", "--log-file", log], {
        AGENCY_LLM_MOCKS: SLOW_REPLY_MOCKS,
      });
      expect(r.stderr).toMatch(/Exceeded time limit/);
      expect(r.code).toBe(3);
      expect(readFileSync(log, "utf-8")).toContain(CANCELLED_REQUEST);
    } finally {
      removeTempDir(dir);
    }
  }, 90_000);

  it("a bare unitless --max-time is a usage error (exit 2)", async () => {
    const dir = makeDir();
    try {
      const r = await runCli(dir, ["--max-time", "300"]);
      expect(r.stderr + r.stdout).toMatch(/max-time/);
      expect(r.code).toBe(2);
    } finally {
      removeTempDir(dir);
    }
  }, 90_000);

  it("an inherited AGENCY_MAX_TIME does not leak when the flag is absent", async () => {
    // The env var is an internal carrier from the CLI to its spawned
    // child, not a user-facing knob: `agency run` clears-then-sets it,
    // exactly like AGENCY_RUN_POLICY. A stale value from the parent
    // shell must not constrain the run — the 2s sleeper completes.
    const dir = makeDir();
    try {
      const r = await runCli(dir, [], { AGENCY_MAX_TIME: "100" });
      expect(r.stderr).not.toMatch(/Exceeded time limit/);
      expect(r.code).toBe(0);
    } finally {
      removeTempDir(dir);
    }
  }, 90_000);
});

// The router makes the agent's first model call, so it gets its own queue.
// The coordinator's reply takes 9 seconds and then returns, so a broken limit
// makes the run finish late instead of hanging.
const AGENT_SLOW_REPLY_MOCKS = {
  router: [ROUTE_TO_COORDINATOR],
  "*": [{ return: "all done", delayMs: 9000 }],
};

describe.skipIf(!cliIsBuilt)("root budget in agency agent (end-to-end)", () => {
  it("--max-time stops a -p run while the coordinator waits on the model", async () => {
    const dir = makeTempDir("budget-agent-");
    try {
      const log = path.join(dir, "log.jsonl");
      const r = await runAgentWithMocks(
        dir,
        ["--brain", "coordinator", "--max-time", "5s", "--log", log, "-p", "wait a while"],
        AGENT_SLOW_REPLY_MOCKS,
      );
      expect(r.stdout).not.toMatch(/all done/);
      expect(r.stderr).toMatch(/Exceeded time limit/);
      expect(r.code).toBe(3);
      expect(readFileSync(log, "utf-8")).toContain(CANCELLED_REQUEST);
    } finally {
      removeTempDir(dir);
    }
  }, 90_000);
});
