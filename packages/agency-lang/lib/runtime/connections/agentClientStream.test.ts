import { describe, expect, it } from "vitest";
import {
  openAnswers,
  openCall,
  openConnection,
  requestScopes,
  sendDecision,
  type AgentClientDeps,
  type ClientFailure,
  type OpenCall,
} from "./agentClient.js";
import type { HeldConnection } from "./heldConnections.js";
import { STREAM_LINE_MAX_BYTES, type StreamLine } from "./messages.js";
import { asLines, scripted, type ScriptedRoute } from "./scriptedNetwork.js";

const ADDRESS = "http://bmo.test:8700";
const held: HeldConnection = { id: "conn-0123456789ab", address: ADDRESS, secret: "s" };

const started: StreamLine = { type: "callback", name: "onNodeStart", data: { nodeName: "a" } };
const ended: StreamLine = { type: "callback", name: "onNodeEnd", data: { nodeName: "a" } };
const done: StreamLine = { type: "result", reply: { success: true, value: "Hello" } };
const asks = {
  type: "interrupt",
  interruptId: "intr-1",
  interrupt: { effect: "std::write", message: "Write?", data: { filename: "a" }, origin: "o" },
};

const greet = { tool: "greet", args: { name: "Ada" } };

function opened(call: OpenCall | ClientFailure): OpenCall {
  if ("success" in call) {
    throw new Error(call.error);
  }
  return call;
}

/** Every line before the last one, and then how the reply ended. */
async function readAll(call: OpenCall | ClientFailure) {
  const { lines, end } = opened(call);
  const read: StreamLine[] = [];
  for await (const line of lines) {
    read.push(line);
  }
  return { read, end: await end };
}

const streamOf = (chunks: string[]): ScriptedRoute => ({ status: 200, chunks });
const callGreet = (deps: AgentClientDeps) => openCall(deps, held, greet);

describe("requestScopes", () => {
  it("returns the scopes the other agent granted", async () => {
    const { deps, seen } = scripted({
      "POST /scopes": { status: 200, body: { scopes: ["parent"] } },
    });
    expect(await requestScopes(deps, held, ["parent"])).toEqual({
      success: true,
      scopes: ["parent"],
    });
    expect(seen[0].body).toEqual({ scopes: ["parent"] });
    expect(seen[0].headers.Authorization).toBe("Bearer s");
  });

  it("grants none when the agent was built before scopes, with no error", async () => {
    const { deps } = scripted({ "POST /scopes": { status: 404, body: { error: "Not found" } } });
    expect(await requestScopes(deps, held, ["parent"])).toEqual({ success: true, scopes: [] });
  });

  it("keeps only the scopes that were asked for and that this version knows", async () => {
    const { deps } = scripted({
      "POST /scopes": { status: 200, body: { scopes: ["parent", "admin"] } },
    });
    expect(await requestScopes(deps, held, ["admin"])).toEqual({ success: true, scopes: [] });
  });

  it("fails when the connection is no longer accepted", async () => {
    const { deps } = scripted({ "POST /scopes": { status: 401, body: { error: "no" } } });
    const result = await requestScopes(deps, held, ["parent"]);
    expect(result.success).toBe(false);
  });
});

describe("what a held connection keeps", () => {
  const routes = (agent?: unknown): Record<string, ScriptedRoute> => ({
    "POST /connect": {
      status: 200,
      body: { agency: 1, id: "conn-0123456789ab", secret: "s", ...(agent ? { agent } : {}) },
    },
    "GET /tools": { status: 200, body: { offered: [], chat: false } },
  });
  const connect = (deps: AgentClientDeps, groups: string[] = []) =>
    openConnection(deps, { address: ADDRESS, name: "perry", key: "", callback: "", groups });

  it("holds the agent's name and the caller's groups, and sends the groups nowhere", async () => {
    const hawk = { name: "Hawk", description: "A coding agent.", avatar: null };
    const { deps, seen } = scripted(routes(hawk));
    const result = await connect(deps, ["daytona"]);
    if (!result.success) {
      throw new Error(result.error);
    }
    expect(result.held.name).toBe("Hawk");
    expect(result.held.groups).toEqual(["daytona"]);
    expect(result.connection.groups).toEqual(["daytona"]);
    expect(result.connection.scopes).toEqual([]);
    expect(JSON.stringify(seen.map((each) => [each.body, each.headers]))).not.toContain("daytona");
  });

  it("holds no name for an agent that did not say one", async () => {
    const { deps } = scripted(routes());
    const result = await connect(deps);
    if (!result.success) {
      throw new Error(result.error);
    }
    expect(result.held.name ?? null).toBeNull();
    expect(result.held.groups ?? []).toEqual([]);
  });
});

