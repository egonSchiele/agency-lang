// A caller asks for a scope with `POST /scopes`. The request is raised as
// `std::connectionScope` in a run of the served program, and the serving
// policy or the agent's owner answers it.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createLogger } from "../../logger.js";
import type { Policy } from "../../runtime/policy.js";
import { approve, reject } from "../../runtime/interruptResponse.js";
import {
  OPEN_DOOR,
  agentOn,
  compileFixtures,
  memoryStore,
  removeFixtures,
  type Fixture,
} from "./agentTestHelpers.js";
import { createAgentHandlerWith } from "./createAgentHandler.js";
import type { PausedCall } from "./pausedCalls.js";
import { holdsScope } from "./scopes.js";

const SOURCE = [
  'import { Caller } from "std::connect"',
  "",
  "def greet(name: string): string {",
  '  """',
  "  Greet someone by name.",
  '  """',
  '  return "Hello, " + name',
  "}",
  "",
  "public node tools(caller: Caller) {",
  "  return [greet]",
  "}",
  "",
].join("\n");

const KEYS = { perry: "perry-key" };

/** Grants `parent` to a verified perry, as the spec's example rule does. */
const GRANTS_PERRY: Policy = {
  ...OPEN_DOOR,
  "std::connectionScope": [
    { match: { scope: "parent", name: "perry", verified: "true" }, action: "approve" },
  ],
};

const APPROVE_ALL: Policy = { "*": [{ action: "approve" }] };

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

