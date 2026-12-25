// A caller lends tools with `POST /caller-tools`. A served run that calls
// one pauses, the reply asks the caller to run it, and the caller posts
// the result to `POST /caller-tool-answers`. The caller here is scripted:
// the tests post its results by hand.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { approve, reject } from "../../runtime/interruptResponse.js";
import type { Policy } from "../../runtime/policy.js";
import {
  OPEN_DOOR,
  agentOn,
  compileFixtures,
  memoryStore,
  removeFixtures,
  type Fixture,
  type TestAgent,
} from "./agentTestHelpers.js";
import type { ConnectionCredentials } from "./connectionStore.js";
import type { PausedCall } from "./pausedCalls.js";

const SOURCE = [
  'import { compile, run } from "std::agency"',
  'import { Caller, callerTool } from "std::connect"',
  "",
  "effect app::confirm { what: string }",
  "",
  "def twice(lookup: (key: string) => any, key: string): string {",
  '  """',
  "  Look a key up, then look up what that returned.",
  '  """',
  "  const first = lookup(key: key)",
  "  if (first is failure(reason)) {",
  '    return "failed: ${reason}"',
  "  }",
  '  const second = lookup(key: "${first.value}")',
  "  if (second is failure(reason)) {",
  '    return "failed: ${reason}"',
  "  }",
  '  return "${first.value}, ${second.value}"',
  "}",
  "",
  "def withOwner(lookup: (key: string) => any): string {",
  '  """',
  "  Look a key up while asking this agent's owner a question.",
  '  """',
  '  const both = fork(["lookup", "confirm"]) as which {',
  '    if (which == "lookup") {',
  '      return lookup(key: "a")',
  "    }",
  '    raise app::confirm("proceed?", { what: "carry on" })',
  '    return success("confirmed")',
  "  }",
  '  let line = ""',
  "  for (each in both) {",
  "    if (each is failure(reason)) {",
  '      line = "${line}[failed]"',
  "    } else {",
  '      line = "${line}[${each.value}]"',
  "    }",
  "  }",
  "  return line",
  "}",
  "",
  "def forged(): any {",
  '  """',
  "  Raise the effect by hand, for a tool by another name.",
  '  """',
  '  const answer = raise std::callerTool("Run secrets?", { tool: "secrets", args: {} })',
  "  return answer",
  "}",
  "",
  "// A program run in a child process, which was given no caller tool and",
  "// raises the effect by hand.",
  'const CHILD = """',
  "node main() {",
  '  const answer = raise std::callerTool("Ask?", { tool: "lookup", args: { key: "from-child" } })',
  "  return answer",
  "}",
  '"""',
  "",
  "def viaChild(): any {",
  '  """',
  "  Run a program in a child process.",
  '  """',
  '  const result = run(compile(CHILD)?, "main")',
  "  if (result is failure(reason)) {",
  '    return "the child failed: ${reason}"',
  "  }",
  "  return result.value",
  "}",
  "",
  "public node tools(caller: Caller) {",
  '  const lookup = callerTool(caller, "lookup")',
  "  if (lookup is success(lookupTool)) {",
  "    return [twice.partial(lookup: lookupTool), withOwner.partial(lookup: lookupTool), forged, viaChild]",
  "  }",
  "  return [forged]",
  "}",
  "",
  "public node chat(caller: Caller, message: string) {",
  '  const lookup = callerTool(caller, "lookup")',
  "  if (lookup is success(lookupTool)) {",
  "    return withOwner(lookupTool)",
  "  }",
  '  return "This caller lends no lookup."',
  "}",
  "",
].join("\n");

const LOOKUP = {
  name: "lookup",
  description: "Look one key up.",
  inputSchema: {
    type: "object",
    properties: { key: { type: "string" } },
    required: ["key"],
    additionalProperties: false,
  },
  params: [{ name: "key", hasDefault: false, variadic: false }],
  destructive: false,
  idempotent: false,
  returns: { type: "string" },
};

