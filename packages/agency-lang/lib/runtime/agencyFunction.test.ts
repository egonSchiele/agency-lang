import { describe, it as baseIt, expect } from "vitest";
import { z } from "zod";
import { AgencyFunction, UNSET, type CallType } from "./agencyFunction.js";
import { callFromOutside } from "./toolInvocation.js";
import { runInTestContext, type Run } from "./asyncContext.js";
import { makeMockCtx } from "./__tests__/testHelpers.js";
import { ThreadStore } from "./state/threadStore.js";
import { CallDepthExceededError } from "./errors.js";
import { shadow } from "./state/shadowMetadata.js";
import { testRun, withTestFrame } from "./__tests__/testHelpers.js";

// These tests call runtime functions that keep a value on the frame.
const it = withTestFrame(baseIt);

/** Build an AgencyFunction from `fn`. By default `fn` takes only the
 *  function's own arguments, and the run every body is handed is dropped.
 *  Pass `fnTakesRun` when `fn` wants the run as its first argument. */
function makeNamedFunction(
  name: string,
  fn: (...args: any[]) => any,
  params: { name: string }[] = [],
  fnTakesRun = false,
) {
  return new AgencyFunction({
    name,
    module: "test.agency",
    fn: fnTakesRun ? fn : (_run: unknown, ...args: any[]) => fn(...args),
    params: params.map((p) => ({
      name: p.name,
      hasDefault: false,
      defaultValue: undefined,
      variadic: false,
    })),
    toolDefinition: null,
  });
}

function makeFunction(
  params: {
    name: string;
    hasDefault?: boolean;
    defaultValue?: unknown;
    variadic?: boolean;
    isFunctionTyped?: boolean;
    aliases?: string[];
  }[],
  fn?: (...args: any[]) => any,
) {
  return new AgencyFunction({
    name: "testFn",
    module: "test.agency",
    // `fn` takes only the function's own arguments. The run is dropped.
    fn: (_run: unknown, ...args: any[]) => (fn ?? (async (...own: unknown[]) => own))(...args),
    params: params.map((p) => ({
      name: p.name,
      hasDefault: p.hasDefault ?? false,
      defaultValue: p.defaultValue,
      variadic: p.variadic ?? false,
      isFunctionTyped: p.isFunctionTyped ?? false,
      aliases: p.aliases,
    })),
    toolDefinition: null,
  });
}

describe("pre-execution tagging (the neverStarted producer)", () => {
  // invoke() tags an argument-binding failure with `preExecution: true`.
  // This is the SOLE source of `neverStarted: true`: the tool loop reads
  // the tag off the thrown error (prompt.ts) and maps it to the
  // neverStarted tier. If this tag stopped being set, a bad-args failure
  // would silently drop to the neutral tier with no test noticing —
  // hence both a positive and a negative case here.
  it("tags a binding failure (unknown named arg) with preExecution:true", async () => {
    const fn = makeFunction([{ name: "x" }]);
    await expect(
      fn.invoke(testRun(), { type: "named", positionalArgs: [], namedArgs: { nope: 1 } }),
    ).rejects.toMatchObject({ preExecution: true });
  });

  it("does NOT tag an in-body throw as preExecution (the body did start)", async () => {
    const fn = makeNamedFunction(
      "boom",
      () => {
        throw new Error("in-body");
      },
      [{ name: "x" }],
    );
    let caught: unknown;
    try {
      await fn.invoke(testRun(), { type: "named", positionalArgs: [], namedArgs: { x: 1 } });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as { preExecution?: boolean }).preExecution).toBeUndefined();
  });
});

describe("namedArguments", () => {
  it("omits padding while keeping explicit values and a variadic array", () => {
    const fn = makeFunction([
      { name: "query" },
      { name: "limit", hasDefault: true },
      { name: "nullable" },
      { name: "explicitUndefined" },
      { name: "values", variadic: true },
    ]);
    expect(fn.namedArguments(["GDP", UNSET, null, undefined, [1, 2]])).toEqual({
      query: "GDP",
      nullable: null,
      explicitUndefined: undefined,
      values: [1, 2],
    });
    expect(fn.namedArguments(["GDP"])).toEqual({ query: "GDP" });
  });

  it("keeps an omitted default before a named variadic in its own slot", async () => {
    const fn = makeFunction([
      { name: "query" },
      { name: "limit", hasDefault: true },
      { name: "values", variadic: true },
    ]);
    expect(await fn.invoke(testRun(), callFromOutside({ query: "GDP", values: [1, 2] }))).toEqual([
      "GDP",
      UNSET,
      [1, 2],
    ]);
  });
});

