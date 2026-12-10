import { describe, expect, it } from "vitest";
import type { CreatedToolDefinition } from "../createdTool.js";
import {
  AVATAR_MAX_BYTES,
  PROTOCOL_VERSION,
  avatarInfoSchema,
  chatRequestSchema,
  connectReplySchema,
  wireToolSchema,
} from "./messages.js";
import { fromWireTool, toWireTool } from "./wireTool.js";

const definition: CreatedToolDefinition = {
  name: "getWorkouts",
  description: "List workouts in a date range.",
  inputSchema: {
    type: "object",
    properties: { days: { type: "number" }, kind: { type: "string" } },
    required: ["days"],
  },
  params: [
    { name: "days", hasDefault: false, variadic: false },
    { name: "kind", hasDefault: true, variadic: false },
  ],
  markers: { destructive: false, idempotent: true },
};

describe("the wire tool", () => {
  it("survives a round trip", () => {
    expect(fromWireTool(toWireTool(definition))).toEqual(definition);
  });

  it("carries only its own fields", () => {
    const withExtras = {
      ...definition,
      params: [{ name: "days", hasDefault: false, variadic: false, isFunctionTyped: false }],
      markers: { destructive: false, idempotent: true, handoff: true },
    };
    const wire = toWireTool(withExtras);
    expect(Object.keys(wire).sort()).toEqual(
      ["description", "destructive", "idempotent", "inputSchema", "name", "params"].sort(),
    );
    expect(Object.keys(wire.params[0]).sort()).toEqual(["hasDefault", "name", "variadic"]);
  });

  it("refuses a tool with no name", () => {
    const { name: _name, ...nameless } = toWireTool(definition);
    expect(wireToolSchema.safeParse(nameless).success).toBe(false);
  });

  it("refuses a parameter schema that is not an object", () => {
    const wire = { ...toWireTool(definition), inputSchema: { type: "string" } };
    expect(wireToolSchema.safeParse(wire).success).toBe(false);
  });
});

describe("the other messages", () => {
  it("refuses a chat request that carries history", () => {
    expect(chatRequestSchema.safeParse({ message: "hi" }).success).toBe(true);
    expect(chatRequestSchema.safeParse({ message: "hi", messages: [] }).success).toBe(false);
  });

  it("has a connect reply with the protocol version", () => {
    const reply = { agency: PROTOCOL_VERSION, id: "conn-0123456789ab", secret: "s" };
    expect(connectReplySchema.safeParse(reply).success).toBe(true);
    expect(PROTOCOL_VERSION).toBe(1);
  });
});

describe("the agent's identity in a connect reply", () => {
  const reply = { agency: PROTOCOL_VERSION, id: "conn-0123456789ab", secret: "s" };
  const avatar = { type: "image/png", bytes: 1200, hash: "ab".repeat(32) };
  const agentOf = (agent: unknown) => connectReplySchema.parse({ ...reply, agent }).agent;

  it("is read when the reply carries one", () => {
    const agent = { name: "BMO", description: "Knows your workouts.", avatar };
    expect(agentOf(agent)).toEqual(agent);
    expect(agentOf({ ...agent, avatar: null })).toEqual({ ...agent, avatar: null });
  });

  it("is absent from a reply that has none", () => {
    expect(connectReplySchema.parse(reply).agent).toBeUndefined();
  });

  // The identity is extra. A bad one must not cost the caller its connection.
  it("reads as absent when it does not fit, and the reply is still read", () => {
    const agent = { name: "BMO", description: "", avatar: null };
    expect(agentOf({ ...agent, name: "n".repeat(65) })).toBeUndefined();
    expect(agentOf({ ...agent, description: "d".repeat(201) })).toBeUndefined();
    expect(agentOf("BMO")).toBeUndefined();
  });

  it("refuses a picture that is too large, of another type, or has no hash", () => {
    expect(avatarInfoSchema.safeParse(avatar).success).toBe(true);
    expect(avatarInfoSchema.safeParse({ ...avatar, bytes: AVATAR_MAX_BYTES }).success).toBe(true);
    const bad = [
      { ...avatar, bytes: AVATAR_MAX_BYTES + 1 },
      { ...avatar, type: "image/svg+xml" },
      { ...avatar, type: "image/gif" },
      { ...avatar, hash: "not a hash" },
    ];
    for (const each of bad) {
      expect(avatarInfoSchema.safeParse(each).success).toBe(false);
    }
  });
});
