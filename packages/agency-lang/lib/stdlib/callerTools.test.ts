import { describe, expect, it } from "vitest";
import { z } from "zod";
import { AgencyFunction } from "../runtime/agencyFunction.js";
import { CALLER_TOOL_ANSWERS_MAX_BYTES } from "../runtime/connections/messages.js";
import { isFailure, isSuccess } from "../runtime/result.js";
import { MAX_BODY_BYTES } from "../serve/constants.js";
import {
  _callerTool,
  _callerToolAnswer,
  _callerToolRefused,
  _callerToolResult,
  answersThatFit,
  describedCallerTools,
  lentFunctions,
  sameSchema,
} from "./callerTools.js";

function fn(name: string, returns: z.ZodType | null = z.string()): AgencyFunction {
  return AgencyFunction.create(
    {
      name,
      module: "test.agency",
      fn: async () => "ok",
      params: [
        { name: "prefix", hasDefault: false, defaultValue: undefined, variadic: false },
        { name: "key", hasDefault: false, defaultValue: undefined, variadic: false },
      ],
      toolDefinition: {
        name,
        description: "Look one key up.",
        schema: z.object({ prefix: z.string(), key: z.string() }),
      },
      returnSchema: returns === null ? null : () => returns,
    },
    {},
  );
}

describe("lentFunctions", () => {
  it("takes functions, and nothing made from data", () => {
    const lookup = fn("lookup");
    expect(lentFunctions([lookup], 64)).toEqual([lookup]);
    expect(() => lentFunctions([{ name: "lookup", __agencyFunction: true }], 64)).toThrow(
      /Entry 0 of callerTools is not a function/,
    );
    expect(() => lentFunctions(["lookup"], 64)).toThrow(/not a function/);
    expect(() => lentFunctions("lookup", 64)).toThrow(/must be a list/);
  });

  it("refuses two of one name, the name chat, and too many", () => {
    expect(() => lentFunctions([fn("lookup"), fn("lookup")], 64)).toThrow(/Two caller tools/);
    expect(() => lentFunctions([fn("chat")], 64)).toThrow(/cannot be named chat/);
    const many = Array.from({ length: 65 }, (_, index) => fn(`tool${index}`));
    expect(() => lentFunctions(many, 64)).toThrow(/at most 64/);
  });
});

describe("describedCallerTools", () => {
  it("leaves a bound argument out of the schema and the parameters", () => {
    const [described] = describedCallerTools([fn("lookup").partial({ prefix: "secret-prefix" })]);
    expect(described.params.map((param) => param.name)).toEqual(["key"]);
    expect(Object.keys((described.inputSchema as any).properties)).toEqual(["key"]);
    expect(JSON.stringify(described)).not.toContain("secret-prefix");
  });

  it("sends the return schema, or null for a function that declares none", () => {
    expect((describedCallerTools([fn("lookup")])[0].returns as any).type).toBe("string");
    expect(describedCallerTools([fn("lookup", null)])[0].returns).toBeNull();
  });
});

describe("the answer to one request", () => {
  it("sends a plain value and a success as one success", () => {
    expect(_callerToolAnswer("int-1", "a").result).toEqual({ ok: true, value: "a" });
    expect(_callerToolAnswer("int-1", undefined).result).toEqual({ ok: true, value: null });
  });

  it("fails for a value JSON cannot carry", () => {
    const loop: Record<string, unknown> = {};
    loop.self = loop;
    expect(_callerToolAnswer("int-1", loop).result).toMatchObject({ ok: false });
  });

  it("sends a failure's message, and one fixed sentence for a rejection", () => {
    expect(_callerToolRefused("int-1", "no such key").result).toEqual({
      ok: false,
      error: "no such key",
      rejected: false,
    });
    expect(_callerToolRefused("int-1", "the key /etc/passwd is private", true).result).toEqual({
      ok: false,
      error: "The call was not approved.",
      rejected: true,
    });
  });
});

describe("answersThatFit", () => {
  const answer = (id: string, size: number) => ({
    id,
    result: { ok: true as const, value: "x".repeat(size) },
  });

  it("leaves answers that fit as they are", () => {
    const answers = [answer("int-1", 10), answer("int-2", 10)];
    expect(answersThatFit(answers, 1_000)).toEqual(answers);
  });

  it("fails the largest values until the rest fit, and keeps the others", () => {
    const fitted = answersThatFit(
      [answer("int-1", 10), answer("int-2", 5_000), answer("int-3", 3_000)],
      1_000,
    );
    expect(fitted[0]).toEqual(answer("int-1", 10));
    for (const failed of [fitted[1], fitted[2]]) {
      expect(failed.result).toEqual({
        ok: false,
        error: "The tool returned a value that is too large to send.",
        rejected: false,
      });
    }
    expect(fitted.map((each) => each.id)).toEqual(["int-1", "int-2", "int-3"]);
  });

  it("counts bytes, not characters", () => {
    const wide = { id: "int-1", result: { ok: true as const, value: "é".repeat(400) } };
    expect(answersThatFit([wide], 600)[0].result.ok).toBe(false);
  });
});

describe("the limit on one round's answers", () => {
  it("is below what the listener takes in one request", () => {
    expect(CALLER_TOOL_ANSWERS_MAX_BYTES).toBeLessThan(MAX_BODY_BYTES);
  });
});

