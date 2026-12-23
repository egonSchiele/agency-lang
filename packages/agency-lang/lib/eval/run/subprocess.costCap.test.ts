import { EventEmitter } from "events";

import { fork } from "child_process";
import { afterEach, describe, expect, it, vi } from "vitest";

import { sendInvocationUsageToParent } from "@/runtime/costTelemetry.js";
import { normalizeObservation } from "@/runtime/invocationUsage.js";
import type { RunLimits } from "@/runtime/ipc.js";
import { makeSubprocessRunner, type EvalRunnerJob } from "./subprocess.js";

vi.mock("child_process", async (importOriginal) => ({
  ...((await importOriginal()) as object),
  fork: vi.fn(),
}));

const LIMITS: RunLimits = {
  wallClock: 10_000,
  memory: 256 * 1024 * 1024,
  ipcPayload: 1024 * 1024,
  stdout: 1024 * 1024,
};

const JOB: EvalRunnerJob = {
  kind: "file",
  compiledEntryPath: "/unused/agent.js",
  node: "main",
  cwd: "/unused",
  statelogPath: "/unused/statelog.jsonl",
  code: { entry: "agent.agency", closureHash: "unused", closure: [] },
  traceId: "trace-test",
};

const CALL_COST_USD = 0.000002;

/** A fake forked child: it records what the runner sends it, and a test
 *  emits the messages a real child would send. */
function fakeChild() {
  const sent: unknown[] = [];
  const child = Object.assign(new EventEmitter(), {
    connected: true,
    stdout: null,
    stderr: null,
    send: (message: unknown, done?: (error: Error | null) => void) => {
      sent.push(message);
      done?.(null);
      return true;
    },
    kill: () => true,
  });
  vi.mocked(fork).mockReturnValue(child as unknown as ReturnType<typeof fork>);
  return { child, sent };
}

function shutdownsSentTo(sent: unknown[]): unknown[] {
  return sent.filter((message) => (message as { type: string }).type === "shutdown");
}

/** Report one paid call the way a real child does, through the real sender. */
function reportCall(child: EventEmitter): void {
  const delta = normalizeObservation({ type: "manual", amount: CALL_COST_USD });
  sendInvocationUsageToParent(delta, undefined, {
    send: (message) => child.emit("message", message),
    onMessage: () => () => {},
  });
}

describe("the fork runner's cost cap", () => {
  afterEach(() => {
    vi.mocked(fork).mockReset();
  });

  it("stops the child once its reported spend passes the cap", async () => {
    const { child, sent } = fakeChild();
    const run = makeSubprocessRunner(false, LIMITS, CALL_COST_USD * 1.5)(JOB);
    reportCall(child);
    expect(shutdownsSentTo(sent)).toEqual([]);
    reportCall(child);
    // The child exits when it is asked to; a child that ran on would
    // return its result.
    child.emit("exit");
    child.emit("message", { type: "result", value: {} });

    const result = await run;
    expect(result).toMatchObject({ ok: false });
    expect((result as { errorMessage: string }).errorMessage).toMatch(/^cost cap exceeded/);
    expect(shutdownsSentTo(sent)).toEqual([{ type: "shutdown" }]);
  });

  it("lets a run under the cap finish", async () => {
    const { child, sent } = fakeChild();
    const run = makeSubprocessRunner(false, LIMITS, CALL_COST_USD * 1.5)(JOB);
    reportCall(child);
    child.emit("message", { type: "result", value: {} });

    expect(await run).toEqual({ ok: true });
    expect(shutdownsSentTo(sent)).toEqual([]);
  });
});
