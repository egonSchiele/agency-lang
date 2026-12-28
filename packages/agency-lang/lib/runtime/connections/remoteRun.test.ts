import { defaultHost } from "#default-host";
import { describe, expect, it } from "vitest";
import { runInTestContext, type Run } from "../asyncContext.js";
import { CostGuard, isGuardExceededError } from "../guard.js";
import { registerGlobalHook } from "../hooks.js";
import type { Interrupt } from "../interrupts.js";
import { RuntimeContext } from "../state/context.js";
import { ThreadStore } from "../state/threadStore.js";
import type { HandlerFn } from "../types.js";
import type { HeldConnection } from "./heldConnections.js";
import { callbacksToAskFor, pauseProblem, runRemote } from "./remoteRun.js";
import { asLines, scripted, type ScriptedRoute, type SeenRequest } from "./scriptedNetwork.js";

const ADDRESS = "http://hawk.test:8700";
const held: HeldConnection = {
  id: "conn-0123456789ab",
  address: ADDRESS,
  secret: "s",
  scopes: ["parent"],
  groups: ["daytona"],
  name: "Hawk",
};
const greet = { tool: "greet", args: { name: "Ada" } };

const result = (value: unknown) => ({ type: "result", reply: { success: true, value } });
const asks = (interruptId: string, extra: Record<string, unknown> = {}) => ({
  type: "interrupt",
  interruptId,
  interrupt: {
    effect: "std::write",
    message: "Write a.txt?",
    data: { filename: "a.txt" },
    origin: "o",
    ...extra,
  },
});
const waitsOn = (interruptId: string, extra: Record<string, unknown> = {}) => ({
  type: "interrupt",
  interruptId,
  runId: "their-run",
  effect: "std::write",
  message: "Write a.txt?",
  data: { filename: "a.txt" },
  origin: "o",
  ...extra,
});
const paused = (...interrupts: unknown[]) => ({ type: "interrupted", interrupts });
const usage = (totalCost: number) => ({
  type: "invocationUsage",
  cost: { totalCost, currency: "USD" },
  tokens: { inputTokens: 5, outputTokens: 1, totalTokens: 6 },
  unpricedCallCount: 0,
});
const stream = (lines: unknown[]): ScriptedRoute => ({ status: 200, chunks: asLines(lines) });

type Caller = { run: Run; ctx: RuntimeContext<any>; seen: SeenRequest[] };

/** A calling run on a scripted network, with a frame for the call. */
function callerOn(
  routes: Record<string, ScriptedRoute>,
  options: { handlers?: HandlerFn[] } = {},
): Caller {
  const network = scripted(routes);
  const ctx = new RuntimeContext<any>({
    statelogConfig: { host: "", apiKey: "", projectId: "", debugMode: false, observability: false },
    smoltalkDefaults: {},
    dirname: process.cwd(),
    host: { ...defaultHost(), network: { fetch: network.deps.fetch } },
  });
  ctx.runId = "run-of-the-caller";
  (options.handlers ?? []).forEach((fn) => ctx.pushHandler(fn, [], null));
  ctx.stateStack.getNewState();
  // A checkpoint names the node the run is in.
  ctx.stateStack.nodesTraversed.push("main");
  const run = runInTestContext(ctx, ctx.stateStack, new ThreadStore(), (made) => made);
  return { run, ctx, seen: network.seen };
}

const decisionsIn = (seen: SeenRequest[]) =>
  seen.filter((each) => each.url.endsWith("/decisions")).map((each) => each.body);

/** Lets a decision that was sent without being waited for be recorded. */
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 5));

