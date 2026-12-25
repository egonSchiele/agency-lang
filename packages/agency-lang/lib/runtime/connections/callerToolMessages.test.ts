import { describe, expect, it } from "vitest";
import {
  CALLER_TOOL_BATCH_MAX,
  CALLER_TOOL_MAX_CHARS,
  callerToolAnswersRequestSchema,
  callerToolResultSchema,
  callerToolSchema,
  callerToolsReplySchema,
  callerToolsRequestSchema,
} from "./messages.js";

const LOOKUP = {
  name: "lookup",
  description: "Look one key up.",
  inputSchema: { type: "object", properties: { key: { type: "string" } } },
  params: [{ name: "key", hasDefault: false, variadic: false }],
  destructive: false,
  idempotent: false,
  returns: { type: "string" },
};

describe("a caller tool's description", () => {
  it("is a tool's description with the schema of what it returns", () => {
    expect(callerToolSchema.parse(LOOKUP)).toEqual(LOOKUP);
  });

  it("reads a missing return schema as not said", () => {
    const { returns: _returns, ...unsaid } = LOOKUP;
    expect(callerToolSchema.parse(unsaid).returns).toBeNull();
  });

  it("refuses a key it does not know, and a description that is too long", () => {
    expect(callerToolSchema.safeParse({ ...LOOKUP, secret: "x" }).success).toBe(false);
    const long = { ...LOOKUP, description: "x".repeat(CALLER_TOOL_MAX_CHARS) };
    expect(callerToolSchema.safeParse(long).success).toBe(false);
  });
});

describe("the caller tools request", () => {
  it("takes one tool or more, and no other key", () => {
    expect(callerToolsRequestSchema.safeParse({ tools: [LOOKUP] }).success).toBe(true);
    expect(callerToolsRequestSchema.safeParse({ tools: [] }).success).toBe(false);
    expect(callerToolsRequestSchema.safeParse({ tools: [LOOKUP], scopes: [] }).success).toBe(false);
  });
});

describe("a result", () => {
  it("is a value or an error, and nothing else", () => {
    expect(callerToolResultSchema.parse({ ok: true, value: 1 })).toEqual({ ok: true, value: 1 });
    expect(callerToolResultSchema.parse({ ok: false, error: "no" })).toEqual({
      ok: false,
      error: "no",
      rejected: false,
    });
    for (const other of [true, null, "done", { value: 1 }, { ok: false }, { ok: "true" }]) {
      expect(callerToolResultSchema.safeParse(other).success).toBe(false);
    }
  });

  it("reads a success with no value as a null value", () => {
    // JSON leaves out a key whose value is undefined.
    expect(callerToolResultSchema.safeParse({ ok: true }).success).toBe(true);
  });
});

describe("the reply that asks, and the answers request", () => {
  const request = { id: "int-1", tool: "lookup", args: { key: "a" } };

  it("carries the call's id and at least one request", () => {
    const asking = { callerTools: { call: "call-1", requests: [request] } };
    expect(callerToolsReplySchema.parse(asking)).toEqual(asking);
    const none = { callerTools: { call: "call-1", requests: [] } };
    expect(callerToolsReplySchema.safeParse(none).success).toBe(false);
    // An ordinary reply to a call is not one.
    expect(callerToolsReplySchema.safeParse({ success: true, value: asking }).success).toBe(false);
  });

  it("takes at most a batch of answers", () => {
    const answer = { id: "int-1", result: { ok: true, value: 1 } };
    const one = { call: "call-1", answers: [answer] };
    expect(callerToolAnswersRequestSchema.safeParse(one).success).toBe(true);
    const many = { call: "call-1", answers: Array(CALLER_TOOL_BATCH_MAX + 1).fill(answer) };
    expect(callerToolAnswersRequestSchema.safeParse(many).success).toBe(false);
    expect(callerToolAnswersRequestSchema.safeParse({ ...one, extra: 1 }).success).toBe(false);
  });
});
