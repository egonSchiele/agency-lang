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
  CALLER_TOOL_ID_MAX_CHARS,
  callerToolRoundProblem,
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
  type Answer = Parameters<typeof answersThatFit>[1][number];
  const answer = (id: string, size: number): Answer => ({
    id,
    result: { ok: true, value: "x".repeat(size) },
  });
  const failed = (id: string, size: number, rejected = false): Answer => ({
    id,
    result: { ok: false, error: "e".repeat(size), rejected },
  });
  const TOO_LARGE = "The tool returned a value that is too large to send.";
  const FAILURE_TOO_LARGE = "The tool failed with a message that is too large to send.";
  /** The bytes the posted body takes, wrapper included. */
  const bytes = (body: unknown) => Buffer.byteLength(JSON.stringify(body), "utf8");
  const fit = (answers: Answer[], maxBytes: number) => {
    const fitted = answersThatFit("call-1", answers, maxBytes);
    if ("problem" in fitted) {
      throw new Error(fitted.problem);
    }
    return fitted.body;
  };

  it("leaves a body that fits as it is, even at exactly the limit", () => {
    const answers = [answer("int-1", 200), failed("int-2", 100)];
    const exact = bytes({ call: "call-1", answers });
    expect(fit(answers, exact)).toEqual({ call: "call-1", answers });
    // One byte over: the largest answer is shortened, and the other kept.
    const over = fit(answers, exact - 1);
    expect(over.answers[0].result).toEqual({ ok: false, error: TOO_LARGE, rejected: false });
    expect(over.answers[1]).toEqual(failed("int-2", 100));
  });

  it("shortens the largest answers until the whole body fits, and keeps the others", () => {
    const body = fit([answer("int-1", 10), answer("int-2", 5_000), answer("int-3", 3_000)], 1_000);
    expect(body.answers[0]).toEqual(answer("int-1", 10));
    expect(body.answers[1].result).toEqual({ ok: false, error: TOO_LARGE, rejected: false });
    expect(body.answers[2].result).toEqual({ ok: false, error: TOO_LARGE, rejected: false });
    expect(body.answers.map((each) => each.id)).toEqual(["int-1", "int-2", "int-3"]);
    expect(bytes(body)).toBeLessThanOrEqual(1_000);
  });

  it("shortens a failure too, when it is the largest", () => {
    // A failure larger than a success, both under the limit alone.
    const body = fit([failed("int-1", 5_000), answer("int-2", 4_000)], 8_000);
    expect(body.answers[0].result).toEqual({
      ok: false,
      error: FAILURE_TOO_LARGE,
      rejected: false,
    });
    expect(body.answers[1]).toEqual(answer("int-2", 4_000));
  });

  it("keeps a rejection's flag, and shortens only what needs it", () => {
    const body = fit([failed("int-1", 2_000), failed("int-2", 2_000), failed("int-3", 10)], 1_500);
    expect(
      body.answers.filter(
        (each) => each.result.ok === false && each.result.error === FAILURE_TOO_LARGE,
      ),
    ).toHaveLength(2);
    expect(body.answers[2]).toEqual(failed("int-3", 10));
    const rejection = _callerToolRefused("int-4", "", true);
    expect(fit([rejection], 200).answers).toEqual([rejection]);
  });

  it("counts the bytes of the whole body: Unicode, escapes and many small answers", () => {
    const wide: Answer = { id: "int-1", result: { ok: true, value: "é".repeat(400) } };
    expect(fit([wide], 600).answers[0].result.ok).toBe(false);
    // Each quote is two bytes once escaped.
    const quoted: Answer = { id: "int-1", result: { ok: true, value: '"'.repeat(300) } };
    expect(fit([quoted], 500).answers[0].result.ok).toBe(false);
    // Each answer is under the limit alone, and only the commas and the
    // wrapper put the body over it.
    const many = Array.from({ length: 64 }, (_, index) => answer(`int-${index}`, 100));
    const limit = bytes({ call: "call-1", answers: many }) - 1;
    const fitted = fit(many, limit);
    expect(bytes(fitted)).toBeLessThanOrEqual(limit);
    expect(fitted.answers.filter((each) => !each.result.ok)).toHaveLength(1);
  });

  it("sends nothing when even one sentence each is too large", () => {
    expect(answersThatFit("call-1", [answer("int-1", 10), answer("int-2", 10)], 50)).toEqual({
      problem: "even with every answer cut to one sentence",
    });
  });
});