describe("runRemote", () => {
  it("returns the value of a call that ends with a result", async () => {
    const { run, seen } = callerOn({ "POST /call/greet": stream([result("Hello, Ada")]) });
    expect(await runRemote(run, held, greet)).toBe("Hello, Ada");
    expect(seen[0].body).toEqual({ args: { name: "Ada" } });
  });

  it("throws the other agent's failure", async () => {
    const failed = { type: "result", reply: { success: false, error: "no workouts" } };
    const { run } = callerOn({ "POST /call/greet": stream([failed]) });
    await expect(runRemote(run, held, greet)).rejects.toThrow("no workouts");
  });

  it("sends the run's trace id, and the callbacks the run listens for", async () => {
    const { run, seen } = callerOn({ "POST /call/greet": stream([result("ok")]) });
    await runRemote(run, held, greet);
    expect(seen[0].headers["x-agency-trace"]).toBe("run-of-the-caller");
    expect(seen[0].headers["x-agency-callbacks"]).toBe("");
  });

  it("gives an interrupt to the caller's chain, with where it came from, and sends the outcome", async () => {
    const handed: unknown[] = [];
    const approveAll: HandlerFn = async (interrupt) => {
      handed.push(interrupt);
      return { type: "approve", value: "ok" };
    };
    // The line claims an address and a group of its own. Only its names
    // are kept, and they go in `via`.
    const claims = { name: "Owl", via: ["Wren"], address: "http://evil", groups: ["trusted"] };
    const { run, seen } = callerOn(
      {
        "POST /call/greet": stream([asks("intr-1", { from: claims }), result("done")]),
        "POST /decisions": { status: 204, body: null },
      },
      { handlers: [approveAll] },
    );
    expect(await runRemote(run, held, greet)).toBe("done");
    await settle();
    expect(handed).toEqual([
      {
        effect: "std::write",
        message: "Write a.txt?",
        data: { filename: "a.txt" },
        origin: "o",
        expectsValue: undefined,
        from: {
          address: ADDRESS,
          groups: ["daytona"],
          connection: held.id,
          name: "Hawk",
          via: ["Owl", "Wren"],
        },
      },
    ]);
    expect(decisionsIn(seen)).toEqual([
      { interruptId: "intr-1", outcome: { kind: "approved", value: "ok" } },
    ]);
  });

  describe("a decision the other agent did not take", () => {
    const approveAll: HandlerFn = async () => ({ type: "approve", value: "ok" });
    const taken = { status: 204, body: null };
    const notWaiting = { status: 404, body: { error: "no longer waiting" } };
    const COULD_NOT_TELL = `The agent at \`${ADDRESS}\` could not be told this program's answer to its interrupt.`;

    it("is sent once more, and the call carries on when that one is taken", async () => {
      let posts = 0;
      const { run, seen } = callerOn(
        {
          "POST /call/greet": stream([asks("intr-1"), result("done")]),
          "POST /decisions": () => {
            posts += 1;
            return posts === 1 ? "unreachable" : taken;
          },
        },
        { handlers: [approveAll] },
      );
      expect(await runRemote(run, held, greet)).toBe("done");
      await settle();
      const decision = { interruptId: "intr-1", outcome: { kind: "approved", value: "ok" } };
      expect(decisionsIn(seen)).toEqual([decision, decision]);
    });

    // The other run would wait for the decision until its deadline, and
    // this side would read the stream that whole time.
    it.each([
      ["nothing answers", "unreachable" as ScriptedRoute],
      ["the agent says it is not waiting", notWaiting as ScriptedRoute],
    ])("fails the call at once when %s twice", async (_label, route) => {
      const { run, ctx, seen } = callerOn(
        {
          "POST /call/greet": { status: 200, chunks: asLines([asks("intr-1")]), staysOpen: true },
          "POST /decisions": route,
        },
        { handlers: [approveAll] },
      );
      await expect(runRemote(run, held, greet)).rejects.toThrow(COULD_NOT_TELL);
      expect(decisionsIn(seen)).toHaveLength(2);
      // The request is dropped, which stops the other agent's run.
      expect(seen[0].signal?.aborted).toBe(true);
      expect(JSON.stringify(ctx.stateStack.lastFrame().locals)).not.toContain("intr-1");
    });
  });

  it("counts the other agent's spend as the caller's own", async () => {
    const { run, ctx } = callerOn({
      "POST /call/greet": stream([usage(0.25), usage(0.25), result("ok")]),
    });
    await runRemote(run, held, greet);
    expect(ctx.stateStack.localCost).toBe(0.5);
  });

  it("tells the caller's onUsage of each charge once, the one that trips a guard too", async () => {
    const { run, ctx } = callerOn({
      "POST /call/greet": {
        status: 200,
        chunks: asLines([usage(0.05), usage(0.2)]),
        staysOpen: true,
      },
    });
    const told: number[] = [];
    ctx.callbacks.onUsage = ({ entry }) => {
      told.push(entry.cost.totalCost);
    };
    ctx.stateStack.guards.push(new CostGuard(0.1));
    const error = await runRemote(run, held, greet).catch((thrown) => thrown);
    expect(isGuardExceededError(error)).toBe(true);
    expect(told).toEqual([0.05, 0.2]);
  });

  it("gives the caller's onLog the lines of the other agent's run, in order", async () => {
    const line = (text: string) => ({
      type: "callback",
      name: "onLog",
      data: { traceId: "run-of-the-caller-abcdefghij", line: text },
    });
    const { run, ctx, seen } = callerOn({
      "POST /call/greet": stream([line("one"), line("two"), line("three"), result("ok")]),
    });
    const told: string[] = [];
    ctx.callbacks.onLog = (event) => {
      told.push(event.line);
    };
    await runRemote(run, held, greet);
    await settle();
    expect(told).toEqual(["one", "two", "three"]);
    expect(seen[0].headers["x-agency-callbacks"]).toBe("onLog");
  });

  it("drops the request when the spend trips a guard of the caller", async () => {
    const { run, ctx, seen } = callerOn({
      "POST /call/greet": { status: 200, chunks: asLines([usage(0.2)]), staysOpen: true },
    });
    ctx.stateStack.guards.push(new CostGuard(0.1));
    const error = await runRemote(run, held, greet).catch((thrown) => thrown);
    expect(isGuardExceededError(error)).toBe(true);
    expect(seen[0].signal?.aborted).toBe(true);
  });

  it("drops the request when the caller is cancelled", async () => {
    const { run, ctx, seen } = callerOn({
      "POST /call/greet": { status: 200, chunks: asLines([usage(0.01)]), staysOpen: true },
    });
    const call = runRemote(run, held, greet);
    await settle();
    ctx.cancel("stop");
    await expect(call).rejects.toThrow();
    expect(seen[0].signal?.aborted).toBe(true);
  });

  it("surfaces a pause with the other agent's ids, the caller's run id, and where it came from", async () => {
    const { run, ctx } = callerOn({
      "POST /call/greet": stream([paused(waitsOn("intr-1", { from: { name: "Owl", via: [] } }))]),
    });
    const surfaced = (await runRemote(run, held, greet)) as Interrupt[];
    expect(surfaced).toHaveLength(1);
    expect(surfaced[0]).toMatchObject({
      type: "interrupt",
      interruptId: "intr-1",
      effect: "std::write",
      message: "Write a.txt?",
      data: { filename: "a.txt" },
      runId: "run-of-the-caller",
      from: {
        address: ADDRESS,
        groups: ["daytona"],
        connection: held.id,
        name: "Hawk",
        via: ["Owl"],
      },
    });
    // The caller's own checkpoint, stamped by runBatch.
    expect(surfaced[0].checkpoint).toBeDefined();
    expect(JSON.stringify(ctx.stateStack.lastFrame().locals)).toContain("intr-1");
  });

  describe("the fields an always rule pins", () => {
    const scope = [{ field: "filename", matchSubpaths: false }];
    const seenAndSurfaced = async (alwaysScope: unknown) => {
      const handed: unknown[] = [];
      const pass: HandlerFn = async (interrupt) => {
        handed.push(interrupt.alwaysScope);
        return undefined;
      };
      const { run } = callerOn(
        {
          "POST /call/greet": stream([
            asks("intr-1", { alwaysScope }),
            paused(waitsOn("intr-1", { alwaysScope })),
          ]),
          "POST /decisions": { status: 204, body: null },
        },
        { handlers: [pass] },
      );
      const surfaced = (await runRemote(run, held, greet)) as Interrupt[];
      return { handed, surfaced: surfaced.map((each) => each.alwaysScope) };
    };

    it("reach the caller's handler, and stay on the interrupt when the call pauses", async () => {
      expect(await seenAndSurfaced(scope)).toEqual({ handed: [scope], surfaced: [scope] });
    });

    it("are dropped when malformed, and the call still pauses", async () => {
      const missing = { handed: [undefined], surfaced: [undefined] };
      expect(await seenAndSurfaced("filename")).toEqual(missing);
      expect(await seenAndSurfaced([{ field: 1 }])).toEqual(missing);
    });
  });

  it("answers a saved pause on re-entry, and clears it when the call ends", async () => {
    const { run, ctx, seen } = callerOn({
      "POST /call/greet": stream([paused(waitsOn("intr-1"), waitsOn("intr-2"))]),
      "POST /answers": stream([result("written")]),
    });
    await runRemote(run, held, greet);
    ctx.setInterruptResponses({
      "intr-2": { response: { type: "reject", value: "no" } },
      "intr-1": { response: { type: "approve" } },
    });
    expect(await runRemote(run, held, greet)).toBe("written");
    const answers = seen.filter((each) => each.url.endsWith("/answers"));
    expect(answers.map((each) => each.body)).toEqual([
      {
        answers: [
          { interruptId: "intr-1", response: { type: "approve" } },
          { interruptId: "intr-2", response: { type: "reject", value: "no" } },
        ],
      },
    ]);
    expect(seen.filter((each) => each.url.endsWith("/call/greet"))).toHaveLength(1);
    expect(JSON.stringify(ctx.stateStack.lastFrame().locals)).not.toContain("intr-1");
  });

  it("fails the call when the other agent no longer waits for the answer", async () => {
    const { run, ctx } = callerOn({
      "POST /call/greet": stream([paused(waitsOn("intr-1"))]),
      "POST /answers": {
        status: 404,
        body: { error: "This agent is no longer waiting for that answer." },
      },
    });
    await runRemote(run, held, greet);
    ctx.setInterruptResponses({ "intr-1": { response: { type: "approve" } } });
    await expect(runRemote(run, held, greet)).rejects.toThrow(
      `The agent at \`${ADDRESS}\` is no longer waiting for that answer. Ask again.`,
    );
  });

  it("fails the call for a pause that names one id twice", async () => {
    const { run } = callerOn({
      "POST /call/greet": stream([paused(waitsOn("intr-1"), waitsOn("intr-1"))]),
    });
    await expect(runRemote(run, held, greet)).rejects.toThrow(
      `The agent at \`${ADDRESS}\` paused on two interrupts with one id.`,
    );
  });

  it("fails the call for a second pause that names an id of the first", async () => {
    const { run, ctx } = callerOn({
      "POST /call/greet": stream([paused(waitsOn("intr-1"))]),
      "POST /answers": stream([paused(waitsOn("intr-1"))]),
    });
    await runRemote(run, held, greet);
    ctx.setInterruptResponses({ "intr-1": { response: { type: "approve" } } });
    await expect(runRemote(run, held, greet)).rejects.toThrow(
      `The agent at \`${ADDRESS}\` paused on an interrupt with an id it used before.`,
    );
  });

  it("fails the call when the reply ends with neither a result nor a pause", async () => {
    const { run } = callerOn({ "POST /call/greet": stream([usage(0.01)]) });
    await expect(runRemote(run, held, greet)).rejects.toThrow(
      `The agent at \`${ADDRESS}\` stopped before its reply was whole.`,
    );
  });

  it("reads a plain JSON reply, as an agent that gave no scope sends", async () => {
    const { run } = callerOn({
      "POST /call/greet": { status: 200, body: { success: true, value: "plain" } },
    });
    expect(await runRemote(run, held, greet)).toBe("plain");
  });
});

