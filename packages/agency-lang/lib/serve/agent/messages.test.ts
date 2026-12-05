import { describe, expect, it } from "vitest";
import type { CreatedToolDefinition } from "../../runtime/createdTool.js";
import {
  PROTOCOL_VERSION,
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
