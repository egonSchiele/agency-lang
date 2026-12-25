// A run started over a connection that holds the `parent` scope has that
// caller as its parent. Its reply is a stream of the messages a `run()`
// child sends its parent process, the caller sends its handler chain's
// outcome for each interrupt, and a run nobody settled is stored for the
// caller to answer later. The caller here is scripted: the tests post its
// decisions and answers by hand.
import * as fs from "node:fs";
import http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Logger } from "../../logger.js";
import {
  CONNECTION_HEADER,
  NO_LONGER_WAITING,
  UPDATED_WHILE_WAITING,
  isServedRunOf,
  streamLineSchema,
} from "../../runtime/connections/messages.js";
import type { Policy } from "../../runtime/policy.js";
import { approve } from "../../runtime/interruptResponse.js";
import { startListener } from "./agentServer.js";
import {
  OPEN_DOOR,
  agentOn,
  compileFixtures,
  linesOf,
  memoryStore,
  removeFixtures,
  scriptModel,
  type Fixture,
  type ModelStep,
  type TestAgent,
} from "./agentTestHelpers.js";
import { memoryHost } from "../../host/memoryHost.js";
import {
  fileConnectionStore,
  type ConnectionCredentials,
  type ConnectionStore,
} from "./connectionStore.js";
import type { PausedCall } from "./pausedCalls.js";

const TOOLS = [
  'import { Caller } from "std::connect"',
  "",
  "def greet(name: string): string {",
  '  """',
  "  Greet someone by name.",
  '  """',
  '  return "Hello, " + name',
  "}",
  "",
  "def greetBoth(first: string, second: string): string {",
  '  """',
  "  Greet two people, by calling another tool for each.",
  '  """',
  '  return greet(first) + " " + greet(second)',
  "}",
  "",
  "def needsApproval(what: string): string {",
  '  """',
  '  Raise an interrupt, and return "done" when it is approved.',
  '  """',
  '  raise app::confirm("proceed?", { what: what })',
  '  return "done " + what',
  "}",
  "",
  "def selfApproved(): string {",
  '  """',
  "  Raise an interrupt that this function's own handler approves.",
  '  """',
  "  handle {",
  '    raise app::confirm("proceed?", { what: "own" })',
  "  } with approve",
  '  return "done"',
  "}",
  "",
  "def passesOn(): string {",
  '  """',
  "  Raise an interrupt that this function's own handler passes on.",
  '  """',
  "  handle {",
  '    raise app::confirm("proceed?", { what: "passed on" })',
  "  } with (intr) {",
  "    return propagate()",
  "  }",
  '  return "done"',
  "}",
  "",
  "def forbidden(): string {",
  '  """',
  "  Raise an interrupt the serving policy rejects.",
  '  """',
  '  raise app::forbidden("never?")',
  '  return "done"',
  "}",
  "",
  "def catches(): string {",
  '  """',
  "  Call a tool that needs approval, and carry on when it is rejected.",
  '  """',
  '  const result = try needsApproval("x")',
  "  if (result is success(text)) {",
  "    return text",
  "  }",
  '  return "caught"',
  "}",
  "",
  "def twice(what: string): string {",
  '  """',
  "  Raise two interrupts, one after the other.",
  '  """',
  '  raise app::confirm("first?", { what: what })',
  '  raise app::confirm("second?", { what: what })',
  '  return "both " + what',
  "}",
  "",
  "def waits(): string {",
  '  """',
  "  Work for ten seconds, a little at a time.",
  '  """',
  "  let count = 0",
  "  while (count < 400) {",
  "    sleep(25)",
  "    count = count + 1",
  "  }",
  '  return "finished"',
  "}",
  "",
].join("\n");

const OFFERING =
  TOOLS +
  [
    "public node tools(caller: Caller) {",
    "  return [greet, greetBoth, needsApproval, selfApproved, passesOn, forbidden, catches, twice, waits]",
    "}",
    "",
    "public node chat(caller: Caller, message: string) {",
    "  return llm(message, tools: [needsApproval])",
    "}",
    "",
  ].join("\n");

// A `chat` node that answers with the id of the connection it was called on.
const NAMING =
  TOOLS +
  [
    "public node tools(caller: Caller) {",
    "  return [greet]",
    "}",
    "",
    "public node chat(caller: Caller, message: string) {",
    "  return caller.connection",
    "}",
    "",
  ].join("\n");

// A `tools` node that raises. It decides what a caller is offered, so it
// must never ask that caller.
const ASKING_TOOLS =
  TOOLS +
  [
    "public node tools(caller: Caller) {",
    '  raise app::pick("which tools?")',
    "  return [greet]",
    "}",
    "",
  ].join("\n");

const KEYS = { perry: "perry-key", finn: "finn-key" };

const POLICY: Policy = {
  ...OPEN_DOOR,
  "std::connectionScope": [{ match: { verified: "true" }, action: "approve" }],
  "app::forbidden": [{ action: "reject" }],
};

const NOT_APPROVED = { success: false, error: "The call was not approved." };
const NOT_WAITING = { status: 404, body: { error: NO_LONGER_WAITING } };

type Outcome = { kind: string; value?: unknown };

/** A host that records each paused call it is told about. */
function host() {
  const seen: PausedCall[] = [];
  let waiters: (() => void)[] = [];
  const onUnansweredInterrupts = (paused: PausedCall) => {
    seen.push(paused);
    waiters.forEach((wake) => wake());
    waiters = [];
  };
  const paused = async (count: number): Promise<PausedCall> => {
    while (seen.length < count) {
      await new Promise<void>((resolve) => {
        waiters = [...waiters, resolve];
      });
    }
    return seen[count - 1];
  };
  return { seen, onUnansweredInterrupts, paused };
}