describe("AgencyFunction", () => {
  describe("positional calls", () => {
    it("passes exact args through", async () => {
      const fn = makeFunction([{ name: "a" }, { name: "b" }]);
      const result = await fn.invoke(testRun(), { type: "positional", args: [1, 2] });
      expect(result).toEqual([1, 2]);
    });

    it("pads missing args with UNSET when defaults exist", async () => {
      const fn = makeFunction([{ name: "a" }, { name: "b", hasDefault: true, defaultValue: 10 }]);
      const result = await fn.invoke(testRun(), { type: "positional", args: [1] });
      expect(result).toEqual([1, UNSET]);
    });

    it("wraps trailing args into array for variadic param", async () => {
      const fn = makeFunction([{ name: "prefix" }, { name: "items", variadic: true }]);
      const result = await fn.invoke(testRun(), { type: "positional", args: [1, 2, 3, 4] });
      expect(result).toEqual([1, [2, 3, 4]]);
    });

    it("does not forward a trailing state arg to _fn", async () => {
      const seen: unknown[][] = [];
      const fn = makeFunction([{ name: "a" }], (...args: unknown[]) => {
        seen.push(args);
        return "ok";
      });
      await fn.invoke(testRun(), { type: "positional", args: [42] });
      // Pre-drop, _fn was called as `_fn(42, undefined)` (length 2).
      // Post-drop, only the resolved args make it through.
      expect(seen[0]).toEqual([42]);
    });

    it("rejects unknown second positional via the type system", async () => {
      const fn = makeFunction([{ name: "a" }]);
      // @ts-expect-error — invoke no longer accepts a second positional.
      await fn.invoke(testRun(), { type: "positional", args: [1] }, { somethingCustom: true });
    });

    it("handles zero params", async () => {
      const fn = makeFunction([]);
      const result = await fn.invoke(testRun(), { type: "positional", args: [] });
      expect(result).toEqual([]);
    });
  });

  describe("call-depth guard", () => {
    const noArgs = { type: "positional" as const, args: [] };

    it("trips CallDepthExceededError on unbounded mutual recursion", async () => {
      const ctx = makeMockCtx();
      ctx.maxCallDepth = 5;
      // foo's body references bar before bar is declared; the arrow only runs
      // at call time (after both exist), so const forward-reference is fine.
      const foo = makeNamedFunction("foo", (run: Run) => bar.invoke(run, noArgs), [], true);
      const bar = makeNamedFunction("bar", (run: Run) => foo.invoke(run, noArgs), [], true);
      await runInTestContext(ctx, ctx.stateStack, ctx.threads, async (run) => {
        await expect(foo.invoke(run, noArgs)).rejects.toBeInstanceOf(CallDepthExceededError);
      });
    });

    it("allows recursion that stays under the limit", async () => {
      const ctx = makeMockCtx();
      ctx.maxCallDepth = 100;
      const countdown: AgencyFunction = makeNamedFunction(
        "countdown",
        (run: Run, n: number) =>
          n <= 0 ? "done" : countdown.invoke(run, { type: "positional", args: [n - 1] }),
        [{ name: "n" }],
        true,
      );
      await runInTestContext(ctx, ctx.stateStack, ctx.threads, async (run) => {
        await expect(countdown.invoke(run, { type: "positional", args: [10] })).resolves.toBe(
          "done",
        );
      });
    });

    it("counts logical depth, not V8 stack (async recursion trips)", async () => {
      const ctx = makeMockCtx();
      ctx.maxCallDepth = 20;
      // Each call awaits before recursing, flattening V8's stack — only the
      // logical depth counter can catch this.
      const self: AgencyFunction = makeNamedFunction(
        "selfAsync",
        async (run: Run) => {
          await Promise.resolve();
          return self.invoke(run, noArgs);
        },
        [],
        true,
      );
      await runInTestContext(ctx, ctx.stateStack, ctx.threads, async (run) => {
        await expect(self.invoke(run, noArgs)).rejects.toBeInstanceOf(CallDepthExceededError);
      });
    });
  });

  describe("named calls", () => {
    it("reorders named args to positional order", async () => {
      const fn = makeFunction([{ name: "a" }, { name: "b" }, { name: "c" }]);
      const result = await fn.invoke(testRun(), {
        type: "named",
        positionalArgs: [],
        namedArgs: { c: 3, a: 1, b: 2 },
      });
      expect(result).toEqual([1, 2, 3]);
    });

    it("mixes positional and named args", async () => {
      const fn = makeFunction([{ name: "a" }, { name: "b" }, { name: "c" }]);
      const result = await fn.invoke(testRun(), {
        type: "named",
        positionalArgs: [1],
        namedArgs: { c: 3, b: 2 },
      });
      expect(result).toEqual([1, 2, 3]);
    });

    it("fills skipped optional params with UNSET", async () => {
      const fn = makeFunction([
        { name: "a" },
        { name: "b", hasDefault: true, defaultValue: 10 },
        { name: "c" },
      ]);
      const result = await fn.invoke(testRun(), {
        type: "named",
        positionalArgs: [],
        namedArgs: { a: 1, c: 3 },
      });
      expect(result).toEqual([1, UNSET, 3]);
    });

    it("pads trailing defaults when named args stop early", async () => {
      const fn = makeFunction([
        { name: "a" },
        { name: "b", hasDefault: true, defaultValue: 10 },
        { name: "c", hasDefault: true, defaultValue: 20 },
      ]);
      const result = await fn.invoke(testRun(), {
        type: "named",
        positionalArgs: [],
        namedArgs: { a: 1 },
      });
      expect(result).toEqual([1, UNSET, UNSET]);
    });

    it("throws on unknown named arg and lists the valid names", async () => {
      const fn = makeFunction([{ name: "a" }, { name: "b", hasDefault: true }]);
      await expect(
        fn.invoke(testRun(), { type: "named", positionalArgs: [], namedArgs: { z: 1 } }),
      ).rejects.toThrow("Unknown named argument 'z' in call to 'testFn'. Valid names: a, b.");
    });

    it("lists the variadic parameter among the valid names", async () => {
      const fn = makeFunction([{ name: "a" }, { name: "rest", variadic: true }]);
      await expect(
        fn.invoke(testRun(), { type: "named", positionalArgs: [], namedArgs: { z: 1 } }),
      ).rejects.toThrow("Valid names: a, rest.");
    });

    it("leaves a function-typed parameter out of the valid names", async () => {
      // The tool schema hides function-typed parameters from the model, so
      // the message must not invite it to pass one.
      const fn = makeFunction([
        { name: "query" },
        { name: "onResult", hasDefault: true, defaultValue: null, isFunctionTyped: true },
      ]);
      await expect(
        fn.invoke(testRun(), { type: "named", positionalArgs: [], namedArgs: { q: 1 } }),
      ).rejects.toThrow("Valid names: query.");
    });

    it("lists only what a partially applied function may still take", async () => {
      const bound = makeFunction([{ name: "a" }, { name: "b" }]).partial({ a: 1 });
      await expect(
        bound.invoke(testRun(), { type: "named", positionalArgs: [], namedArgs: { z: 1 } }),
      ).rejects.toThrow("Valid names: b.");
    });

    it("says a function takes no arguments when nothing is left to pass", async () => {
      const bound = makeFunction([{ name: "a" }]).partial({ a: 1 });
      await expect(
        bound.invoke(testRun(), { type: "named", positionalArgs: [], namedArgs: { z: 1 } }),
      ).rejects.toThrow("Unknown named argument 'z' in call to 'testFn'. It takes no arguments.");
    });

    it("throws on duplicate named arg targeting positional slot", async () => {
      const fn = makeFunction([{ name: "a" }, { name: "b" }]);
      await expect(
        fn.invoke(testRun(), { type: "named", positionalArgs: [1], namedArgs: { a: 2 } }),
      ).rejects.toThrow("conflicts with positional argument");
    });

    it("throws on missing required arg", async () => {
      const fn = makeFunction([{ name: "a" }, { name: "b" }]);
      await expect(
        fn.invoke(testRun(), { type: "named", positionalArgs: [], namedArgs: { a: 1 } }),
      ).rejects.toThrow("Missing required argument 'b'");
    });
  });

  describe("serialization properties", () => {
    it("exposes name and module for serialization", () => {
      const fn = makeFunction([{ name: "a" }]);
      expect(fn.name).toBe("testFn");
      expect(fn.module).toBe("test.agency");
    });
  });

  describe("isAgencyFunction", () => {
    it("returns true for AgencyFunction instances", () => {
      const fn = makeFunction([]);
      expect(AgencyFunction.isAgencyFunction(fn)).toBe(true);
    });

    it("returns false for plain objects", () => {
      expect(AgencyFunction.isAgencyFunction({})).toBe(false);
      expect(AgencyFunction.isAgencyFunction(null)).toBe(false);
      expect(AgencyFunction.isAgencyFunction(42)).toBe(false);
      expect(AgencyFunction.isAgencyFunction("hello")).toBe(false);
    });

    it("returns false for objects with __agencyFunction but wrong value", () => {
      expect(AgencyFunction.isAgencyFunction({ __agencyFunction: "yes" })).toBe(false);
    });

    it("refuses a record with the marker, which has nothing to call", () => {
      const copy = JSON.parse(JSON.stringify(makeFunction([])));
      expect(copy.__agencyFunction).toBe(true);
      expect(AgencyFunction.isAgencyFunction(copy)).toBe(false);
    });
  });

  describe("isBranded", () => {
    it("accepts an instance and refuses anything made from data", () => {
      const fn = makeFunction([]);
      expect(AgencyFunction.isBranded(fn)).toBe(true);
      expect(AgencyFunction.isBranded(fn.rename("other"))).toBe(true);
      expect(AgencyFunction.isBranded({ __agencyFunction: true })).toBe(false);
      expect(AgencyFunction.isBranded({ ...fn })).toBe(false);
      expect(AgencyFunction.isBranded(JSON.parse(JSON.stringify(fn)))).toBe(false);
    });
  });

  describe("the label", () => {
    it("cannot be reassigned, even through any", () => {
      const fn: any = makeFunction([]);
      expect(() => {
        fn.sourceFile = "/elsewhere/other.agency";
      }).toThrow(TypeError);
      expect(() => {
        fn.name = "other";
      }).toThrow(TypeError);
      expect(() => {
        fn.registeredName = "other";
      }).toThrow(TypeError);
      expect(() => {
        Object.defineProperty(fn, "sourceFile", { value: "/elsewhere/other.agency" });
      }).toThrow(TypeError);
      expect(fn.name).not.toBe("other");
      expect(fn.sourceFile).not.toBe("/elsewhere/other.agency");
    });

    it("derive is not reachable from outside the class", () => {
      const fn: any = makeFunction([]);
      expect(fn.derive).toBeUndefined();
      expect(fn.options).toBeUndefined();
    });
  });

  describe("create", () => {
    it("creates instance and registers it in the registry", () => {
      const registry: Record<string, AgencyFunction> = {};
      const fn = AgencyFunction.create(
        {
          name: "add",
          module: "math.agency",
          fn: async () => {},
          params: [],
          toolDefinition: null,
        },
        registry,
      );
      expect(registry["math.agency:add"]).toBe(fn);
      expect(fn.name).toBe("add");
    });
  });
});