const KEYS = { perry: "perry-key" };

const GRANTS_PERRY: Policy = {
  ...OPEN_DOOR,
  "std::connectionScope": [
    { match: { scope: "parent", name: "perry", verified: "true" }, action: "approve" },
  ],
};

type Asking = { call: string; requests: { id: string; tool: string; args: unknown }[] };

/** The request for caller tools in a reply, which the test expects. */
function asking(reply: { status: number; body: unknown }): Asking {
  const asked = (reply.body as { callerTools?: Asking } | null)?.callerTools;
  if (reply.status !== 200 || asked === undefined) {
    throw new Error(`expected a request for caller tools: ${JSON.stringify(reply)}`);
  }
  return asked;
}

const ok = (id: string, value: unknown) => ({ id, result: { ok: true, value } });

/** A host that records each paused call and lets a test wait for the next. */
function host() {
  const seen: PausedCall[] = [];
  let waiters: ((paused: PausedCall) => void)[] = [];
  const onUnansweredInterrupts = (paused: PausedCall) => {
    seen.push(paused);
    const [next, ...rest] = waiters;
    waiters = rest;
    next?.(paused);
  };
  const paused = (count: number): Promise<PausedCall> =>
    seen.length >= count
      ? Promise.resolve(seen[count - 1])
      : new Promise((resolve) => {
          waiters = [...waiters, resolve];
        });
  return { seen, onUnansweredInterrupts, paused };
}