const until = async (condition: () => boolean): Promise<void> => {
  while (!condition()) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

describe("a served run with its caller as parent", () => {
  let fixture: Fixture;
  let compiled: string;

  beforeAll(() => {
    fixture = compileFixtures("agent-parent", {
      offering: OFFERING,
      askingTools: ASKING_TOOLS,
      chatty: OFFERING,
      naming: NAMING,
    });
    compiled = fixture.compiledPath("offering");
  });

  afterAll(() => {
    removeFixtures(fixture);
  });

  type Options = Parameters<typeof agentOn>[1];
  const serve = (options: Options = {}, file = compiled) =>
    agentOn(file, { policy: POLICY, keys: KEYS, ...options });

  /** Connects with a key and asks for the scope, which the policy grants. */
  async function parentOn(agent: TestAgent, name: keyof typeof KEYS = "perry") {
    const { connection } = await agent.connect(name, { key: KEYS[name] });
    const granted = await agent.send("POST", "/scopes", connection, { scopes: ["parent"] });
    expect(granted.body).toEqual({ scopes: ["parent"] });
    return connection as ConnectionCredentials;
  }

  /** Calls a tool as a caller whose handler chain gives `outcome` for
   *  every interrupt it is asked about. */
  function callDeciding(args: {
    agent: TestAgent;
    connection: ConnectionCredentials;
    tool: string;
    toolArgs?: Record<string, unknown>;
    outcome: Outcome;
  }) {
    const { agent, connection, outcome } = args;
    return agent.open(
      `/call/${args.tool}`,
      connection,
      { args: args.toolArgs ?? {} },
      {
        onLine: (line) => {
          if (line.type === "interrupt") {
            const decision = { interruptId: line.interruptId, outcome };
            void agent.send("POST", "/decisions", connection, decision);
          }
        },
      },
    );
  }

  const resultOf = (lines: any[]) => lines[lines.length - 1];

  describe("the reply", () => {
    it("is a stream that ends with the result", async () => {
      const agent = await serve();
      const connection = await parentOn(agent);
      const { lines, reply } = agent.open("/call/greet", connection, { args: { name: "Ada" } });
      const ended = await reply;
      expect(ended.stream).toBe(true);
      expect(ended.status).toBe(200);
      expect(resultOf(lines)).toEqual({
        type: "result",
        reply: { success: true, value: "Hello, Ada" },
      });
      for (const line of lines) {
        expect(streamLineSchema.safeParse(line).success).toBe(true);
      }
    });

    it("is what it was for a caller with no scope, though the listener can stream", async () => {
      const agent = await serve();
      const { connection } = await agent.connect("stranger");
      const { lines, reply } = agent.open("/call/greet", connection, { args: { name: "Ada" } });
      expect(await reply).toEqual({ status: 200, body: { success: true, value: "Hello, Ada" } });
      expect(lines).toEqual([]);
    });

    // An app's own listener may not have been updated.
    it("is what it was for a caller with the scope, when the listener cannot stream", async () => {
      const agent = await serve();
      const connection = await parentOn(agent);
      const reply = await agent.send("POST", "/call/greet", connection, { args: { name: "Ada" } });
      expect(reply).toEqual({ status: 200, body: { success: true, value: "Hello, Ada" } });
      const paused = await agent.send("POST", "/call/needsApproval", connection, {
        args: { what: "x" },
      });
      expect(paused).toEqual({ status: 200, body: NOT_APPROVED });
    });

    it("carries the events of a tool that calls another tool, whole", async () => {
      const agent = await serve();
      const connection = await parentOn(agent);
      const { lines, reply } = agent.open("/call/greetBoth", connection, {
        args: { first: "Ada", second: "Grace" },
      });
      await reply;
      const started = linesOf(lines, "callback").filter((line) => line.name === "onFunctionStart");
      const names = started.map((line) => line.data.functionName);
      expect(names.filter((name) => name === "greet")).toHaveLength(2);
      expect(names).toContain("greetBoth");
      expect(resultOf(lines).reply).toEqual({ success: true, value: "Hello, Ada Hello, Grace" });
    });

    it("carries only the callbacks the caller named", async () => {
      const agent = await serve();
      const connection = await parentOn(agent);
      const { lines, reply } = agent.open(
        "/call/greetBoth",
        connection,
        { args: { first: "Ada", second: "Grace" } },
        { callbacks: "onFunctionEnd, onNodeEnd" },
      );
      await reply;
      const names = linesOf(lines, "callback").map((line) => line.name);
      expect(names).toContain("onFunctionEnd");
      expect(names.filter((name) => name !== "onFunctionEnd" && name !== "onNodeEnd")).toEqual([]);
    });
  });

  // The table of outcomes for a child process, with the served run as the
  // child and the caller as the parent.
  describe("an interrupt", () => {
    it("is approved when the caller's chain approves and the agent's is silent", async () => {
      const agent = await serve();
      const connection = await parentOn(agent);
      const { lines, reply } = callDeciding({
        agent,
        connection,
        tool: "needsApproval",
        toolArgs: { what: "x" },
        outcome: { kind: "approved", value: true },
      });
      await reply;
      const [asked] = linesOf(lines, "interrupt");
      expect(asked.interrupt).toMatchObject({
        effect: "app::confirm",
        message: "proceed?",
        data: { what: "x" },
      });
      expect(resultOf(lines).reply).toEqual({ success: true, value: "done x" });
    });

    it("is approved when the agent's chain approves and the caller's is silent", async () => {
      const agent = await serve();
      const connection = await parentOn(agent);
      const { lines, reply } = callDeciding({
        agent,
        connection,
        tool: "selfApproved",
        outcome: { kind: "noResponse" },
      });
      await reply;
      expect(linesOf(lines, "interrupt")).toHaveLength(1);
      expect(resultOf(lines).reply).toEqual({ success: true, value: "done" });
    });

    it("is rejected when the caller's chain rejects, whatever the agent's said", async () => {
      const agent = await serve();
      const connection = await parentOn(agent);
      const silent = callDeciding({
        agent,
        connection,
        tool: "needsApproval",
        toolArgs: { what: "x" },
        outcome: { kind: "rejected", value: "no" },
      });
      await silent.reply;
      expect(resultOf(silent.lines).reply).toEqual(NOT_APPROVED);
      const approved = callDeciding({
        agent,
        connection,
        tool: "selfApproved",
        outcome: { kind: "rejected", value: "no" },
      });
      await approved.reply;
      expect(resultOf(approved.lines).reply).toEqual(NOT_APPROVED);
    });

    it("is never sent when the agent's own policy rejects it", async () => {
      const agent = await serve();
      const connection = await parentOn(agent);
      const { lines, reply } = callDeciding({
        agent,
        connection,
        tool: "forbidden",
        outcome: { kind: "approved", value: true },
      });
      await reply;
      expect(linesOf(lines, "interrupt")).toEqual([]);
      expect(resultOf(lines).reply).toEqual(NOT_APPROVED);
    });

    it("goes to the caller's user when both chains are silent", async () => {
      const agent = await serve();
      const connection = await parentOn(agent);
      const { lines, reply } = callDeciding({
        agent,
        connection,
        tool: "needsApproval",
        toolArgs: { what: "x" },
        outcome: { kind: "noResponse" },
      });
      await reply;
      expect(resultOf(lines).type).toBe("interrupted");
    });

    it("goes to the caller's user when the caller's chain passes it on", async () => {
      const agent = await serve();
      const connection = await parentOn(agent);
      const { lines, reply } = callDeciding({
        agent,
        connection,
        tool: "selfApproved",
        outcome: { kind: "propagated" },
      });
      await reply;
      expect(resultOf(lines).type).toBe("interrupted");
    });

    it("goes to the caller's user when the agent's chain passes it on, though the caller approves", async () => {
      const agent = await serve();
      const connection = await parentOn(agent);
      const { lines, reply } = callDeciding({
        agent,
        connection,
        tool: "passesOn",
        outcome: { kind: "approved", value: true },
      });
      await reply;
      expect(resultOf(lines).type).toBe("interrupted");
    });
  });

  describe("a decision", () => {
    // Review focus: another connection answers a run.
    it("from another connection is refused, and the run still waits", async () => {
      const agent = await serve();
      const perry = await parentOn(agent, "perry");
      const finn = await parentOn(agent, "finn");
      const { lines, reply } = agent.open("/call/needsApproval", perry, { args: { what: "x" } });
      await until(() => linesOf(lines, "interrupt").length === 1);
      const { interruptId } = linesOf(lines, "interrupt")[0];
      const decision = { interruptId, outcome: { kind: "approved", value: true } };
      expect(await agent.send("POST", "/decisions", finn, decision)).toEqual(NOT_WAITING);
      expect(lines).toHaveLength(
        linesOf(lines, "interrupt").length + linesOf(lines, "callback").length,
      );
      expect(await agent.send("POST", "/decisions", perry, decision)).toEqual({
        status: 204,
        body: null,
      });
      await reply;
      expect(resultOf(lines).reply).toEqual({ success: true, value: "done x" });
      // Taken once.
      expect(await agent.send("POST", "/decisions", perry, decision)).toEqual(NOT_WAITING);
    });

    it("is refused from a caller that holds no scope, and when it is not a decision", async () => {
      const agent = await serve();
      const { connection: stranger } = await agent.connect("stranger");
      const decision = { interruptId: "x", outcome: { kind: "approved", value: true } };
      expect(await agent.send("POST", "/decisions", stranger, decision)).toEqual(NOT_WAITING);
      const perry = await parentOn(agent);
      const bad = { interruptId: "x", outcome: { kind: "maybe" } };
      expect((await agent.send("POST", "/decisions", perry, bad)).status).toBe(400);
      expect((await agent.send("POST", "/decisions", undefined, decision)).status).toBe(401);
    });

    // A caller can ask for scopes again and be given none while its run
    // still waits.
    it("is refused once the caller has given the scope up", async () => {
      const agent = await serve();
      const perry = await parentOn(agent);
      const gone = new AbortController();
      const { lines, reply } = agent.open(
        "/call/needsApproval",
        perry,
        { args: { what: "x" } },
        { signal: gone.signal },
      );
      await until(() => linesOf(lines, "interrupt").length === 1);
      await agent.send("POST", "/scopes", perry, { scopes: [] });
      const { interruptId } = linesOf(lines, "interrupt")[0];
      const decision = { interruptId, outcome: { kind: "approved", value: true } };
      expect(await agent.send("POST", "/decisions", perry, decision)).toEqual(NOT_WAITING);
      gone.abort();
      await reply;
    });

    // Review focus: the caller leaves while a decision is awaited.
    it("that never comes is a rejection when the caller's request closes, and nothing is left waiting", async () => {
      const owner = host();
      const store = memoryStore();
      const agent = await serve({ onUnansweredInterrupts: owner.onUnansweredInterrupts, store });
      const perry = await parentOn(agent);
      const gone = new AbortController();
      const { lines, reply } = agent.open(
        "/call/catches",
        perry,
        { args: {} },
        { signal: gone.signal },
      );
      await until(() => linesOf(lines, "interrupt").length === 1);
      gone.abort();
      await reply;
      const { interruptId } = linesOf(lines, "interrupt")[0];
      const decision = { interruptId, outcome: { kind: "approved", value: true } };
      expect(await agent.send("POST", "/decisions", perry, decision)).toEqual(NOT_WAITING);
      expect(await store.countPausedRuns(perry.id)).toBe(0);
      expect(owner.seen).toEqual([]);
    });
  });

  it("stops a tool that is still working when the caller's request closes", async () => {
    const agent = await serve();
    const perry = await parentOn(agent);
    const gone = new AbortController();
    const started = Date.now();
    const { lines, reply } = agent.open(
      "/call/waits",
      perry,
      { args: {} },
      { signal: gone.signal },
    );
    await until(() => linesOf(lines, "callback").length > 0);
    gone.abort();
    await reply;
    // The tool works for ten seconds when nothing stops it.
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(resultOf(lines).reply.success).toBe(false);
  });

  describe("the trace", () => {
    /** Calls `needsApproval` with a trace id, as a caller whose handlers
     *  pass the interrupt on. The run pauses, and this returns its id. */
    async function pausedRunId(
      agent: TestAgent,
      perry: ConnectionCredentials,
      trace: string,
    ): Promise<string> {
      const { lines, reply } = agent.open(
        "/call/needsApproval",
        perry,
        { args: { what: "x" } },
        {
          trace,
          onLine: (line) => {
            if (line.type === "interrupt") {
              const outcome = { kind: "noResponse" };
              void agent.send("POST", "/decisions", perry, {
                interruptId: line.interruptId,
                outcome,
              });
            }
          },
        },
      );
      await reply;
      return resultOf(lines).interrupts[0].runId;
    }

    it("starts the run's id, when the caller holds the scope and sent one", async () => {
      const agent = await serve();
      const perry = await parentOn(agent);
      const runId = await pausedRunId(agent, perry, "trace-from-perry_1");
      expect(runId).toMatch(/^trace-from-perry_1-[A-Za-z0-9_-]{10}$/);
      expect(isServedRunOf(runId, "trace-from-perry_1")).toBe(true);
    });

    // A caller run sends one trace id on every call it makes. Its trace
    // file and its kept log writer are found by run id, so two runs in
    // this process must never share one.
    it("gives two calls sent at once with one trace id a run id each", async () => {
      const agent = await serve();
      const perry = await parentOn(agent);
      const [first, second] = await Promise.all([
        pausedRunId(agent, perry, "trace-from-perry_1"),
        pausedRunId(agent, perry, "trace-from-perry_1"),
      ]);
      expect(first).not.toBe(second);
      expect(isServedRunOf(first, "trace-from-perry_1")).toBe(true);
      expect(isServedRunOf(second, "trace-from-perry_1")).toBe(true);
    });

    it("is not the caller's when what it sent is not a trace id", async () => {
      const agent = await serve();
      const perry = await parentOn(agent);
      const { lines, reply } = agent.open(
        "/call/needsApproval",
        perry,
        { args: { what: "x" } },
        {
          trace: "../../etc/passwd",
          onLine: (line) => {
            if (line.type === "interrupt") {
              const outcome = { kind: "noResponse" };
              void agent.send("POST", "/decisions", perry, {
                interruptId: line.interruptId,
                outcome,
              });
            }
          },
        },
      );
      await reply;
      expect(resultOf(lines).interrupts[0].runId).not.toContain("passwd");
    });

    it("cannot be set by a caller with no scope", async () => {
      const owner = host();
      const agent = await serve({ onUnansweredInterrupts: owner.onUnansweredInterrupts });
      const { connection } = await agent.connect("stranger");
      const { reply } = agent.open(
        "/call/needsApproval",
        connection,
        { args: { what: "x" } },
        { trace: "trace-from-a-stranger" },
      );
      const paused = await owner.paused(1);
      expect(paused.interrupts[0].runId).not.toBe("trace-from-a-stranger");
      await agent.agent.respondToInterrupts(paused.interrupts, [approve()]);
      expect((await reply).body).toEqual({ success: true, value: "done x" });
    });
  });

  it("never asks the caller about the tools node", async () => {
    const owner = host();
    const agent = await serve(
      { onUnansweredInterrupts: owner.onUnansweredInterrupts },
      fixture.compiledPath("askingTools"),
    );
    const perry = await parentOn(agent);
    const { lines, reply } = agent.open("/call/greet", perry, { args: { name: "Ada" } });
    expect((await reply).status).toBe(500);
    expect(lines).toEqual([]);
    expect(owner.seen).toEqual([]);
  });

  describe("a pause nobody settled", () => {
    /** Calls a tool as a caller whose chain is silent, to the pause. */
    async function pause(
      agent: TestAgent,
      connection: ConnectionCredentials,
      tool = "needsApproval",
    ) {
      const { lines, reply } = callDeciding({
        agent,
        connection,
        tool,
        toolArgs: tool === "catches" ? {} : { what: "x" },
        outcome: { kind: "noResponse" },
      });
      await reply;
      const last = resultOf(lines);
      expect(last.type).toBe("interrupted");
      return last.interrupts as any[];
    }

    const answersFor = (interrupts: any[], response: unknown = approve()) => ({
      answers: interrupts.map((interrupt) => ({ interruptId: interrupt.interruptId, response })),
    });

    it("ends the reply with the interrupts and no checkpoint, and does not tell the owner", async () => {
      const owner = host();
      const store = memoryStore();
      const agent = await serve({ onUnansweredInterrupts: owner.onUnansweredInterrupts, store });
      const perry = await parentOn(agent);
      const interrupts = await pause(agent, perry);
      expect(interrupts).toHaveLength(1);
      expect(Object.keys(interrupts[0]).sort()).toEqual(
        ["data", "effect", "interruptId", "message", "origin", "runId", "type"].sort(),
      );
      expect(interrupts[0]).toMatchObject({ effect: "app::confirm", data: { what: "x" } });
      const sent = JSON.stringify(interrupts);
      expect(sent).not.toContain("checkpoint");
      expect(sent).not.toContain("interruptData");
      expect(owner.seen).toEqual([]);
      expect(await store.countPausedRuns(perry.id)).toBe(1);
    });

    it("is resumed by the caller's approval, and the reply carries on to the result", async () => {
      const agent = await serve();
      const perry = await parentOn(agent);
      const interrupts = await pause(agent, perry);
      const { lines, reply } = agent.open("/answers", perry, answersFor(interrupts));
      const ended = await reply;
      expect(ended.stream).toBe(true);
      expect(resultOf(lines)).toEqual({
        type: "result",
        reply: { success: true, value: "done x" },
      });
      expect(linesOf(lines, "callback").length).toBeGreaterThan(0);
    });

    it("is resumed by a rejection, and the tool's own code sees the failure", async () => {
      const agent = await serve();
      const perry = await parentOn(agent);
      const interrupts = await pause(agent, perry, "catches");
      const rejection = { type: "reject", value: "not now" };
      const { lines, reply } = agent.open("/answers", perry, answersFor(interrupts, rejection));
      await reply;
      expect(resultOf(lines).reply).toEqual({ success: true, value: "caught" });
    });

    it("ends the reply the same way when the run pauses a second time", async () => {
      const store = memoryStore();
      const agent = await serve({ store });
      const perry = await parentOn(agent);
      const first = await pause(agent, perry, "twice");
      expect(first[0].message).toBe("first?");
      const again = callDecidingAnswers(agent, perry, answersFor(first));
      await again.reply;
      const second = resultOf(again.lines);
      expect(second.type).toBe("interrupted");
      expect(second.interrupts[0].message).toBe("second?");
      expect(await store.countPausedRuns(perry.id)).toBe(1);
      const last = agent.open("/answers", perry, answersFor(second.interrupts));
      await last.reply;
      expect(resultOf(last.lines).reply).toEqual({ success: true, value: "both x" });
      expect(await store.countPausedRuns(perry.id)).toBe(0);
    });

    /** Sends answers as a caller whose chain is silent about what the
     *  resumed run raises next. */
    function callDecidingAnswers(
      agent: TestAgent,
      connection: ConnectionCredentials,
      body: unknown,
    ) {
      return agent.open("/answers", connection, body, {
        onLine: (line) => {
          if (line.type === "interrupt") {
            const outcome = { kind: "noResponse" };
            void agent.send("POST", "/decisions", connection, {
              interruptId: line.interruptId,
              outcome,
            });
          }
        },
      });
    }

    // Review focus: another connection answers a paused run.
    it("is not resumed by another connection's answer, and stays stored", async () => {
      const store = memoryStore();
      const agent = await serve({ store });
      const perry = await parentOn(agent, "perry");
      const finn = await parentOn(agent, "finn");
      const interrupts = await pause(agent, perry);
      const stolen = agent.open("/answers", finn, answersFor(interrupts));
      expect(await stolen.reply).toEqual(NOT_WAITING);
      expect(stolen.lines).toEqual([]);
      expect(await store.countPausedRuns(perry.id)).toBe(1);
      const own = agent.open("/answers", perry, answersFor(interrupts));
      await own.reply;
      expect(resultOf(own.lines).reply).toEqual({ success: true, value: "done x" });
    });

    it("is not resumed by answers that do not name each interrupt once, and stays stored", async () => {
      const store = memoryStore();
      const agent = await serve({ store });
      const perry = await parentOn(agent);
      const interrupts = await pause(agent, perry);
      const [answer] = answersFor(interrupts).answers;
      const twice = await agent.open("/answers", perry, { answers: [answer, answer] }).reply;
      expect(twice.status).toBe(400);
      const extra = { interruptId: "another", response: approve() };
      const more = await agent.open("/answers", perry, { answers: [answer, extra] }).reply;
      expect(more.status).toBe(400);
      expect((await agent.open("/answers", perry, { answers: [] }).reply).status).toBe(400);
      expect(await store.countPausedRuns(perry.id)).toBe(1);
    });

    it("is not resumed for a caller that holds no scope now", async () => {
      const store = memoryStore();
      const agent = await serve({ store });
      const perry = await parentOn(agent);
      const interrupts = await pause(agent, perry);
      await agent.send("POST", "/scopes", perry, { scopes: [] });
      expect(await agent.open("/answers", perry, answersFor(interrupts)).reply).toEqual(
        NOT_WAITING,
      );
      expect(await store.countPausedRuns(perry.id)).toBe(1);
    });

    // Review focus: an answer that comes much later.
    it("is resumed by a new handler on the same store, as after a restart", async () => {
      const store = memoryStore();
      const before = await serve({ store });
      const perry = await parentOn(before);
      const interrupts = await pause(before, perry);
      const after = await serve({ store });
      const { lines, reply } = after.open("/answers", perry, answersFor(interrupts));
      await reply;
      expect(resultOf(lines).reply).toEqual({ success: true, value: "done x" });
    });

    // Review focus: an answer that comes after the program was compiled
    // again. The stored checkpoint is given another fingerprint, which is
    // what a checkpoint of older code has.
    it("fails with one sentence when the program's code changed while it waited", async () => {
      const files = memoryHost({ variables: { AGENCY_HOME: "/home/me/.agency" }, files: {} });
      const store = fileConnectionStore(files);
      const agent = await serve({ store });
      const perry = await parentOn(agent);
      const interrupts = await pause(agent, perry);
      const root = await files.files.root(`/home/me/.agency/connections/${perry.id}/paused`);
      const [entry] = await files.files.list(root, "");
      const stored = JSON.parse(await files.files.readText(root, entry.name));
      const fingerprints = stored.interrupts[0].checkpoint.moduleFingerprints;
      expect(Object.keys(fingerprints).length).toBeGreaterThan(0);
      for (const fingerprint of Object.values(fingerprints) as { hash: string }[]) {
        fingerprint.hash = "0".repeat(64);
      }
      await files.files.writeText(root, entry.name, JSON.stringify(stored));
      const { lines, reply } = agent.open("/answers", perry, answersFor(interrupts));
      await reply;
      expect(resultOf(lines)).toEqual({
        type: "result",
        reply: { success: false, error: UPDATED_WHILE_WAITING },
      });
      expect(await store.countPausedRuns(perry.id)).toBe(0);
    });

    it("is answered once: a second answer finds nothing", async () => {
      const agent = await serve();
      const perry = await parentOn(agent);
      const interrupts = await pause(agent, perry);
      await agent.open("/answers", perry, answersFor(interrupts)).reply;
      expect(await agent.open("/answers", perry, answersFor(interrupts)).reply).toEqual(
        NOT_WAITING,
      );
    });

    it("is gone once its connection's key is removed", async () => {
      const store = memoryStore();
      const keys = { ...KEYS };
      const agent = await serve({ store, keys });
      const perry = await parentOn(agent);
      await pause(agent, perry);
      expect(await store.countPausedRuns(perry.id)).toBe(1);
      delete (keys as Record<string, string>).perry;
      expect((await agent.send("GET", "/connection", perry)).status).toBe(401);
      expect(await store.countPausedRuns(perry.id)).toBe(0);
    });

    it("takes the place of the oldest when one more than the limit is stored", async () => {
      const store = memoryStore({ pausedRunLimit: 8 });
      const agent = await serve({ store });
      const perry = await parentOn(agent);
      const paused: any[][] = [];
      for (let count = 0; count < 9; count++) {
        paused.push(await pause(agent, perry));
        // Each a millisecond apart, so the oldest is the first.
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
      expect(await store.countPausedRuns(perry.id)).toBe(8);
      expect(await agent.open("/answers", perry, answersFor(paused[0])).reply).toEqual(NOT_WAITING);
      const ninth = agent.open("/answers", perry, answersFor(paused[8]));
      await ninth.reply;
      expect(resultOf(ninth.lines).reply).toEqual({ success: true, value: "done x" });
    });

    it("does not hold up another connection's call, or this caller's next one", async () => {
      const agent = await serve();
      const perry = await parentOn(agent);
      await pause(agent, perry);
      const { connection: stranger } = await agent.connect("stranger");
      const other = await agent.send("POST", "/call/greet", stranger, { args: { name: "Ada" } });
      expect(other.body).toEqual({ success: true, value: "Hello, Ada" });
      const next = agent.open("/call/greet", perry, { args: { name: "Grace" } });
      await next.reply;
      expect(resultOf(next.lines).reply).toEqual({ success: true, value: "Hello, Grace" });
    });

    it("of a caller with no scope is as it was: the owner is asked, and nothing is stored", async () => {
      const owner = host();
      const store = memoryStore();
      const agent = await serve({ onUnansweredInterrupts: owner.onUnansweredInterrupts, store });
      const { connection } = await agent.connect("stranger");
      const { lines, reply } = agent.open("/call/needsApproval", connection, {
        args: { what: "x" },
      });
      const paused = await owner.paused(1);
      expect(paused.call).toEqual({ type: "tool", name: "needsApproval" });
      expect(agent.agent.isWaiting(paused.interrupts)).toBe(true);
      expect(await store.countPausedRuns(connection!.id)).toBe(0);
      await agent.agent.respondToInterrupts(paused.interrupts, [approve()]);
      expect(await reply).toEqual({ status: 200, body: { success: true, value: "done x" } });
      expect(lines).toEqual([]);
    });
  });

  describe("a chat turn", () => {
    let chatty: string;
    let script: ModelStep[] = [];

    beforeAll(async () => {
      chatty = fixture.compiledPath("chatty");
      await scriptModel(chatty, () => script.shift() ?? "nothing left to say");
    });

    const asksFor = (what: string) => [{ name: "needsApproval", args: { what } }];
    const silentCaller = (agent: TestAgent, connection: ConnectionCredentials) => ({
      onLine: (line: any) => {
        if (line.type === "interrupt") {
          const outcome = { kind: "noResponse" };
          void agent.send("POST", "/decisions", connection, {
            interruptId: line.interruptId,
            outcome,
          });
        }
      },
    });

    async function chatTo(agent: TestAgent, connection: ConnectionCredentials, message: string) {
      const { lines, reply } = agent.open(
        "/chat",
        connection,
        { message },
        silentCaller(agent, connection),
      );
      await reply;
      return lines;
    }

    async function conversation(store: ConnectionStore, connection: ConnectionCredentials) {
      const stored = await store.open(connection.id, connection.secret);
      return JSON.stringify(stored?.messages ?? []);
    }

    it("is given the id of the connection it came on", async () => {
      const agent = await serve({}, fixture.compiledPath("naming"));
      const perry = await parentOn(agent);
      const other = await parentOn(agent);
      expect(perry.id).not.toBe(other.id);
      const idSeenOn = async (connection: ConnectionCredentials) =>
        resultOf(await chatTo(agent, connection, "hi")).reply;
      expect(await idSeenOn(perry)).toEqual({ success: true, value: perry.id });
      expect(await idSeenOn(other)).toEqual({ success: true, value: other.id });
    });

    it("reports what its model calls spent", async () => {
      script = ["Hello there."];
      const agent = await serve({}, chatty);
      const perry = await parentOn(agent);
      const lines = await chatTo(agent, perry, "hi");
      expect(resultOf(lines).reply).toEqual({ success: true, value: "Hello there." });
      expect(linesOf(lines, "invocationUsage").length).toBeGreaterThan(0);
    });

    // Without a parent a rejected turn is dropped. With one the model is
    // told, as it is anywhere else, and the turn is saved.
    it("resumes when its interrupt is rejected, and the model's reply is saved", async () => {
      script = [asksFor("x"), "I could not do that."];
      const store = memoryStore();
      const agent = await serve({ store }, chatty);
      const perry = await parentOn(agent);
      const lines = await chatTo(agent, perry, "do x");
      const paused = resultOf(lines);
      expect(paused.type).toBe("interrupted");
      expect(await conversation(store, perry)).toBe("[]");
      const rejection = {
        answers: [{ interruptId: paused.interrupts[0].interruptId, response: { type: "reject" } }],
      };
      const resumed = agent.open("/answers", perry, rejection);
      await resumed.reply;
      expect(resultOf(resumed.lines).reply).toEqual({
        success: true,
        value: "I could not do that.",
      });
      const saved = await conversation(store, perry);
      expect(saved).toContain("do x");
      expect(saved).toContain("I could not do that.");
    });

    it("must have every one of its interrupts answered", async () => {
      script = [[...asksFor("a"), ...asksFor("b")], "Both done."];
      const store = memoryStore();
      const agent = await serve({ store }, chatty);
      const perry = await parentOn(agent);
      const paused = resultOf(await chatTo(agent, perry, "do both"));
      expect(paused.interrupts).toHaveLength(2);
      const [first, second] = paused.interrupts.map((interrupt: any) => ({
        interruptId: interrupt.interruptId,
        response: approve(),
      }));
      const half = await agent.open("/answers", perry, { answers: [first] }).reply;
      expect(half.status).toBe(400);
      expect(await store.countPausedRuns(perry.id)).toBe(1);
      // In either order.
      const both = agent.open("/answers", perry, { answers: [second, first] });
      await both.reply;
      expect(resultOf(both.lines).reply).toEqual({ success: true, value: "Both done." });
    });

    // Otherwise the old turn would resume from its checkpoint and save
    // over the turns that came after it.
    it("that paused is replaced by the next Chat, and its answer then finds nothing", async () => {
      script = [asksFor("x"), "What time is it? Noon."];
      const store = memoryStore();
      const agent = await serve({ store }, chatty);
      const perry = await parentOn(agent);
      const paused = resultOf(await chatTo(agent, perry, "fix the test"));
      expect(paused.type).toBe("interrupted");
      const next = await chatTo(agent, perry, "never mind, what time is it?");
      expect(resultOf(next).reply).toEqual({ success: true, value: "What time is it? Noon." });
      const late = {
        answers: [{ interruptId: paused.interrupts[0].interruptId, response: approve() }],
      };
      expect(await agent.open("/answers", perry, late).reply).toEqual(NOT_WAITING);
      const saved = await conversation(store, perry);
      expect(saved).toContain("never mind");
      expect(saved).not.toContain("fix the test");
    });
  });

  describe("the run's log", () => {
    const TRACE = "trace-from-perry_1";
    const logFile = path.join(os.tmpdir(), `agent-parent-log-${process.pid}.jsonl`);
    let logging: Fixture;
    let script: ModelStep[] = [];

    beforeAll(async () => {
      const config = { observability: true, log: { logFile } };
      logging = compileFixtures("agent-parent-log", { offering: OFFERING }, config);
      await scriptModel(logging.compiledPath("offering"), () => script.shift() ?? "nothing left");
    });

    afterAll(() => {
      removeFixtures(logging);
      fs.rmSync(logFile, { force: true });
    });

    const inFile = () => fs.readFileSync(logFile, "utf-8").trimEnd().split("\n");
    const sent = (lines: any[]) =>
      linesOf(lines, "callback")
        .filter((line) => line.name === "onLog")
        .map((line) => line.data);
    const typeOf = (line: string) => JSON.parse(line).data.type;

    it("goes to a caller that named onLog, whole and in order, across a pause", async () => {
      fs.rmSync(logFile, { force: true });
      script = [[{ name: "needsApproval", args: { what: "x" } }], "Done."];
      const agent = await serve({}, logging.compiledPath("offering"));
      const perry = await parentOn(agent);
      fs.rmSync(logFile, { force: true });

      const asked = agent.open(
        "/chat",
        perry,
        { message: "do x" },
        {
          callbacks: "onLog",
          trace: TRACE,
          onLine: (line) => {
            if (line.type === "interrupt") {
              const decision = {
                interruptId: line.interruptId,
                outcome: { kind: "noResponse" },
              };
              void agent.send("POST", "/decisions", perry, decision);
            }
          },
        },
      );
      await asked.reply;
      const paused = resultOf(asked.lines);
      expect(paused.type).toBe("interrupted");
      const answers = [{ interruptId: paused.interrupts[0].interruptId, response: approve() }];
      const resumed = agent.open("/answers", perry, { answers }, { callbacks: "onLog" });
      await resumed.reply;
      expect(resultOf(resumed.lines).reply).toEqual({ success: true, value: "Done." });

      const events = [...sent(asked.lines), ...sent(resumed.lines)];
      const ofTheRun = inFile().filter((line) =>
        isServedRunOf(JSON.parse(line).trace_id as string, TRACE),
      );
      expect(events.map((event) => event.line)).toEqual(ofTheRun);
      expect(events.every((event) => isServedRunOf(event.traceId, TRACE))).toBe(true);
      const types = events.map((event) => typeOf(event.line));
      expect(types[0]).toBe("agentStart");
      expect(types.at(-1)).toBe("agentEnd");
      expect(types).toContain("promptCompletion");
      expect(types).toContain("toolCall");
    });

    it("is not sent to a caller that did not name onLog", async () => {
      const agent = await serve({}, logging.compiledPath("offering"));
      const perry = await parentOn(agent);
      for (const callbacks of [undefined, "onFunctionStart"]) {
        const called = agent.open(
          "/call/greet",
          perry,
          { args: { name: "Ada" } },
          callbacks === undefined ? {} : { callbacks },
        );
        await called.reply;
        expect(linesOf(called.lines, "callback").length).toBeGreaterThan(0);
        expect(sent(called.lines)).toEqual([]);
      }
    });

    it("is not sent to a caller with no scope, though it named onLog", async () => {
      const agent = await serve({}, logging.compiledPath("offering"));
      const { connection } = await agent.connect("stranger");
      const called = agent.open(
        "/call/greet",
        connection,
        { args: { name: "Ada" } },
        { callbacks: "onLog" },
      );
      await called.reply;
      expect(called.lines).toEqual([]);
    });

    it("has no lines when the agent runs with logging off", async () => {
      const agent = await serve();
      const perry = await parentOn(agent);
      const called = agent.open(
        "/call/greet",
        perry,
        { args: { name: "Ada" } },
        { callbacks: "onLog" },
      );
      await called.reply;
      expect(resultOf(called.lines).reply).toEqual({ success: true, value: "Hello, Ada" });
      expect(sent(called.lines)).toEqual([]);
    });
  });

  // The whole path, bytes and all: a real listener, and a caller that
  // reads the stream and posts its decision by hand.
  describe("over HTTP", () => {
    const quiet: Logger = { debug() {}, info() {}, warn() {}, error() {} };
    let server: http.Server | undefined;

    afterEach(() => {
      server?.close();
      server = undefined;
    });

    async function listen(agent: TestAgent): Promise<string> {
      server = startListener({ handler: agent.handler, port: 0, logger: quiet });
      await new Promise((ready) => server!.once("listening", ready));
      return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    }

    const post = (
      address: string,
      route: string,
      connection: ConnectionCredentials,
      body: unknown,
    ) =>
      fetch(`${address}${route}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          [CONNECTION_HEADER]: connection.id,
          Authorization: `Bearer ${connection.secret}`,
        },
        body: JSON.stringify(body),
      });

    it("sends a caller with no scope the bytes it was sent before", async () => {
      const agent = await serve();
      const address = await listen(agent);
      const { connection } = await agent.connect("stranger");
      const response = await post(address, "/call/greet", connection!, { args: { name: "Ada" } });
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("application/json");
      expect(await response.text()).toBe('{"success":true,"value":"Hello, Ada"}\n');
    });

    it("sends a caller with the scope a stream of lines", async () => {
      const agent = await serve();
      const address = await listen(agent);
      const perry = await parentOn(agent);
      const response = await post(address, "/call/greet", perry, { args: { name: "Ada" } });
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("application/x-ndjson");
      const lines = (await response.text()).split("\n").filter((line) => line.trim() !== "");
      expect(JSON.parse(lines[lines.length - 1])).toEqual({
        type: "result",
        reply: { success: true, value: "Hello, Ada" },
      });
      expect(lines.length).toBeGreaterThan(1);
    });

    it("takes a decision while the call's reply is still open", async () => {
      const agent = await serve();
      const address = await listen(agent);
      const perry = await parentOn(agent);
      const response = await post(address, "/call/needsApproval", perry, { args: { what: "x" } });
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let text = "";
      let decided = false;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        text += decoder.decode(value, { stream: true });
        const asked = text
          .split("\n")
          .slice(0, -1)
          .map((line) => JSON.parse(line))
          .find((line) => line.type === "interrupt");
        if (asked && !decided) {
          decided = true;
          const decision = await post(address, "/decisions", perry, {
            interruptId: asked.interruptId,
            outcome: { kind: "approved", value: true },
          });
          expect(decision.status).toBe(204);
          expect(await decision.text()).toBe("");
        }
      }
      const lines = text.split("\n").filter((line) => line.trim() !== "");
      expect(JSON.parse(lines[lines.length - 1])).toEqual({
        type: "result",
        reply: { success: true, value: "done x" },
      });
    });
  });
});