describe("partial()", () => {
  it("binds a single param by name", () => {
    const fn = makeFunction([{ name: "a" }, { name: "b" }]);
    const bound = fn.partial({ a: 5 });
    expect(bound.getUnboundParams()).toHaveLength(1);
    expect(bound.getUnboundParams()[0].name).toBe("b");
    expect(bound.params[0].isBound).toBe(true);
    expect(bound.params[0].boundValue).toBe(5);
  });

  it("binds multiple params", () => {
    const fn = makeFunction([{ name: "a" }, { name: "b" }, { name: "c" }]);
    const bound = fn.partial({ a: 1, c: 3 });
    expect(bound.getUnboundParams()).toHaveLength(1);
    expect(bound.getUnboundParams()[0].name).toBe("b");
  });

  it("empty partial returns same instance", () => {
    const fn = makeFunction([{ name: "a" }, { name: "b" }]);
    const same = fn.partial({});
    expect(same).toBe(fn);
  });

  it("throws on unknown param name", () => {
    const fn = makeFunction([{ name: "a" }]);
    expect(() => fn.partial({ z: 5 })).toThrow("Unknown parameter 'z'");
  });

  it("chained partial binds remaining params", () => {
    const fn = makeFunction([{ name: "a" }, { name: "b" }, { name: "c" }]);
    const bound1 = fn.partial({ a: 1 });
    const bound2 = bound1.partial({ c: 3 });
    expect(bound2.getUnboundParams()).toHaveLength(1);
    expect(bound2.getUnboundParams()[0].name).toBe("b");
  });

  it("throws when re-binding an already-bound param", () => {
    const fn = makeFunction([{ name: "a" }, { name: "b" }]);
    const bound = fn.partial({ a: 5 });
    expect(() => bound.partial({ a: 10 })).toThrow("already bound");
  });

  it("binds a variadic param via the named-array form", () => {
    const fn = makeFunction([{ name: "messages", variadic: true }]);
    const bound = fn.partial({ messages: ["hi", "there"] });
    expect(bound.getUnboundParams()).toHaveLength(0);
  });

  it("rejects binding a variadic to a non-array value", () => {
    const fn = makeFunction([{ name: "messages", variadic: true }]);
    expect(() => fn.partial({ messages: "hi" })).toThrow(
      "Variadic parameter 'messages' must be bound to an array",
    );
  });

  // Spec 2026-06-03 §5.5 #47 (runtime half of the test). The type checker
  // rejects this at compile time; the runtime is a backstop for callers
  // that bypass the type checker (generated TS, manual runtime usage).
  it("rejects positional args past the fixed count when variadic is bound by name", async () => {
    const impl = (a: number, rest: number[]) => [a, rest];
    const fn = AgencyFunction.create(
      {
        name: "foo",
        module: "test.agency",
        fn: (_run: unknown, ...args: any[]) => (impl as (...own: any[]) => any)(...args),
        params: [
          { name: "a", hasDefault: false, defaultValue: undefined, variadic: false },
          { name: "rest", hasDefault: false, defaultValue: undefined, variadic: true },
        ],
        toolDefinition: null,
      },
      {},
    );
    await expect(
      fn.invoke(testRun(), {
        type: "named",
        positionalArgs: [1, 2],
        namedArgs: { rest: [3] },
      }),
    ).rejects.toThrow(/Positional argument cannot feed variadic/);
  });

  it("accepts named-variadic binding via invoke (runtime mirror of compile-time test)", async () => {
    const impl = (a: number, rest: number[]) => ({ a, rest });
    const fn = AgencyFunction.create(
      {
        name: "foo",
        module: "test.agency",
        fn: (_run: unknown, ...args: any[]) => (impl as (...own: any[]) => any)(...args),
        params: [
          { name: "a", hasDefault: false, defaultValue: undefined, variadic: false },
          { name: "rest", hasDefault: false, defaultValue: undefined, variadic: true },
        ],
        toolDefinition: null,
      },
      {},
    );
    const out = await fn.invoke(testRun(), {
      type: "named",
      positionalArgs: [],
      namedArgs: { a: 10, rest: [1, 2, 3] },
    });
    expect(out).toEqual({ a: 10, rest: [1, 2, 3] });
  });

  it("invoke on bound function merges args correctly", async () => {
    const impl = (a: number, b: number, c: number) => a + b + c;
    const fn = AgencyFunction.create(
      {
        name: "add3",
        module: "test",
        fn: (_run: unknown, ...args: any[]) => (impl as (...own: any[]) => any)(...args),
        params: [
          { name: "a", hasDefault: false, defaultValue: undefined, variadic: false },
          { name: "b", hasDefault: false, defaultValue: undefined, variadic: false },
          { name: "c", hasDefault: false, defaultValue: undefined, variadic: false },
        ],
        toolDefinition: null,
      },
      {},
    );
    const bound = fn.partial({ a: 10 });
    const result = await bound.invoke(testRun(), { type: "positional", args: [20, 30] });
    expect(result).toBe(60);
  });

  it("invoke on chained partial merges all bound values", async () => {
    const impl = (a: number, b: number, c: number) => a * 100 + b * 10 + c;
    const fn = AgencyFunction.create(
      {
        name: "combine",
        module: "test",
        fn: (_run: unknown, ...args: any[]) => (impl as (...own: any[]) => any)(...args),
        params: [
          { name: "a", hasDefault: false, defaultValue: undefined, variadic: false },
          { name: "b", hasDefault: false, defaultValue: undefined, variadic: false },
          { name: "c", hasDefault: false, defaultValue: undefined, variadic: false },
        ],
        toolDefinition: null,
      },
      {},
    );
    const bound1 = fn.partial({ a: 1 });
    const bound2 = bound1.partial({ c: 3 });
    const result = await bound2.invoke(testRun(), { type: "positional", args: [2] });
    expect(result).toBe(123);
  });

  it("invoke with middle param bound", async () => {
    const impl = (a: number, b: number, c: number) => a * 100 + b * 10 + c;
    const fn = AgencyFunction.create(
      {
        name: "combine",
        module: "test",
        fn: (_run: unknown, ...args: any[]) => (impl as (...own: any[]) => any)(...args),
        params: [
          { name: "a", hasDefault: false, defaultValue: undefined, variadic: false },
          { name: "b", hasDefault: false, defaultValue: undefined, variadic: false },
          { name: "c", hasDefault: false, defaultValue: undefined, variadic: false },
        ],
        toolDefinition: null,
      },
      {},
    );
    const bound = fn.partial({ b: 5 });
    const result = await bound.invoke(testRun(), { type: "positional", args: [1, 3] });
    expect(result).toBe(153);
  });

  it("invoke bound function with named args", async () => {
    const impl = (a: number, b: number, c: number) => a + b + c;
    const fn = AgencyFunction.create(
      {
        name: "add3",
        module: "test",
        fn: (_run: unknown, ...args: any[]) => (impl as (...own: any[]) => any)(...args),
        params: [
          { name: "a", hasDefault: false, defaultValue: undefined, variadic: false },
          { name: "b", hasDefault: false, defaultValue: undefined, variadic: false },
          { name: "c", hasDefault: false, defaultValue: undefined, variadic: false },
        ],
        toolDefinition: null,
      },
      {},
    );
    const bound = fn.partial({ a: 10 });
    const result = await bound.invoke(testRun(), {
      type: "named",
      positionalArgs: [],
      namedArgs: { c: 30, b: 20 },
    });
    expect(result).toBe(60);
  });

  // Spec 2026-06-03 §5.6 #52: after PFA-binding a variadic, the reduced
  // schema no longer carries the variadic's field.
  it("removes the variadic field from the reduced schema after PFA binding", () => {
    const schema = z.object({
      a: z.number(),
      rest: z.array(z.number()),
    });
    const fn = AgencyFunction.create(
      {
        name: "foo",
        module: "test",
        fn: () => {},
        params: [
          { name: "a", hasDefault: false, defaultValue: undefined, variadic: false },
          { name: "rest", hasDefault: false, defaultValue: undefined, variadic: true },
        ],
        toolDefinition: {
          name: "foo",
          description: "Adds.",
          schema,
        },
      },
      {},
    );
    const bound = fn.partial({ rest: [1, 2] });
    const newSchema = bound.toolDefinition!.schema as z.ZodObject<Record<string, z.ZodTypeAny>>;
    expect(Object.keys(newSchema.shape)).toEqual(["a"]);
  });

  it("strips @param lines from tool description", () => {
    const fn = AgencyFunction.create(
      {
        name: "readFile",
        module: "test",
        fn: () => {},
        params: [
          { name: "dir", hasDefault: false, defaultValue: undefined, variadic: false },
          { name: "filename", hasDefault: false, defaultValue: undefined, variadic: false },
        ],
        toolDefinition: {
          name: "readFile",
          description: "Read a file.\n@param dir - The directory\n@param filename - The file",
          schema: {},
        },
      },
      {},
    );
    const bound = fn.partial({ dir: "/foo" });
    expect(bound.toolDefinition!.description).toBe("Read a file.\n@param filename - The file");
  });

  it("keeps a parameter's fenced example when binding another parameter", () => {
    const pathEntry = [
      "@param path - The file. For example:",
      "```text",
      "first",
      "",
      "@param other - inside the example",
      "```",
    ].join("\n");
    const description = `Read a file.\n\n${pathEntry}\n@param other - Actual option.`;
    const fn = AgencyFunction.create(
      {
        name: "readFile",
        module: "test",
        fn: () => {},
        params: [
          { name: "path", hasDefault: false, defaultValue: undefined, variadic: false },
          { name: "other", hasDefault: false, defaultValue: undefined, variadic: false },
        ],
        toolDefinition: { name: "readFile", description, schema: {} },
      },
      {},
    );
    expect(fn.partial({ other: "value" }).toolDefinition!.description).toBe(
      `Read a file.\n\n${pathEntry}`,
    );
    expect(fn.partial({ path: "file.txt" }).toolDefinition!.description).toBe(
      "Read a file.\n\n@param other - Actual option.",
    );
    expect(fn.toolDefinition!.description).toBe(description);
  });
});