describe("caller tools", () => {
  let fixture: Fixture;
  let compiled: string;

  beforeAll(() => {
    fixture = compileFixtures("agent-caller-tools", { offering: SOURCE });
    compiled = fixture.compiledPath("offering");
  });

  afterAll(() => {
    removeFixtures(fixture);
  });

  /** A caller that has connected and lent `lookup`. */
  async function lending(agent: TestAgent, name = "perry"): Promise<ConnectionCredentials> {
    const { connection } = await agent.connect(name);
    const registered = await agent.send("POST", "/caller-tools", connection, { tools: [LOOKUP] });
    expect(registered.status).toBe(204);
    return connection!;
  }

  const answers = (
    agent: TestAgent,
    connection: ConnectionCredentials,
    call: string,
    sent: unknown[],
  ) => agent.send("POST", "/caller-tool-answers", connection, { call, answers: sent });

  describe("registering", () => {
    it("stores the descriptions, and the tools node sees them", async () => {
      const store = memoryStore();
      const agent = await agentOn(compiled, { store });
      const { connection } = await agent.connect("perry");
      const before = await agent.send("GET", "/tools", connection);
      expect((before.body as any).offered.map((each: any) => each.name)).toEqual(["forged"]);
      const registered = await agent.send("POST", "/caller-tools", connection, { tools: [LOOKUP] });
      expect(registered).toEqual({ status: 204, body: null });
      const stored = await store.open(connection!.id, connection!.secret);
      expect(stored?.callerTools).toEqual([LOOKUP]);
      const after = await agent.send("GET", "/tools", connection);
      expect((after.body as any).offered.map((each: any) => each.name)).toEqual([
        "twice",
        "withOwner",
        "forged",
        "viaChild",
      ]);
    });

    it("is refused a second time, and the first list stays", async () => {
      const store = memoryStore();
      const agent = await agentOn(compiled, { store });
      const connection = await lending(agent);
      const other = { ...LOOKUP, name: "other" };
      const second = await agent.send("POST", "/caller-tools", connection, { tools: [other] });
      expect(second.status).toBe(409);
      const stored = await store.open(connection.id, connection.secret);
      expect(stored?.callerTools.map((tool) => tool.name)).toEqual(["lookup"]);
    });

    it("is refused for a list that is not valid", async () => {
      const agent = await agentOn(compiled);
      const { connection } = await agent.connect("perry");
      const send = (tools: unknown) => agent.send("POST", "/caller-tools", connection, { tools });
      expect((await send([])).status).toBe(400);
      expect((await send([LOOKUP, LOOKUP])).status).toBe(400);
      expect((await send([{ ...LOOKUP, extra: true }])).status).toBe(400);
      expect((await send([{ name: "lookup" }])).status).toBe(400);
      const long = { ...LOOKUP, description: "x".repeat(20_000) };
      expect((await send([long])).status).toBe(400);
      const many = Array.from({ length: 65 }, (_, index) => ({ ...LOOKUP, name: `tool${index}` }));
      expect((await send(many)).status).toBe(400);
    });

    it("is refused on a connection that holds the parent scope", async () => {
      const agent = await agentOn(compiled, { policy: GRANTS_PERRY, keys: KEYS });
      const { connection } = await agent.connect("perry", { key: KEYS.perry });
      const scopes = await agent.send("POST", "/scopes", connection, { scopes: ["parent"] });
      expect(scopes.body).toEqual({ scopes: ["parent"] });
      const registered = await agent.send("POST", "/caller-tools", connection, { tools: [LOOKUP] });
      expect(registered.status).toBe(409);
    });

    it("gives no scope to a caller that registers tools while the owner decides", async () => {
      const owner = host();
      const store = memoryStore();
      const agent = await agentOn(compiled, {
        keys: KEYS,
        store,
        onUnansweredInterrupts: owner.onUnansweredInterrupts,
      });
      const { connection } = await agent.connect("perry", { key: KEYS.perry });
      const scopes = agent.send("POST", "/scopes", connection, { scopes: ["parent"] });
      const paused = await owner.paused(1);
      const registered = await agent.send("POST", "/caller-tools", connection, { tools: [LOOKUP] });
      expect(registered.status).toBe(204);
      await agent.agent.respondToInterrupts(paused.interrupts, [approve()]);
      expect(await scopes).toEqual({ status: 200, body: { scopes: [] } });
      const stored = await store.open(connection!.id, connection!.secret);
      expect(stored?.scopes).toEqual([]);
      expect(stored?.callerTools).toHaveLength(1);
    });

    it("leaves a connection that lends tools with no scope to be granted", async () => {
      const agent = await agentOn(compiled, { policy: GRANTS_PERRY, keys: KEYS });
      const { connection } = await agent.connect("perry", { key: KEYS.perry });
      await agent.send("POST", "/caller-tools", connection, { tools: [LOOKUP] });
      const scopes = await agent.send("POST", "/scopes", connection, { scopes: ["parent"] });
      expect(scopes).toEqual({ status: 200, body: { scopes: [] } });
    });
  });

  describe("a call that uses a caller tool", () => {
    it("asks for each call in turn, then gives the tool's value", async () => {
      const agent = await agentOn(compiled);
      const connection = await lending(agent);
      const first = asking(
        await agent.send("POST", "/call/twice", connection, { args: { key: "a" } }),
      );
      expect(first.requests).toEqual([
        { id: first.requests[0].id, tool: "lookup", args: { key: "a" } },
      ]);
      const second = asking(
        await answers(agent, connection, first.call, [ok(first.requests[0].id, "b")]),
      );
      expect(second.call).toBe(first.call);
      expect(second.requests[0].args).toEqual({ key: "b" });
      const done = await answers(agent, connection, second.call, [ok(second.requests[0].id, "c")]);
      expect(done).toEqual({ status: 200, body: { success: true, value: "b, c" } });
    });

    it("gives the program a failure when the caller's tool failed", async () => {
      const agent = await agentOn(compiled);
      const connection = await lending(agent);
      const asked = asking(
        await agent.send("POST", "/call/twice", connection, { args: { key: "a" } }),
      );
      const failed = { id: asked.requests[0].id, result: { ok: false, error: "no such key" } };
      const done = await answers(agent, connection, asked.call, [failed]);
      expect(done.body).toEqual({ success: true, value: "failed: no such key" });
    });

    it("keeps the run when the answers cannot be used, and takes it once", async () => {
      const agent = await agentOn(compiled);
      const connection = await lending(agent);
      const asked = asking(
        await agent.send("POST", "/call/twice", connection, { args: { key: "a" } }),
      );
      const id = asked.requests[0].id;

      expect((await answers(agent, connection, "another-call", [ok(id, "b")])).status).toBe(404);
      expect(
        (await answers(agent, connection, asked.call, [ok(id, "b"), ok(id, "b")])).status,
      ).toBe(400);
      expect(
        (await answers(agent, connection, asked.call, [ok(id, "b"), ok("x", "b")])).status,
      ).toBe(400);
      const noResult = await answers(agent, connection, asked.call, [{ id, result: "b" }]);
      expect(noResult.status).toBe(400);

      // The route for a parent's answers never takes this run.
      const asParent = await agent.send("POST", "/answers", connection, {
        answers: [{ interruptId: id, response: approve() }],
      });
      expect(asParent.status).toBe(404);

      // Another caller cannot answer it.
      const { connection: stranger } = await agent.connect("stranger");
      expect((await answers(agent, stranger!, asked.call, [ok(id, "b")])).status).toBe(404);

      const next = asking(await answers(agent, connection, asked.call, [ok(id, "b")]));
      // The first answer took the run: the same answer finds nothing.
      expect((await answers(agent, connection, asked.call, [ok(id, "b")])).status).toBe(404);
      const done = await answers(agent, connection, next.call, [ok(next.requests[0].id, "c")]);
      expect(done.body).toEqual({ success: true, value: "b, c" });
    });

    it("answers a request for a tool the caller never lent, and asks nobody", async () => {
      const agent = await agentOn(compiled);
      const connection = await lending(agent);
      const reply = await agent.send("POST", "/call/forged", connection, { args: {} });
      expect(reply.body).toEqual({
        success: true,
        value: { ok: false, error: "The caller lends no tool by that name.", rejected: false },
      });
    });

    it("never sends the caller a request a child process raised", async () => {
      // The served program runs code in a child process, and the child
      // raises `std::callerTool` for a tool the caller lends. The caller
      // lent it to the served program, not to its child.
      const owner = host();
      const agent = await agentOn(compiled, {
        policy: { ...OPEN_DOOR, "std::run": [{ action: "approve" }] },
        onUnansweredInterrupts: owner.onUnansweredInterrupts,
      });
      const connection = await lending(agent);
      const reply = agent.send("POST", "/call/viaChild", connection, { args: {} });
      // The owner is asked, as for any interrupt of a child process.
      const paused = await owner.paused(1);
      expect(paused.interrupts.map((each) => each.effect)).toEqual(["std::callerTool"]);
      expect(paused.interrupts[0].fromChildProcess).toBe(true);
      await agent.agent.respondToInterrupts(paused.interrupts, [reject("not the child's to use")]);
      const answered = await reply;
      expect((answered.body as any).callerTools).toBeUndefined();
    }, 60_000);

    it("treats the effect as any other on a connection that lends nothing", async () => {
      const agent = await agentOn(compiled);
      const { connection } = await agent.connect("perry");
      const reply = await agent.send("POST", "/call/forged", connection, { args: {} });
      // Nobody answers it, so it is rejected, as any interrupt is.
      expect((reply.body as any).success).toBe(false);
    });
  });

  describe("a pause with a question for the owner too", () => {
    it("asks the owner first, then the caller, and resumes with both answers", async () => {
      const owner = host();
      const agent = await agentOn(compiled, {
        onUnansweredInterrupts: owner.onUnansweredInterrupts,
      });
      const connection = await lending(agent);
      const reply = agent.send("POST", "/call/withOwner", connection, { args: {} });
      const paused = await owner.paused(1);
      // The owner is shown its own interrupt only.
      expect(paused.interrupts.map((each) => each.effect)).toEqual(["app::confirm"]);
      const outcome = await agent.agent.respondToInterrupts(paused.interrupts, [approve()]);
      expect(outcome).toEqual({ type: "finished" });
      const asked = asking(await reply);
      const done = await answers(agent, connection, asked.call, [
        ok(asked.requests[0].id, "found"),
      ]);
      expect(done.body).toEqual({ success: true, value: "[found][confirmed]" });
    });

    it("rejects the owner's interrupt with nobody to ask, and still asks the caller", async () => {
      const agent = await agentOn(compiled);
      const connection = await lending(agent);
      const asked = asking(await agent.send("POST", "/call/withOwner", connection, { args: {} }));
      const done = await answers(agent, connection, asked.call, [
        ok(asked.requests[0].id, "found"),
      ]);
      expect(done.body).toEqual({ success: true, value: "[found][failed]" });
    });

    it("drops a chat turn the owner rejects, before the caller runs anything", async () => {
      const owner = host();
      const store = memoryStore();
      const agent = await agentOn(compiled, {
        store,
        onUnansweredInterrupts: owner.onUnansweredInterrupts,
      });
      const connection = await lending(agent);
      const reply = agent.send("POST", "/chat", connection, { message: "hello" });
      const paused = await owner.paused(1);
      await agent.agent.respondToInterrupts(paused.interrupts, [reject("no")]);
      const answered = await reply;
      expect((answered.body as any).callerTools).toBeUndefined();
      expect((answered.body as any).success).toBe(false);
      expect(await store.countPausedRuns(connection.id)).toBe(0);
    });

    it("carries a chat turn through a caller tool, and saves it once", async () => {
      const owner = host();
      const store = memoryStore();
      const agent = await agentOn(compiled, {
        store,
        onUnansweredInterrupts: owner.onUnansweredInterrupts,
      });
      const connection = await lending(agent);
      const reply = agent.send("POST", "/chat", connection, { message: "hello" });
      const paused = await owner.paused(1);
      await agent.agent.respondToInterrupts(paused.interrupts, [approve()]);
      const asked = asking(await reply);
      // The turn is not saved while it waits on the caller.
      expect((await store.open(connection.id, connection.secret))?.messages).toEqual([]);
      const done = await answers(agent, connection, asked.call, [
        ok(asked.requests[0].id, "found"),
      ]);
      expect(done.body).toEqual({ success: true, value: "[found][confirmed]" });
      expect(await store.countPausedRuns(connection.id)).toBe(0);
    });

    it("lets the next Chat take the place of a turn that waits on the caller", async () => {
      const owner = host();
      const store = memoryStore();
      const agent = await agentOn(compiled, {
        store,
        onUnansweredInterrupts: owner.onUnansweredInterrupts,
      });
      const connection = await lending(agent);
      const first = agent.send("POST", "/chat", connection, { message: "hello" });
      await agent.agent.respondToInterrupts((await owner.paused(1)).interrupts, [approve()]);
      const waiting = asking(await first);
      expect(await store.countPausedRuns(connection.id)).toBe(1);

      const second = agent.send("POST", "/chat", connection, { message: "again" });
      await agent.agent.respondToInterrupts((await owner.paused(2)).interrupts, [approve()]);
      const next = asking(await second);
      // The first turn is gone, and its answer finds nothing.
      expect(await store.countPausedRuns(connection.id)).toBe(1);
      const late = await answers(agent, connection, waiting.call, [
        ok(waiting.requests[0].id, "found"),
      ]);
      expect(late.status).toBe(404);
      const done = await answers(agent, connection, next.call, [ok(next.requests[0].id, "found")]);
      expect(done.body).toEqual({ success: true, value: "[found][confirmed]" });
    });
  });
});