describe("openCall", () => {
  it("yields each line in order and then the result", async () => {
    const { deps, seen } = scripted({
      "POST /call/greet": streamOf(asLines([started, ended, done])),
    });
    const { read, end } = await readAll(await callGreet(deps));
    expect(read).toEqual([started, ended]);
    expect(end).toEqual(done);
    expect(seen[0].body).toEqual({ args: { name: "Ada" } });
  });

  it("skips the keep-alive spaces, and reads a line cut across two chunks", async () => {
    const text = JSON.stringify(started);
    const { deps } = scripted({
      "POST /call/greet": streamOf([
        " ",
        " " + text.slice(0, 10),
        text.slice(10) + "\n \n",
        "  " + JSON.stringify(done) + "\n",
      ]),
    });
    const { read, end } = await readAll(await callGreet(deps));
    expect(read).toEqual([started]);
    expect(end).toEqual(done);
  });

  it("skips a callback line it cannot read, and carries on", async () => {
    const { deps } = scripted({
      "POST /call/greet": streamOf([
        ...asLines([started]),
        "{ this is not json\n",
        ...asLines([{ type: "callback", name: 7 }, { type: "somethingNew" }, ended, done]),
      ]),
    });
    const { read, end } = await readAll(await callGreet(deps));
    expect(read).toEqual([started, ended]);
    expect(end).toEqual(done);
  });

  it("fails when the reply ends with neither a result nor a pause", async () => {
    const { deps } = scripted({ "POST /call/greet": streamOf(asLines([started])) });
    const { read, end } = await readAll(await callGreet(deps));
    expect(read).toEqual([started]);
    expect(end).toEqual({
      success: false,
      error: `The agent at \`${ADDRESS}\` stopped before its reply was whole.`,
    });
  });

  it("ends with the pause when the run paused", async () => {
    const paused: StreamLine = {
      type: "interrupted",
      interrupts: [
        {
          type: "interrupt",
          interruptId: "intr-1",
          runId: "run-1",
          effect: "std::write",
          message: "Write?",
          data: {},
          origin: "o",
        },
      ],
    };
    const { deps } = scripted({ "POST /call/greet": streamOf(asLines([paused])) });
    expect((await readAll(await callGreet(deps))).end).toEqual(paused);
  });

  it("reads a plain JSON reply as a call with no lines", async () => {
    const { deps } = scripted({
      "POST /call/greet": { status: 200, body: { success: true, value: "Hello" } },
    });
    const { read, end } = await readAll(await callGreet(deps));
    expect(read).toEqual([]);
    expect(end).toEqual(done);
  });

  it("fails as a plain call does when the request is refused", async () => {
    const { deps } = scripted({
      "POST /call/greet": { status: 400, body: { error: "Not valid arguments for greet" } },
    });
    expect(await callGreet(deps)).toEqual({
      success: false,
      error: "Not valid arguments for greet",
    });
    const gone = scripted({ "POST /call/greet": { status: 401, body: { error: "no" } } });
    expect(await callGreet(gone.deps)).toEqual({
      success: false,
      error: `The agent at \`${ADDRESS}\` no longer accepts this connection. Connect again.`,
    });
  });

  it("stops reading a line that is over the limit, and fails the call", async () => {
    const megabyte = "x".repeat(1024 * 1024);
    const chunks = Array.from(
      { length: STREAM_LINE_MAX_BYTES / megabyte.length + 2 },
      () => megabyte,
    );
    const { deps, seen } = scripted({
      "POST /call/greet": { status: 200, chunks, staysOpen: true },
    });
    const { read, end } = await readAll(await callGreet(deps));
    expect(read).toEqual([]);
    expect(end).toEqual({
      success: false,
      error: `The agent at \`${ADDRESS}\` sent a reply that is too large to read.`,
    });
    expect(seen[0].signal?.aborted).toBe(true);
  });

  it("rejects an interrupt it cannot read when the id can be read, and carries on", async () => {
    const unreadable = { type: "interrupt", interruptId: "intr-9", interrupt: { effect: 5 } };
    const { deps, seen } = scripted({
      "POST /call/greet": streamOf(asLines([unreadable, asks, done])),
      "POST /decisions": { status: 204, body: null },
    });
    const { read, end } = await readAll(await callGreet(deps));
    expect(read).toEqual([asks]);
    expect(end).toEqual(done);
    const decisions = seen.filter((each) => each.url.endsWith("/decisions"));
    expect(decisions.map((each) => each.body)).toEqual([
      {
        interruptId: "intr-9",
        outcome: { kind: "rejected", value: "The caller could not read this interrupt." },
      },
    ]);
  });

  it("fails the call for an interrupt whose id cannot be read", async () => {
    const noId = { type: "interrupt", interrupt: asks.interrupt };
    const { deps, seen } = scripted({
      "POST /call/greet": { status: 200, chunks: asLines([noId, done]), staysOpen: true },
    });
    const { read, end } = await readAll(await callGreet(deps));
    expect(read).toEqual([]);
    expect(end).toEqual({
      success: false,
      error: `The agent at \`${ADDRESS}\` sent an interrupt this version cannot read.`,
    });
    expect(seen[0].signal?.aborted).toBe(true);
  });

  it("names the caller's callbacks and its trace in the headers", async () => {
    const { deps, seen } = scripted({ "POST /call/greet": streamOf(asLines([done])) });
    await readAll(
      await openCall(deps, held, {
        ...greet,
        callbacks: ["onNodeStart", "onToolCallEnd"],
        trace: "trace-1",
      }),
    );
    expect(seen[0].headers["x-agency-callbacks"]).toBe("onNodeStart,onToolCallEnd");
    expect(seen[0].headers["x-agency-trace"]).toBe("trace-1");
  });

  it("sends an empty list for a caller with no callbacks, and no header for every one", async () => {
    const { deps, seen } = scripted({ "POST /call/greet": streamOf(asLines([done])) });
    await readAll(await openCall(deps, held, { ...greet, callbacks: [] }));
    await readAll(await callGreet(deps));
    expect(seen[0].headers["x-agency-callbacks"]).toBe("");
    expect("x-agency-callbacks" in seen[1].headers).toBe(false);
    expect("x-agency-trace" in seen[1].headers).toBe(false);
  });

  it("sends a chat message to the chat route", async () => {
    const { deps, seen } = scripted({ "POST /chat": streamOf(asLines([done])) });
    await readAll(await openCall(deps, held, { tool: "chat", args: { message: "hi" } }));
    expect(seen[0].body).toEqual({ message: "hi" });
  });

  it("drops the request", async () => {
    const { deps, seen } = scripted({
      "POST /call/greet": { status: 200, chunks: asLines([started]), staysOpen: true },
    });
    const call = opened(await callGreet(deps));
    const read: StreamLine[] = [];
    for await (const line of call.lines) {
      read.push(line);
      call.drop();
    }
    expect(read).toEqual([started]);
    expect(seen[0].signal?.aborted).toBe(true);
    expect(await call.end).toEqual({
      success: false,
      error: `The call to the agent at \`${ADDRESS}\` was dropped.`,
    });
  });

  it("throws when the run itself is cancelled", async () => {
    const cancel = new AbortController();
    const network = scripted({
      "POST /call/greet": { status: 200, chunks: asLines([started]), staysOpen: true },
    });
    const call = opened(await openCall({ ...network.deps, signal: cancel.signal }, held, greet));
    for await (const _line of call.lines) {
      cancel.abort(new Error("cancelled"));
    }
    await expect(call.end).rejects.toThrow("cancelled");
  });
});