describe("describe()", () => {
  it("returns new AgencyFunction with updated description", () => {
    const fn = AgencyFunction.create(
      {
        name: "readFile",
        module: "test",
        fn: () => {},
        params: [{ name: "filename", hasDefault: false, defaultValue: undefined, variadic: false }],
        toolDefinition: {
          name: "readFile",
          description: "Original description",
          schema: {},
        },
      },
      {},
    );
    const described = fn.describe("New description");
    expect(described.toolDefinition!.description).toBe("New description");
    expect(fn.toolDefinition!.description).toBe("Original description");
  });

  it("works on function without toolDefinition", () => {
    const fn = AgencyFunction.create(
      {
        name: "readFile",
        module: "test",
        fn: () => {},
        params: [],
        toolDefinition: null,
      },
      {},
    );
    const described = fn.describe("New description");
    expect(described.toolDefinition!.description).toBe("New description");
    expect(described.toolDefinition!.name).toBe("readFile");
  });

  it("does not mutate original", () => {
    const fn = AgencyFunction.create(
      {
        name: "foo",
        module: "test",
        fn: () => {},
        params: [],
        toolDefinition: { name: "foo", description: "old", schema: {} },
      },
      {},
    );
    fn.describe("new");
    expect(fn.toolDefinition!.description).toBe("old");
  });

  it("empty string clears description", () => {
    const fn = AgencyFunction.create(
      {
        name: "foo",
        module: "test",
        fn: () => {},
        params: [],
        toolDefinition: { name: "foo", description: "old", schema: {} },
      },
      {},
    );
    const described = fn.describe("");
    expect(described.toolDefinition!.description).toBe("");
  });

  it("preserves bound params when describing a partial function", () => {
    const fn = AgencyFunction.create(
      {
        name: "add",
        module: "test",
        fn: (_run: unknown, a: number, b: number) => a + b,
        params: [
          { name: "a", hasDefault: false, defaultValue: undefined, variadic: false },
          { name: "b", hasDefault: false, defaultValue: undefined, variadic: false },
        ],
        toolDefinition: {
          name: "add",
          description: "Add.\n@param a - First\n@param b - Second",
          schema: {},
        },
      },
      {},
    );
    const bound = fn.partial({ a: 5 });
    const described = bound.describe("Adds 5 to a number");
    expect(described.params[0].isBound).toBe(true);
    expect(described.getUnboundParams()).toHaveLength(1);
    expect(described.toolDefinition!.description).toBe("Adds 5 to a number");
  });
});