describe("callerToolRoundProblem", () => {
  const request = (id: string) => ({ id, tool: "lookup", args: {} });
  const round = (seen: string[], ids: string[], call = "call-1") =>
    callerToolRoundProblem({ call: "call-1", seen, step: { call, requests: ids.map(request) } });

  it("takes new ids, round after round", () => {
    expect(round([], ["a"])).toBeNull();
    expect(round(["a"], ["b", "c"])).toBeNull();
  });

  it("refuses an id an earlier round asked for, and a second id for the call", () => {
    expect(round(["a"], ["a", "b"])).toMatch(/asked again/);
    expect(round(["a"], ["b"], "call-2")).toMatch(/two ids/);
  });

  it("refuses an id that is too long, and a call past its limit", () => {
    expect(round([], ["x".repeat(CALLER_TOOL_ID_MAX_CHARS + 1)])).toMatch(/longer than/);
    expect(round([], ["x".repeat(CALLER_TOOL_ID_MAX_CHARS)])).toBeNull();
    const asked = Array.from({ length: 999 }, (_, index) => `id-${index}`);
    expect(round(asked, ["last"])).toBeNull();
    expect(round(asked, ["last", "one-more"])).toMatch(/more than 1000/);
  });

  it("refuses a call id that is too long, on the first reply", () => {
    // On the first round the call id is the reply's own, so it always
    // equals itself: only the length check stops it.
    const first = (call: string) =>
      callerToolRoundProblem({ call, seen: [], step: { call, requests: [request("a")] } });
    expect(first("c".repeat(CALLER_TOOL_ID_MAX_CHARS))).toBeNull();
    expect(first("c".repeat(CALLER_TOOL_ID_MAX_CHARS + 1))).toMatch(/call with an id longer/);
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

  /** An object with one property of each given name, all of one type. */
  const withFields = (type: string) => {
    const names = ["title", "description", "default", "$schema", "required"];
    const properties: Record<string, unknown> = {};
    for (const name of names) {
      properties[name] = { type };
    }
    return { type: "object", properties, required: [...names] };
  };

  it("keeps properties named like a schema's own words", () => {
    expect(sameSchema(withFields("string"), withFields("string"))).toBe(true);
    expect(sameSchema(withFields("string"), withFields("number"))).toBe(false);
    const listOf = (type: string) => ({ type: "array", items: withFields(type) });
    expect(sameSchema(listOf("string"), listOf("number"))).toBe(false);
    const tuple = (type: string) => ({ type: "array", prefixItems: [withFields(type)] });
    expect(sameSchema(tuple("string"), tuple("number"))).toBe(false);
  });

  it("still looks past descriptions inside a property and a list's items", () => {
    const plain = { type: "array", items: withFields("string") };
    const described = {
      type: "array",
      items: {
        ...withFields("string"),
        title: "Row",
        properties: {
          ...withFields("string").properties,
          title: { type: "string", description: "The row's title." },
        },
      },
    };
    expect(sameSchema(plain, described)).toBe(true);
  });

  it("keeps the data in a const or an enum, whatever its keys", () => {
    const constOf = (value: unknown) => ({ const: value });
    expect(sameSchema(constOf({ title: "a" }), constOf({ title: "b" }))).toBe(false);
    expect(sameSchema(constOf({ a: 1, b: 2 }), constOf({ b: 2, a: 1 }))).toBe(true);
    expect(sameSchema({ enum: ["a", "b"] }, { enum: ["a", "c"] })).toBe(false);
    const defaultIn = (value: string) => ({ enum: [{ default: value }] });
    expect(sameSchema(defaultIn("a"), defaultIn("b"))).toBe(false);
  });

  it("keeps a property named __proto__, in properties and in const data", () => {
    // JSON.parse makes `__proto__` an own property, as a schema from the
    // wire has it. An object literal would set the prototype instead.
    const field = (type: string) =>
      JSON.parse(
        `{"type":"object","properties":{"__proto__":{"type":"${type}"}},"required":["__proto__"]}`,
      );
    expect(Object.hasOwn(field("string").properties, "__proto__")).toBe(true);
    expect(sameSchema(field("string"), field("string"))).toBe(true);
    expect(sameSchema(field("string"), field("number"))).toBe(false);
    const constOf = (value: string) => JSON.parse(`{"const":{"__proto__":"${value}"}}`);
    expect(sameSchema(constOf("a"), constOf("a"))).toBe(true);
    expect(sameSchema(constOf("a"), constOf("b"))).toBe(false);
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

  it("tells apart a property named title of another type, in arguments and values", () => {
    const titled = (type: string) => ({
      type: "object",
      properties: { title: { type } },
      required: ["title"],
    });
    const lent = { ...wire, inputSchema: titled("string"), returns: titled("string") };
    const same = { args: schemaOf(titled("string")), returns: schemaOf(titled("string")) };
    expect(_callerTool({ tools: [lent] }, "lookup", same, proxy).name).toBe("lookup");
    const otherArgs = { ...same, args: schemaOf(titled("number")) };
    expect(() => _callerTool({ tools: [lent] }, "lookup", otherArgs, proxy)).toThrow(
      /does not take the arguments/,
    );
    const otherReturns = { ...same, returns: schemaOf(titled("number")) };
    expect(() => _callerTool({ tools: [lent] }, "lookup", otherReturns, proxy)).toThrow(
      /does not return/,
    );
  });
});