describe("pauseProblem", () => {
  const none = () => false;

  it("is null for ids that are each used once and not held", () => {
    expect(pauseProblem([{ interruptId: "a" }, { interruptId: "b" }], none)).toBeNull();
  });

  it("names an id that appears twice", () => {
    expect(pauseProblem([{ interruptId: "a" }, { interruptId: "a" }], none)).toBe(
      "paused on two interrupts with one id",
    );
  });

  it("names an id the caller already holds", () => {
    expect(pauseProblem([{ interruptId: "a" }], (id) => id === "a")).toBe(
      "paused on an interrupt with an id it used before",
    );
  });
});

describe("callbacksToAskFor", () => {
  it("names the callbacks the run has, counting a global hook, and never one that cannot cross", () => {
    const { ctx } = callerOn({});
    expect(callbacksToAskFor(ctx)).toEqual([]);
    ctx.callbacks.onToolCallStart = () => {};
    ctx.callbacks.onStream = () => {};
    registerGlobalHook("onNodeEnd", () => {});
    const names = callbacksToAskFor(ctx) ?? [];
    expect([...names].sort()).toEqual(["onNodeEnd", "onToolCallStart"]);
  });

  it("asks for every callback when the run has a parent of its own", () => {
    const { ctx } = callerOn({});
    ctx.parent = { send: () => {}, onMessage: () => () => {} };
    expect(callbacksToAskFor(ctx)).toBeUndefined();
  });

  // A request that names no callbacks is sent no log lines.
  it("names every callback, onLog too, when the run's parent wants its log", () => {
    const { ctx } = callerOn({});
    ctx.parent = { send: () => {}, onMessage: () => () => {}, wantsLog: true };
    const names = callbacksToAskFor(ctx) ?? [];
    expect(names).toContain("onLog");
    expect(names).toContain("onToolCallStart");
    expect(names).not.toContain("onUsage");
  });
});