describe("withParamSchema()", () => {
  const requestSchema = {
    type: "object",
    properties: { n: { type: "number" } },
    required: ["n"],
    additionalProperties: false,
  };
  const twoParams = () =>
    AgencyFunction.create(
      {
        name: "runTool",
        module: "test",
        fn: (_run: unknown, a: number, b: unknown) => [a, b],
        params: [
          { name: "a", hasDefault: false, defaultValue: undefined, variadic: false },
          { name: "b", hasDefault: false, defaultValue: undefined, variadic: false },
        ],
        toolDefinition: {
          name: "runTool",
          description: "Run.",
          schema: z.object({ a: z.number(), b: z.any() }),
        },
      },
      {},
    );
  const jsonSchemaOf = (fn: AgencyFunction): any =>
    (fn.toolDefinition!.schema as z.ZodType).toJSONSchema();

  it("replaces one parameter's schema and keeps the others", () => {
    const fn = twoParams();
    const shaped = fn.withParamSchema("b", requestSchema);
    const schema = jsonSchemaOf(shaped);
    expect(schema.properties.a).toEqual({ type: "number" });
    expect(schema.properties.b.properties.n).toEqual({ type: "number" });
    expect(schema.properties.b.required).toEqual(["n"]);
    expect(jsonSchemaOf(fn).properties.b.properties).toBeUndefined();
  });

  it("validates against the new schema", () => {
    const shaped = twoParams().withParamSchema("b", requestSchema);
    const bSchema = (shaped.toolDefinition!.schema as z.ZodObject).shape.b;
    expect(bSchema.safeParse({ n: 1 }).success).toBe(true);
    expect(bSchema.safeParse('{ "n": 1 }').success).toBe(false);
  });

  it("works after partial() and on the unbound parameter only", () => {
    const bound = twoParams().partial({ a: 1 });
    const schema = jsonSchemaOf(bound.withParamSchema("b", requestSchema));
    expect(Object.keys(schema.properties)).toEqual(["b"]);
    expect(() => bound.withParamSchema("a", requestSchema)).toThrow(/bound parameter 'a'/);
    expect(() => bound.withParamSchema("zz", requestSchema)).toThrow(/parameter 'zz'/);
  });

  it("records the JSON Schema it was given, by parameter name", () => {
    const shaped = twoParams().withParamSchema("b", requestSchema);
    expect(shaped.paramSchemas).toEqual({ b: requestSchema });
    expect(twoParams().paramSchemas).toEqual({});
  });

  it("a second schema for the same parameter replaces the first", () => {
    const other = { type: "string" };
    const shaped = twoParams().withParamSchema("b", requestSchema).withParamSchema("b", other);
    expect(shaped.paramSchemas).toEqual({ b: other });
    expect(jsonSchemaOf(shaped).properties.b).toEqual({ type: "string" });
  });

  it("partial() drops the record entry of a parameter it binds and keeps the rest", () => {
    const aSchema = { type: "integer" };
    const shaped = twoParams().withParamSchema("a", aSchema).withParamSchema("b", requestSchema);
    const bound = shaped.partial({ a: 1 });
    expect(bound.paramSchemas).toEqual({ b: requestSchema });
    expect(jsonSchemaOf(bound).properties.b.properties.n).toEqual({ type: "number" });
  });

  it("rename(), describe(), and preapprove() carry the record", () => {
    const shaped = twoParams().withParamSchema("b", requestSchema);
    expect(shaped.rename("other").paramSchemas).toEqual({ b: requestSchema });
    expect(shaped.describe("d").paramSchemas).toEqual({ b: requestSchema });
    expect(shaped.preapprove().paramSchemas).toEqual({ b: requestSchema });
  });
});

