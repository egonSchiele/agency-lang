import { describe, expect, it, vi } from "vitest";
import { HANDSHAKE_LIMIT_MS, callTool, describeTool } from "./agentClient.js";
import type { HeldConnection } from "./heldConnections.js";
import { scripted, type ScriptedRoute } from "./scriptedNetwork.js";

const ADDRESS = "http://bmo.test:8700";
const HELD: HeldConnection = { id: "conn-0123456789ab", address: ADDRESS, secret: "the-secret" };
const MAX_NAME = 64;

const wireTool = (overrides: Record<string, unknown> = {}) => ({
  name: "getWorkouts",
  description: "List workouts in a date range.",
  inputSchema: { type: "object", properties: { days: { type: "number" } }, required: ["days"] },
  params: [{ name: "days", hasDefault: false, variadic: false }],
  destructive: false,
  idempotent: true,
  ...overrides,
});

const ok = (body: unknown): ScriptedRoute => ({ status: 200, body });
const unreadable = {
  success: false,
  error: `The agent at \`${ADDRESS}\` sent a tool description this version cannot read.`,
};

describe("describeTool", () => {
  const describe_ = (route: ScriptedRoute, name = "getWorkouts") => {
    const { deps, seen } = scripted({ [`GET /tools/${name}`]: route });
    return { result: describeTool(deps, HELD, name, MAX_NAME), seen };
  };

  it("returns the description the other agent sent", async () => {
    const { result, seen } = describe_(ok(wireTool()));
    expect(await result).toEqual({
      success: true,
      definition: {
        name: "getWorkouts",
        description: "List workouts in a date range.",
        inputSchema: {
          type: "object",
          properties: { days: { type: "number" } },
          required: ["days"],
        },
        params: [{ name: "days", hasDefault: false, variadic: false }],
        markers: { destructive: false, idempotent: true },
      },
    });
    expect(seen[0].headers.Authorization).toBe("Bearer the-secret");
  });

  it("fails when the agent does not offer the tool", async () => {
    const { result } = describe_({ status: 404, body: { error: "no" } });
    expect(await result).toEqual({
      success: false,
      error: `The agent at \`${ADDRESS}\` does not offer a tool named \`getWorkouts\`.`,
    });
  });

  it("refuses a description with another name", async () => {
    const { result } = describe_(ok(wireTool({ name: "read" })));
    expect(await result).toEqual(unreadable);
  });

  it("refuses a parameter schema that is not an object", async () => {
    const { result } = describe_(ok(wireTool({ inputSchema: { type: "string" } })));
    expect(await result).toEqual(unreadable);
  });

  it("refuses a name longer than a tool name may be", async () => {
    const long = "a".repeat(200);
    const { result } = describe_(ok(wireTool({ name: long })), long);
    expect(await result).toEqual(unreadable);
  });

  it("refuses a name with characters a tool name may not have", async () => {
    const odd = "get workouts";
    const { deps } = scripted({ "GET /tools/get%20workouts": ok(wireTool({ name: odd })) });
    expect(await describeTool(deps, HELD, odd, MAX_NAME)).toEqual(unreadable);
  });

  it("refuses two parameters with one name", async () => {
    const twice = [
      { name: "days", hasDefault: false, variadic: false },
      { name: "days", hasDefault: false, variadic: false },
    ];
    const { result } = describe_(ok(wireTool({ params: twice })));
    expect(await result).toEqual(unreadable);
  });

  it("fails when the connection is no longer accepted", async () => {
    const { result } = describe_({ status: 401, body: { error: "no" } });
    expect(await result).toEqual({
      success: false,
      error: `The agent at \`${ADDRESS}\` no longer accepts this connection. Connect again.`,
    });
  });

  it("fails when the agent does not answer in time", async () => {
    vi.useFakeTimers();
    try {
      const { result } = describe_("hangs");
      await vi.advanceTimersByTimeAsync(HANDSHAKE_LIMIT_MS);
      expect(await result).toEqual({
        success: false,
        error: `The agent at \`${ADDRESS}\` did not answer in time.`,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails when nothing answers", async () => {
    const { result } = describe_("unreachable");
    expect(await result).toEqual({
      success: false,
      error: `Could not reach an agent at \`${ADDRESS}\`.`,
    });
  });
});

describe("callTool", () => {
  const call = (route: ScriptedRoute) => {
    const { deps, seen } = scripted({ "POST /call/getWorkouts": route });
    return { result: callTool(deps, HELD, "getWorkouts", { days: 7 }), seen };
  };

  it("sends the arguments and returns the value", async () => {
    const { result, seen } = call(ok({ success: true, value: [1, 2, 3] }));
    expect(await result).toEqual({ success: true, value: [1, 2, 3] });
    expect(seen[0].body).toEqual({ args: { days: 7 } });
    expect(seen[0].headers["X-Agency-Connection"]).toBe("conn-0123456789ab");
  });

  it("returns the other agent's failure message", async () => {
    const { result } = call(ok({ success: false, error: "no workouts" }));
    expect(await result).toEqual({ success: false, error: "no workouts" });
  });

  it("returns what the other agent said was wrong with the arguments", async () => {
    const { result } = call({ status: 400, body: { error: "days: expected number" } });
    expect(await result).toEqual({ success: false, error: "days: expected number" });
  });

  it("fails when the agent stopped offering the tool", async () => {
    const { result } = call({ status: 404, body: { error: "no" } });
    expect(await result).toEqual({
      success: false,
      error: `The agent at \`${ADDRESS}\` does not offer a tool named \`getWorkouts\`.`,
    });
  });

  it("fails when the reply is not a call reply", async () => {
    const { result } = call(ok({ hello: "world" }));
    expect(await result).toEqual({
      success: false,
      error: `The agent at \`${ADDRESS}\` sent a reply this version cannot read.`,
    });
  });

  it("sends a chat message to the chat route", async () => {
    const { deps, seen } = scripted({ "POST /chat": ok({ success: true, value: "hi back" }) });
    const result = await callTool(deps, HELD, "chat", { message: "hi" });
    expect(result).toEqual({ success: true, value: "hi back" });
    expect(seen[0].body).toEqual({ message: "hi" });
  });

  it("tells the network never to follow a redirect", async () => {
    const { result, seen } = call(ok({ success: true, value: 1 }));
    await result;
    expect(seen[0].redirect).toBe("error");
  });

  it("throws when the run itself is cancelled", async () => {
    const controller = new AbortController();
    const { deps } = scripted({ "POST /call/getWorkouts": "hangs" });
    const pending = callTool({ ...deps, signal: controller.signal }, HELD, "getWorkouts", {});
    controller.abort(new Error("cancelled"));
    await expect(pending).rejects.toThrow("cancelled");
  });
});
