import { afterEach, describe, expect, it, vi } from "vitest";
import type { ParentChannel } from "../host/host.js";
import { StatelogClient, type StatelogConfig } from "../statelogClient.js";
import { runInTestContext } from "./asyncContext.js";
import { invokeCallbacks, type LogLineEvent } from "./hooks.js";
import { resolveInvocation } from "./invocationOptions.js";
import { logReceivers } from "./logReceivers.js";
import { recordUsage } from "./recordPaidUsage.js";
import { setSubprocessRunInfo } from "./subprocessRunInfo.js";
import { RuntimeContext } from "./state/context.js";
import { ThreadStore } from "./state/threadStore.js";

const CONFIG: StatelogConfig = {
  host: "",
  apiKey: "",
  projectId: "",
  debugMode: false,
  observability: true,
  traceId: "run-1",
};

/** A run whose log goes to its receivers only, and those receivers. */
function runWith(args: { onLog?: (event: LogLineEvent) => void; parent?: ParentChannel }) {
  const ctx = new RuntimeContext<any>({
    statelogConfig: CONFIG,
    smoltalkDefaults: {},
    dirname: "/project",
  });
  ctx.callbacks.onLog = args.onLog;
  ctx.parent = args.parent;
  const client = new StatelogClient({ ...CONFIG, receivers: () => logReceivers(ctx) });
  ctx.statelogClient = client;
  return { ctx, client };
}

const channel = (send: ParentChannel["send"], wantsLog?: boolean): ParentChannel => ({
  send,
  onMessage: () => () => {},
  wantsLog,
});

const originalSend = process.send;
afterEach(() => {
  process.send = originalSend;
  setSubprocessRunInfo({ depth: 0 });
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("logReceivers", () => {
  it("is empty when nobody asked", () => {
    expect(logReceivers(runWith({}).ctx)).toEqual([]);
    expect(logReceivers(runWith({ parent: channel(() => {}) }).ctx)).toEqual([]);
  });

  it("gives a line to the run's onLog and to a parent that wants the log", async () => {
    const told: LogLineEvent[] = [];
    const sent: unknown[] = [];
    const parent = channel((message) => sent.push(message), true);
    const { client } = runWith({ onLog: (event) => told.push(event), parent });
    await client.debug("hello", {});
    expect(told).toHaveLength(1);
    expect(told[0].traceId).toBe("run-1");
    expect(JSON.parse(told[0].line)).toMatchObject({ trace_id: "run-1", data: { type: "debug" } });
    expect(sent).toEqual([{ type: "callback", name: "onLog", data: told[0] }]);
  });

  it("gives a parent process the lines only when the run instruction says so", async () => {
    vi.stubEnv("AGENCY_IPC", "1");
    const send = vi.fn(() => true);
    process.send = send as any;
    const { ctx } = runWith({});
    expect(logReceivers(ctx)).toEqual([]);
    setSubprocessRunInfo({ depth: 1, sendLog: true });
    expect(logReceivers(ctx)).toHaveLength(1);
  });

  it("goes on when onLog throws", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { client } = runWith({
      onLog: () => {
        throw new Error("broken listener");
      },
    });
    await client.debug("hello", {});
    expect(warn).toHaveBeenCalledWith("[agency] onLog failed: broken listener");
  });
});

// Work a run left behind, such as the loser of a race, can log or be paid
// for after the run has ended.
describe("a run that has ended", () => {
  it("still tells its callbacks of a late line and a late charge", async () => {
    const root = new RuntimeContext<any>({
      statelogConfig: CONFIG,
      smoltalkDefaults: {},
      dirname: "/project",
    });
    const ctx = await root.createExecutionContext(
      resolveInvocation({ kind: "fresh", options: undefined }),
    );
    const told: string[] = [];
    ctx.callbacks.onLog = ({ line }) => {
      told.push(JSON.parse(line).data.type);
    };
    ctx.callbacks.onUsage = ({ entry }) => {
      told.push(`paid ${entry.cost.totalCost}`);
    };
    const log = ctx.statelogClient.logFor(ctx.globals);
    const stack = ctx.stateStack;
    ctx.cleanup();
    await log.debug("late", {});
    recordUsage(ctx, stack, { type: "manual", amount: 0.02 });
    expect(told).toEqual(["debug", "paid 0.02"]);
  });

  it("logs a late line when nobody listens", async () => {
    const { ctx, client } = runWith({});
    const log = client.logFor(ctx.globals);
    ctx.cleanup();
    await expect(log.debug("late", {})).resolves.toBeUndefined();
  });
});

// A failed send is logged for every other callback. Logging this one would
// make a new line, which fails to send, and so on without end.
describe("a log line that can't be sent", () => {
  const gone = () => {
    const send = vi.fn(() => {
      throw new Error("channel closed");
    });
    return { send, parent: channel(send, true) };
  };

  it("is dropped, and nothing is logged about it", async () => {
    const { send, parent } = gone();
    const told: LogLineEvent[] = [];
    const { client } = runWith({ onLog: (event) => told.push(event), parent });
    await client.debug("hello", {});
    expect(send).toHaveBeenCalledTimes(1);
    expect(told).toHaveLength(1);
  });

  it("is dropped the same way when it is a child's, passed on by a run in the middle", async () => {
    const { send, parent } = gone();
    const told: LogLineEvent[] = [];
    const { ctx } = runWith({ onLog: (event) => told.push(event), parent });
    const data = { traceId: "run-1-abcdefghij", line: "{}" };
    await runInTestContext(ctx, ctx.stateStack, new ThreadStore(), (run) =>
      invokeCallbacks(run, { name: "onLog", data }),
    );
    expect(send).toHaveBeenCalledTimes(1);
    expect(told).toEqual([data]);
  });
});