describe("preapprove handler wiring", () => {
  it("invokes via withPushedHandler: handler pushed during call, popped after", async () => {
    const ctx = makeMockCtx();
    let lenDuring = -1;
    const fn = AgencyFunction.create(
      {
        name: "tool",
        module: "test",
        fn: async () => {
          lenDuring = ctx.handlers.length;
          return "x";
        },
        params: [],
        toolDefinition: null,
      },
      {},
    ).preapprove();

    const before = ctx.handlers.length;
    await runInTestContext(ctx, ctx.stateStack, new ThreadStore(), (run) =>
      fn.invoke(run, { type: "positional", args: [] }),
    );
    expect(lenDuring).toBe(before + 1);
    expect(ctx.handlers.length).toBe(before);
  });

  it("pops the preapprove handler even when the body throws", async () => {
    const ctx = makeMockCtx();
    const fn = AgencyFunction.create(
      {
        name: "tool",
        module: "test",
        fn: async () => {
          throw new Error("boom");
        },
        params: [],
        toolDefinition: null,
      },
      {},
    ).preapprove();

    const before = ctx.handlers.length;
    await expect(
      runInTestContext(ctx, ctx.stateStack, new ThreadStore(), (run) =>
        fn.invoke(run, { type: "positional", args: [] }),
      ),
    ).rejects.toThrow("boom");
    expect(ctx.handlers.length).toBe(before);
  });

  it("does not push a handler for non-preapproved functions", async () => {
    const ctx = makeMockCtx();
    let lenDuring = -1;
    const fn = AgencyFunction.create(
      {
        name: "tool",
        module: "test",
        fn: async () => {
          lenDuring = ctx.handlers.length;
        },
        params: [],
        toolDefinition: null,
      },
      {},
    );

    const before = ctx.handlers.length;
    await runInTestContext(ctx, ctx.stateStack, new ThreadStore(), (run) =>
      fn.invoke(run, { type: "positional", args: [] }),
    );
    expect(lenDuring).toBe(before);
  });
});

describe("rename()", () => {
  it("changes both the function name and the tool-definition name", () => {
    const fn = new AgencyFunction({
      name: "read",
      module: "test.agency",
      fn: async (_run: unknown, ...args: unknown[]) => args,
      params: [{ name: "filename", hasDefault: false, defaultValue: undefined, variadic: false }],
      toolDefinition: { name: "read", description: "Read a file", schema: null },
    });
    const renamed = fn.rename("skills_docs_guide");
    expect(renamed.name).toBe("skills_docs_guide");
    expect(renamed.toolDefinition?.name).toBe("skills_docs_guide");
    // Description is preserved.
    expect(renamed.toolDefinition?.description).toBe("Read a file");
    // Original is untouched (immutable copy).
    expect(fn.name).toBe("read");
  });

  it("leaves toolDefinition null when the base has none", () => {
    const fn = new AgencyFunction({
      name: "helper",
      module: "test.agency",
      fn: async () => "ok",
      params: [],
      toolDefinition: null,
    });
    const renamed = fn.rename("renamedHelper");
    expect(renamed.name).toBe("renamedHelper");
    expect(renamed.toolDefinition).toBeNull();
  });

  it("composes with partial/describe and remains invocable under the new name", async () => {
    const fn = new AgencyFunction({
      name: "read",
      module: "test.agency",
      fn: async (_run: unknown, ...args: unknown[]) => args,
      params: [
        { name: "dir", hasDefault: false, defaultValue: undefined, variadic: false },
        { name: "filename", hasDefault: false, defaultValue: undefined, variadic: false },
      ],
      toolDefinition: { name: "read", description: "Read a file", schema: null },
    });
    const tool = fn.partial({ dir: "/tmp" }).describe("docs").rename("skills_tmp");
    expect(tool.name).toBe("skills_tmp");
    expect(tool.toolDefinition?.name).toBe("skills_tmp");
    expect(tool.toolDefinition?.description).toBe("docs");
    // The bound `dir` is still applied when invoked.
    const result = await tool.invoke(testRun(), { type: "positional", args: ["a.txt"] });
    expect(result).toEqual(["/tmp", "a.txt"]);
  });
});