describe("sameSchema", () => {
  const args = { type: "object", properties: { key: { type: "string" } }, required: ["key"] };

  it("looks past descriptions, key order, and a yes-or-no additionalProperties", () => {
    const described = {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      required: ["key"],
      additionalProperties: false,
      properties: { key: { description: "The key.", type: "string" } },
      type: "object",
    };
    expect(sameSchema(args, described)).toBe(true);
  });

  it("looks past a default, which a type's schema writes on an optional property", () => {
    const times = { anyOf: [{ type: "number" }, { type: "null" }] };
    const lent = { type: "object", properties: { times }, required: [] };
    const typed = {
      type: "object",
      properties: { times: { default: null, ...times } },
      required: [],
    };
    expect(sameSchema(lent, typed)).toBe(true);
  });

  it("tells apart another type, another required list, and one more property", () => {
    expect(sameSchema(args, { ...args, properties: { key: { type: "number" } } })).toBe(false);
    expect(sameSchema(args, { ...args, required: [] })).toBe(false);
    const more = { ...args, properties: { ...args.properties, depth: { type: "number" } } };
    expect(sameSchema(args, more)).toBe(false);
  });
});

describe("_callerToolResult", () => {
  const returns = { type: "string" };

  it("gives the caller's value", () => {
    const result = _callerToolResult("lookup", null, { ok: true, value: "a" });
    expect(isSuccess(result) && result.value).toBe("a");
  });

  it("gives the caller's failure, and keeps that it was a rejection", () => {
    const result = _callerToolResult("lookup", null, { ok: false, error: "no", rejected: true });
    expect(isFailure(result) && [result.error, result.rejected]).toEqual(["no", true]);
  });

  it("fails, and names the rule, when the raise was approved on this side", () => {
    for (const answer of [true, null, undefined, { value: "a" }]) {
      const result = _callerToolResult("lookup", null, answer);
      expect(isFailure(result) && result.error).toMatch(
        /"std::callerTool": \[\{ "action": "propagate" \}\]/,
      );
    }
  });

  it("checks a value against the schema the program gave", () => {
    expect(isSuccess(_callerToolResult("lookup", returns, { ok: true, value: "a" }))).toBe(true);
    const wrong = _callerToolResult("lookup", returns, { ok: true, value: 7 });
    expect(isFailure(wrong) && wrong.error).toMatch(/another shape/);
  });
});

describe("_callerTool", () => {
  const lookup = {
    name: "lookup",
    description: "Look one key up.",
    inputSchema: {
      type: "object",
      properties: { key: { type: "string" } },
      required: ["key"],
      additionalProperties: false,
    },
    params: [{ name: "key", hasDefault: false, defaultValue: undefined, variadic: false }],
    destructive: false,
    idempotent: false,
    returns: { type: "string" },
  };
  const wire = { ...lookup, params: [{ name: "key", hasDefault: false, variadic: false }] };
  const proxy = AgencyFunction.create(
    {
      name: "_callCallerTool",
      module: "stdlib/connect.agency",
      fn: async () => "ok",
      params: [
        { name: "toolName", hasDefault: false, defaultValue: undefined, variadic: false },
        { name: "returns", hasDefault: false, defaultValue: undefined, variadic: false },
        { name: "args", hasDefault: true, defaultValue: {}, variadic: false },
      ],
      toolDefinition: null,
    },
    {},
  );
  const none = { args: null, returns: null };
  const schemaOf = (json: unknown) => ({ toJSONSchema: () => json });

  it("builds a function with the caller's name and description", () => {
    const made = _callerTool({ tools: [wire] }, "lookup", none, proxy);
    expect(made.name).toBe("lookup");
    expect(made.toolDefinition?.description).toBe("Look one key up.");
  });

  it("fails for a name the caller does not lend, and for a caller with no tools", () => {
    expect(() => _callerTool({ tools: [wire] }, "other", none, proxy)).toThrow(/lends no tool/);
    expect(() => _callerTool({}, "lookup", none, proxy)).toThrow(/lends no tool/);
    expect(() => _callerTool({ tools: [{ name: "lookup" }] }, "lookup", none, proxy)).toThrow(
      /lends no tool/,
    );
  });

  it("checks the shape when given both schemas, and refuses one alone", () => {
    const args = schemaOf(wire.inputSchema);
    const returns = schemaOf({ type: "string" });
    expect(_callerTool({ tools: [wire] }, "lookup", { args, returns }, proxy).name).toBe("lookup");
    const otherArgs = schemaOf({ type: "object", properties: { key: { type: "number" } } });
    expect(() =>
      _callerTool({ tools: [wire] }, "lookup", { args: otherArgs, returns }, proxy),
    ).toThrow(/does not take the arguments/);
    const otherReturns = schemaOf({ type: "number" });
    expect(() =>
      _callerTool({ tools: [wire] }, "lookup", { args, returns: otherReturns }, proxy),
    ).toThrow(/does not return/);
    const unsaid = { ...wire, returns: null };
    expect(() => _callerTool({ tools: [unsaid] }, "lookup", { args, returns }, proxy)).toThrow(
      /does not return/,
    );
    expect(() => _callerTool({ tools: [wire] }, "lookup", { args, returns: null }, proxy)).toThrow(
      /both schemas or neither/,
    );
  });
});