describe("openAnswers", () => {
  const answers = [{ interruptId: "intr-1", response: { type: "approve" as const } }];

  it("sends the answers and reads the stream that carries on", async () => {
    const { deps, seen } = scripted({ "POST /answers": streamOf(asLines([started, done])) });
    const { read, end } = await readAll(await openAnswers(deps, held, { answers, trace: "t" }));
    expect(read).toEqual([started]);
    expect(end).toEqual(done);
    expect(seen[0].body).toEqual({ answers });
    expect(seen[0].headers["x-agency-trace"]).toBe("t");
  });

  it("fails with one sentence when the agent no longer waits for the answer", async () => {
    const { deps } = scripted({
      "POST /answers": {
        status: 404,
        body: { error: "This agent is no longer waiting for that answer." },
      },
    });
    expect(await openAnswers(deps, held, { answers })).toEqual({
      success: false,
      error: `The agent at \`${ADDRESS}\` is no longer waiting for that answer. Ask again.`,
    });
  });

  it("passes on what the agent said was wrong with the answers", async () => {
    const { deps } = scripted({
      "POST /answers": { status: 409, body: { error: "This agent is still answering." } },
    });
    expect(await openAnswers(deps, held, { answers })).toEqual({
      success: false,
      error: "This agent is still answering.",
    });
  });
});

describe("sendDecision", () => {
  it("posts the outcome for one interrupt", async () => {
    const { deps, seen } = scripted({ "POST /decisions": { status: 204, body: null } });
    const decision = { interruptId: "intr-1", outcome: { kind: "noResponse" as const } };
    expect(await sendDecision(deps, held, decision)).toBe(true);
    expect(seen[0].body).toEqual({ interruptId: "intr-1", outcome: { kind: "noResponse" } });
    expect(seen[0].headers["X-Agency-Connection"]).toBe(held.id);
  });

  it("says the decision was not taken when nobody waits, or nothing answers", async () => {
    const decision = { interruptId: "a", outcome: { kind: "propagated" as const } };
    const gone = scripted({ "POST /decisions": { status: 404, body: { error: "no" } } });
    expect(await sendDecision(gone.deps, held, decision)).toBe(false);
    const down = scripted({ "POST /decisions": "unreachable" });
    expect(await sendDecision(down.deps, held, decision)).toBe(false);
  });
});