describe("preapprove verdict shape", () => {
  it("auto-approves ordinary interrupts but PASSES on std::guard trips", async () => {
    const ctx = makeMockCtx();
    let handler: any;
    const fn = AgencyFunction.create(
      {
        name: "tool",
        module: "test",
        fn: async () => {
          handler = ctx.handlers[ctx.handlers.length - 1].fn;
          return "x";
        },
        params: [],
        toolDefinition: null,
      },
      {},
    ).preapprove();

    await runInTestContext(ctx, ctx.stateStack, new ThreadStore(), (run) =>
      fn.invoke(run, { type: "positional", args: [] }),
    );
    // A stored handler is called with the run first, then the interrupt.
    // Ordinary interrupt: auto-approved.
    expect((await handler(testRun(), { effect: "std::bash" })).type).toBe("approve");
    // A guard trip: pass — a bare approve would be approve({}), which
    // grants no budget and the trip machinery treats as a runtime
    // error. Budget questions belong to outer handlers or the user.
    expect((await handler(testRun(), { effect: "std::guard" })).type).toBe("pass");
  });

  it("registers with an explicit empty liveGuardIds (above any guard)", async () => {
    const ctx = makeMockCtx();
    let entry: any;
    const fn = AgencyFunction.create(
      {
        name: "tool",
        module: "test",
        fn: async () => {
          entry = ctx.handlers[ctx.handlers.length - 1];
          return "x";
        },
        params: [],
        toolDefinition: null,
      },
      {},
    ).preapprove();

    await runInTestContext(ctx, ctx.stateStack, new ThreadStore(), (run) =>
      fn.invoke(run, { type: "positional", args: [] }),
    );
    expect(entry.liveGuardIds).toEqual([]);
  });
});

describe("parameter aliases: def fetch(baseUrl | url: string)", () => {
  // The alias is a misspelling the tool forgives for a caller whose
  // arguments come from outside the program. It is not a second name. See
  // docs/dev/language/parameter-aliases.md.
  const fetchLike = () =>
    makeFunction([
      { name: "baseUrl", aliases: ["url", "href"] },
      { name: "path", hasDefault: true, defaultValue: "/" },
    ]);
  // The descriptor the tool loop and the served entry build.
  const forgiven = callFromOutside;
  // The descriptor compiled Agency code builds.
  const compiled = (namedArgs: Record<string, unknown>): CallType => ({
    type: "named",
    positionalArgs: [],
    namedArgs,
  });

  describe("a forgiven caller", () => {
    it("receives the value under the parameter's name", async () => {
      const result = await fetchLike().invoke(testRun(), forgiven({ url: "https://a" }));
      expect(result).toEqual(["https://a", UNSET]);
    });

    it("rejects canonical plus alias, naming both keys and the function", async () => {
      await expect(
        fetchLike().invoke(testRun(), forgiven({ baseUrl: "a", url: "b" })),
      ).rejects.toThrow(
        "Both 'baseUrl' and 'url' were given for parameter 'baseUrl' in call to 'testFn'. Pass one.",
      );
    });

    it("rejects two aliases of one parameter", async () => {
      await expect(
        fetchLike().invoke(testRun(), forgiven({ href: "a", url: "b" })),
      ).rejects.toThrow("Both 'href' and 'url' were given for parameter 'baseUrl'");
    });

    it("tags the conflict as a failure that never ran", async () => {
      await expect(
        fetchLike().invoke(testRun(), forgiven({ baseUrl: "a", url: "b" })),
      ).rejects.toMatchObject({ preExecution: true });
    });

    it("drops a null alias key instead of conflicting", async () => {
      const result = await fetchLike().invoke(testRun(), forgiven({ baseUrl: "a", url: null }));
      expect(result).toEqual(["a", UNSET]);
    });

    it("reports an alias beside a positional for the same slot as the positional conflict", async () => {
      await expect(
        fetchLike().invoke(testRun(), {
          type: "named",
          positionalArgs: ["a"],
          namedArgs: { url: "b" },
          forgiveAliases: true,
        }),
      ).rejects.toThrow(
        "Named argument 'baseUrl' conflicts with positional argument at position 1",
      );
    });

    it("binds a variadic through its alias", async () => {
      const fn = makeFunction([
        { name: "first" },
        { name: "rest", variadic: true, aliases: ["items"] },
      ]);
      const result = await fn.invoke(testRun(), forgiven({ first: 1, items: [2, 3] }));
      expect(result).toEqual([1, [2, 3]]);
    });

    it("still refuses a key that is nobody's name, listing canonical names only", async () => {
      await expect(fetchLike().invoke(testRun(), forgiven({ uri: "a" }))).rejects.toThrow(
        "Unknown named argument 'uri' in call to 'testFn'. Valid names: baseUrl, path.",
      );
    });
  });

  describe("a compiled Agency call (no forgiveAliases)", () => {
    it("treats the alias as an error that names the parameter", async () => {
      await expect(fetchLike().invoke(testRun(), compiled({ url: "a" }))).rejects.toThrow(
        "'url' is an alias of 'baseUrl' in call to 'testFn'; use 'baseUrl'.",
      );
    });

    it("tags that error as a failure that never ran", async () => {
      await expect(fetchLike().invoke(testRun(), compiled({ url: "a" }))).rejects.toMatchObject({
        preExecution: true,
      });
    });

    it("accepts the canonical name", async () => {
      expect(await fetchLike().invoke(testRun(), compiled({ baseUrl: "a" }))).toEqual(["a", UNSET]);
    });
  });

  describe(".partial()", () => {
    it("binds by the parameter's name only", () => {
      expect(() => fetchLike().partial({ url: "a" })).toThrow(
        "Unknown parameter 'url' in .partial() call",
      );
    });

    it("after binding the parameter, its alias is an unknown argument", async () => {
      const bound = fetchLike().partial({ baseUrl: "a" });
      await expect(bound.invoke(testRun(), forgiven({ url: "b" }))).rejects.toThrow(
        "Unknown named argument 'url'",
      );
    });
  });

  describe("canonicalizeNamedArgs", () => {
    it("returns the corrected arguments and the corrections without throwing", () => {
      expect(fetchLike().canonicalizeNamedArgs({ url: "a" })).toEqual({
        args: { baseUrl: "a" },
        corrections: [{ from: "url", to: "baseUrl" }],
        conflict: null,
      });
    });

    it("reports a conflict as data and leaves the arguments as given", () => {
      const result = fetchLike().canonicalizeNamedArgs({ baseUrl: "a", url: "b" });
      expect(result.args).toEqual({ baseUrl: "a", url: "b" });
      expect(result.conflict).toContain("Both 'baseUrl' and 'url'");
    });
  });
});