describe("asking for a scope", () => {
  let fixture: Fixture;
  let compiled: string;

  beforeAll(() => {
    fixture = compileFixtures("agent-scopes", { offering: SOURCE });
    compiled = fixture.compiledPath("offering");
  });

  afterAll(() => {
    removeFixtures(fixture);
  });

  const ask = { scopes: ["parent"] };

  it("is granted by a rule in the serving policy, and stored on the connection", async () => {
    const store = memoryStore();
    const agent = await agentOn(compiled, { policy: GRANTS_PERRY, keys: KEYS, store });
    const { connection } = await agent.connect("perry", { key: KEYS.perry });
    const reply = await agent.send("POST", "/scopes", connection, ask);
    expect(reply).toEqual({ status: 200, body: { scopes: ["parent"] } });
    const stored = await store.open(connection!.id, connection!.secret);
    expect(stored?.scopes).toEqual(["parent"]);
    expect(holdsScope(stored!, "parent")).toBe(true);
  });

  it("is not granted with no rule and nobody to ask", async () => {
    const agent = await agentOn(compiled, { keys: KEYS });
    const { connection } = await agent.connect("perry", { key: KEYS.perry });
    const reply = await agent.send("POST", "/scopes", connection, ask);
    expect(reply).toEqual({ status: 200, body: { scopes: [] } });
  });

  it("asks the owner when no rule answers, and the owner's approval grants it", async () => {
    const owner = host();
    const agent = await agentOn(compiled, {
      keys: KEYS,
      onUnansweredInterrupts: owner.onUnansweredInterrupts,
    });
    const { connection } = await agent.connect("perry", { key: KEYS.perry });
    const reply = agent.send("POST", "/scopes", connection, ask);
    const paused = await owner.paused(1);
    expect(paused.call).toEqual({ type: "scopes" });
    expect(paused.interrupts).toHaveLength(1);
    expect(paused.interrupts[0].effect).toBe("std::connectionScope");
    expect(paused.interrupts[0].data).toEqual({
      name: "perry",
      verified: true,
      sameUser: false,
      address: "10.0.0.2",
      scope: "parent",
    });
    await agent.agent.respondToInterrupts(paused.interrupts, [approve()]);
    expect(await reply).toEqual({ status: 200, body: { scopes: ["parent"] } });
  });

  it("is not granted when the owner rejects", async () => {
    const owner = host();
    const agent = await agentOn(compiled, {
      keys: KEYS,
      onUnansweredInterrupts: owner.onUnansweredInterrupts,
    });
    const { connection } = await agent.connect("perry", { key: KEYS.perry });
    const reply = agent.send("POST", "/scopes", connection, ask);
    const paused = await owner.paused(1);
    await agent.agent.respondToInterrupts(paused.interrupts, [reject()]);
    expect(await reply).toEqual({ status: 200, body: { scopes: [] } });
  });

  // A name nobody proved is not an identity to hand the agent to.
  it("answers an unverified caller with none at once, and tells nobody", async () => {
    const owner = host();
    const agent = await agentOn(compiled, {
      policy: { ...APPROVE_ALL, "std::connectionScope": [{ action: "approve" }] },
      onUnansweredInterrupts: owner.onUnansweredInterrupts,
    });
    const { connection } = await agent.connect("perry");
    const reply = await agent.send("POST", "/scopes", connection, ask);
    expect(reply).toEqual({ status: 200, body: { scopes: [] } });
    expect(owner.seen).toEqual([]);
  });

  // An approve-all policy approves what the agent does. It does not hand
  // the agent to a caller.
  it('is not granted by a "*" rule: the owner is asked', async () => {
    const owner = host();
    const agent = await agentOn(compiled, {
      policy: APPROVE_ALL,
      keys: KEYS,
      onUnansweredInterrupts: owner.onUnansweredInterrupts,
    });
    const { connection } = await agent.connect("perry", { key: KEYS.perry });
    const reply = agent.send("POST", "/scopes", connection, ask);
    const paused = await owner.paused(1);
    await agent.agent.respondToInterrupts(paused.interrupts, [reject()]);
    expect(await reply).toEqual({ status: 200, body: { scopes: [] } });
  });

  it('is not granted by a "*" rule when nobody can be asked', async () => {
    const agent = await agentOn(compiled, { policy: APPROVE_ALL, keys: KEYS });
    const { connection } = await agent.connect("perry", { key: KEYS.perry });
    const reply = await agent.send("POST", "/scopes", connection, ask);
    expect(reply).toEqual({ status: 200, body: { scopes: [] } });
  });

  it("can be granted to a caller that runs as the same user", async () => {
    const handle = await createAgentHandlerWith(
      compiled,
      {
        policy: {
          ...OPEN_DOOR,
          "std::connectionScope": [{ match: { sameUser: "true" }, action: "approve" }],
        },
        store: memoryStore(),
        logger: createLogger("error"),
      },
      { listKey: "the-list-key" },
    );
    const request = { address: "127.0.0.1", method: "POST", signal: new AbortController().signal };
    const connected = await handle.handle({
      ...request,
      path: "/connect",
      body: { name: "anyone", key: "the-list-key" },
    });
    const { id, secret } = connected.body as { id: string; secret: string };
    const reply = await handle.handle({
      ...request,
      path: "/scopes",
      body: ask,
      connection: { id, secret },
    });
    expect(reply).toEqual({ status: 200, body: { scopes: ["parent"] } });
  });

  it("never grants a scope it does not know, and raises nothing for one", async () => {
    const owner = host();
    const agent = await agentOn(compiled, {
      policy: { ...OPEN_DOOR, "std::connectionScope": [{ action: "approve" }] },
      keys: KEYS,
      onUnansweredInterrupts: owner.onUnansweredInterrupts,
    });
    const { connection } = await agent.connect("perry", { key: KEYS.perry });
    const mixed = await agent.send("POST", "/scopes", connection, {
      scopes: ["admin", "parent", "parent"],
    });
    expect(mixed.body).toEqual({ scopes: ["parent"] });
    const unknown = await agent.send("POST", "/scopes", connection, { scopes: ["admin"] });
    expect(unknown.body).toEqual({ scopes: [] });
    expect(owner.seen).toEqual([]);
  });

  it("replaces what the connection holds when asked again", async () => {
    const store = memoryStore();
    const agent = await agentOn(compiled, { policy: GRANTS_PERRY, keys: KEYS, store });
    const { connection } = await agent.connect("perry", { key: KEYS.perry });
    await agent.send("POST", "/scopes", connection, ask);
    const again = await agent.send("POST", "/scopes", connection, { scopes: [] });
    expect(again.body).toEqual({ scopes: [] });
    const stored = await store.open(connection!.id, connection!.secret);
    expect(holdsScope(stored!, "parent")).toBe(false);
  });

  it("refuses a request that is not a list of scopes, or has no connection", async () => {
    const agent = await agentOn(compiled, { policy: GRANTS_PERRY, keys: KEYS });
    const { connection } = await agent.connect("perry", { key: KEYS.perry });
    expect((await agent.send("POST", "/scopes", connection, { scopes: "parent" })).status).toBe(
      400,
    );
    expect((await agent.send("POST", "/scopes", connection, { ...ask, more: 1 })).status).toBe(400);
    expect((await agent.send("POST", "/scopes", undefined, ask)).status).toBe(401);
  });

  // If the request's run had the caller as its parent, the caller would
  // answer its own request.
  it("asks the owner again, and not the caller, when a caller that holds it asks again", async () => {
    const owner = host();
    const agent = await agentOn(compiled, {
      keys: KEYS,
      onUnansweredInterrupts: owner.onUnansweredInterrupts,
    });
    const { connection } = await agent.connect("perry", { key: KEYS.perry });
    const first = agent.send("POST", "/scopes", connection, ask);
    await agent.agent.respondToInterrupts((await owner.paused(1)).interrupts, [approve()]);
    expect((await first).body).toEqual({ scopes: ["parent"] });

    const second = agent.open("/scopes", connection, ask);
    const paused = await owner.paused(2);
    expect(second.lines).toEqual([]);
    await agent.agent.respondToInterrupts(paused.interrupts, [approve()]);
    const reply = await second.reply;
    expect(reply).toEqual({ status: 200, body: { scopes: ["parent"] } });
    expect(second.lines).toEqual([]);
  });
});
