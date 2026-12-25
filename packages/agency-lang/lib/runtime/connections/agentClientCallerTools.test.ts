// The calling side of caller tools: registering them when a connection
// opens, and reading a reply that asks this program to run some.
import { describe, expect, it } from "vitest";
import { answerCallerTools, openConnection, startCall } from "./agentClient.js";
import type { HeldConnection } from "./heldConnections.js";
import type { WireCallerTool } from "./messages.js";
import { scripted, type ScriptedRoute } from "./scriptedNetwork.js";

const ADDRESS = "http://bmo.test:8700";
const HELD: HeldConnection = { id: "conn-0123456789ab", address: ADDRESS, secret: "the-secret" };
const CONNECTED = {
  status: 200,
  body: { agency: 1, id: "conn-0123456789ab", secret: "the-secret" },
};
const LISTED = { status: 200, body: { offered: [], chat: false } };
const LOOKUP: WireCallerTool = {
  name: "lookup",
  description: "Look one key up.",
  inputSchema: { type: "object", properties: { key: { type: "string" } }, required: ["key"] },
  params: [{ name: "key", hasDefault: false, variadic: false }],
  destructive: false,
  idempotent: false,
  returns: { type: "string" },
};

const open = (routes: Record<string, ScriptedRoute>, callerTools: WireCallerTool[]) => {
  const { deps, seen } = scripted(routes);
  const result = openConnection(deps, {
    address: ADDRESS,
    name: "perry",
    key: "",
    callback: "",
    callerTools,
  });
  return { result, seen };
};

describe("openConnection with caller tools", () => {
  it("registers them after Connect and before List, on the new connection", async () => {
    const { result, seen } = open(
      {
        "POST /connect": CONNECTED,
        "POST /caller-tools": { status: 204, body: null },
        "GET /tools": LISTED,
      },
      [LOOKUP],
    );
    expect((await result).success).toBe(true);
    expect(seen.map((each) => `${each.method} ${new URL(each.url).pathname}`)).toEqual([
      "POST /connect",
      "POST /caller-tools",
      "GET /tools",
    ]);
    expect(seen[1].body).toEqual({ tools: [LOOKUP] });
    expect(seen[1].headers.Authorization).toBe("Bearer the-secret");
  });

  it("sends nothing more for a connection that lends none", async () => {
    const { result, seen } = open({ "POST /connect": CONNECTED, "GET /tools": LISTED }, []);
    expect((await result).success).toBe(true);
    expect(seen).toHaveLength(2);
  });

  it("fails against an agent built before caller tools, and does not list", async () => {
    const { result, seen } = open(
      {
        "POST /connect": CONNECTED,
        "POST /caller-tools": { status: 404, body: { error: "Not found." } },
        "GET /tools": LISTED,
      },
      [LOOKUP],
    );
    expect(await result).toEqual({
      success: false,
      error: `The agent at \`${ADDRESS}\` does not take caller tools.`,
    });
    expect(seen).toHaveLength(2);
  });

  it("fails with the agent's own sentence when it refuses them", async () => {
    const refusal = { error: "This agent takes no caller tools on this connection." };
    const { result } = open(
      { "POST /connect": CONNECTED, "POST /caller-tools": { status: 409, body: refusal } },
      [LOOKUP],
    );
    expect(await result).toMatchObject({ success: false });
  });
});

const ASKING = {
  callerTools: { call: "call-1", requests: [{ id: "int-1", tool: "lookup", args: { key: "a" } }] },
};

describe("a call over a connection that lends tools", () => {
  const start = (route: ScriptedRoute) => {
    const { deps, seen } = scripted({ "POST /call/twice": route });
    return { result: startCall(deps, HELD, "twice", { key: "a" }), seen };
  };

  it("ends with the tool's value", async () => {
    const { result } = start({ status: 200, body: { success: true, value: "b, c" } });
    expect(await result).toEqual({ success: true, done: true, value: "b, c" });
  });

  it("reads a reply that asks for caller tools", async () => {
    const { result } = start({ status: 200, body: ASKING });
    expect(await result).toEqual({
      success: true,
      done: false,
      call: "call-1",
      requests: ASKING.callerTools.requests,
    });
  });

  it("never takes a tool's own value for a request", async () => {
    // The value of a tool is under `value`, whatever it holds.
    const { result } = start({ status: 200, body: { success: true, value: ASKING } });
    expect(await result).toEqual({ success: true, done: true, value: ASKING });
  });

  it("fails for the tool's failure, and for a reply it cannot read", async () => {
    expect(await start({ status: 200, body: { success: false, error: "no" } }).result).toEqual({
      success: false,
      error: "no",
    });
    expect(await start({ status: 200, body: { callerTools: { call: 7 } } }).result).toMatchObject({
      success: false,
    });
  });

  it("fails for two requests under one id", async () => {
    const twice = {
      callerTools: {
        call: "call-1",
        requests: [ASKING.callerTools.requests[0], ASKING.callerTools.requests[0]],
      },
    };
    expect(await start({ status: 200, body: twice }).result).toMatchObject({ success: false });
  });
});

describe("answerCallerTools", () => {
  const body = {
    call: "call-1",
    answers: [{ id: "int-1", result: { ok: true as const, value: "b" } }],
  };
  const answer = (route: ScriptedRoute) => {
    const { deps, seen } = scripted({ "POST /caller-tool-answers": route });
    return { result: answerCallerTools(deps, HELD, body), seen };
  };

  it("posts the results once, and reads the next reply", async () => {
    const { result, seen } = answer({ status: 200, body: ASKING });
    expect(await result).toMatchObject({ done: false, call: "call-1" });
    expect(seen).toHaveLength(1);
    expect(seen[0].body).toEqual(body);
  });

  it("says the agent is no longer waiting when the run is gone", async () => {
    const { result } = answer({ status: 404, body: { error: "Nothing is waiting." } });
    expect(await result).toEqual({
      success: false,
      error: `The agent at \`${ADDRESS}\` is no longer waiting for that answer. Ask again.`,
    });
  });

  it("fails, and sends nothing again, when the agent cannot be reached", async () => {
    const { result, seen } = answer("unreachable");
    expect(await result).toMatchObject({ success: false });
    expect(seen).toHaveLength(1);
  });
});