describe("bindRecord (the decorator rebind)", () => {
  const fn = makeFunction([
    { name: "a" },
    { name: "b", hasDefault: true, defaultValue: "d" },
    { name: "rest", variadic: true },
  ]);

  it("binds present keys, UNSET for an absent default, [] for an absent variadic", () => {
    expect(fn.bindRecord({ a: 1 })).toEqual({ a: 1, b: UNSET, rest: [] });
  });

  it("treats null and undefined as the empty record", () => {
    const allDefaulted = makeFunction([{ name: "b", hasDefault: true, defaultValue: "d" }]);
    expect(allDefaulted.bindRecord(null)).toEqual({ b: UNSET });
    expect(allDefaulted.bindRecord(undefined)).toEqual({ b: UNSET });
  });

  it("throws the call's message for a missing required key", () => {
    expect(() => fn.bindRecord({})).toThrow("Missing required argument 'a' in call to 'testFn'");
  });

  it("throws the call's message for an unknown key", () => {
    expect(() => fn.bindRecord({ a: 1, c: 2 })).toThrow(
      "Unknown named argument 'c' in call to 'testFn'",
    );
  });

  it("says to pass call.args when given the call record itself", () => {
    const call = { name: "testFn", args: { a: 1 }, id: "f.agency:testFn", inToolCall: false };
    expect(() => fn.bindRecord(call)).toThrow(
      "block() in 'testFn' was given the call record itself. Pass its arguments: block(call.args).",
    );
  });

  it("keeps the call's message when the record only resembles a call record", () => {
    // Keys name and args, but a number where the arguments would be.
    expect(() => fn.bindRecord({ name: "x", args: 1 })).toThrow("Unknown named argument");
  });

  it("refuses a record that is not an object", () => {
    expect(() => fn.bindRecord(5)).toThrow(
      "block() in 'testFn' takes a record of arguments, got 5",
    );
    expect(() => fn.bindRecord([1])).toThrow(
      "block() in 'testFn' takes a record of arguments, got [1]",
    );
  });

  it("keeps the values it is given for parameters a record cannot carry, wherever they sit", () => {
    const withCallback = makeFunction([{ name: "fn", isFunctionTyped: true }, { name: "n" }]);
    const callback = () => 1;
    expect(withCallback.bindRecord({ n: 1 }, { fn: callback })).toEqual({ fn: callback, n: 1 });
  });

  it("refuses a record that names a kept parameter", () => {
    const withBlock = makeFunction([{ name: "n" }, { name: "body", isFunctionTyped: true }]);
    expect(() => withBlock.bindRecord({ n: 1, body: null }, { body: () => 1 })).toThrow(
      "'body' is a block parameter of 'testFn' and cannot be rebound",
    );
  });
});

describe("sourceFile", () => {
  const shout = (sourceFile?: string | null) =>
    AgencyFunction.create(
      {
        name: "shout",
        module: "agent/shout.agency",
        sourceFile,
        fn: (_run, text: string) => text,
        params: [
          { name: "text", hasDefault: false, defaultValue: undefined, variadic: false },
          { name: "loud", hasDefault: false, defaultValue: undefined, variadic: false },
        ],
        toolDefinition: {
          name: "shout",
          description: "Shout.",
          schema: z.object({ text: z.string(), loud: z.boolean() }),
        },
      },
      {},
    );

  it("is null when none is given", () => {
    expect(shout().sourceFile).toBeNull();
  });

  it("is carried by every derivation", () => {
    const original = shout("/proj/agent/shout.agency");
    const derived = [
      original.partial({ loud: true }),
      original.rename("yell"),
      original.describe("Shout louder."),
      original.preapprove(),
      original.withParamSchema("text", { type: "string" }),
    ];
    expect(derived.map((fn) => fn.sourceFile)).toEqual(
      derived.map(() => "/proj/agent/shout.agency"),
    );
  });
});

describe("the tags of a call's arguments", () => {
  // What the body of the called function was handed: the tags of its
  // arguments, by parameter name.
  function functionThatReportsItsArgTags() {
    return new AgencyFunction({
      name: "testFn",
      module: "test.agency",
      fn: async (run: Run) => ({ ...run.callRecord?.argTags }),
      params: [
        {
          name: "baseUrl",
          hasDefault: false,
          defaultValue: undefined,
          variadic: false,
          aliases: ["url"],
        },
      ],
      toolDefinition: null,
    });
  }

  it("land on the parameter when the caller used the parameter's alias", async () => {
    const before = shadow.on;
    shadow.on = true;
    try {
      // The values bind with the alias forgiven, so the tags must too.
      // Binding the tags without it threw, and the call went on with none.
      const argTags = await functionThatReportsItsArgTags().invoke(testRun(), {
        type: "named",
        positionalArgs: [],
        namedArgs: { url: "https://a" },
        forgiveAliases: true,
        tags: { named: { url: { source: "env" } } },
      });
      expect(argTags).toEqual({ baseUrl: { source: "env" } });
    } finally {
      shadow.on = before;
    }
  });
});
