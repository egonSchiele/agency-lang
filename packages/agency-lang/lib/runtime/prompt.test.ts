import { describe, it, expect, vi } from "vitest";
import { SmolError } from "smoltalk";
import { _internal } from "./prompt.js";
import {
  DEFAULT_TOOL_RESULT_CHARS,
  stringifyToolResult,
  capToolResultForLlm,
  spillSettings,
  assertUniqueToolNames,
  unwrapToolResultForLlm,
  failureTier,
  TIER_SUFFIX,
  MAX_TOOL_FAILURES,
} from "./toolInvocation.js";
import { AgencyCancelledError, LLMCallError, makeAbortCause, readCause } from "./errors.js";
import { RuntimeContext } from "./state/context.js";
import { meteredDispatch } from "./recordPaidUsage.js";
import type { GraphState } from "./types.js";
import type { Run } from "./asyncContext.js";
import { inFrameOf, makeMockCtx } from "./__tests__/testHelpers.js";
import { findOutput, findOutputSource, spillPath } from "./toolOutputStore.js";
import { GlobalStore } from "./state/globalStore.js";

describe("failureTier", () => {
  const f = (over: { destructiveRan?: boolean; neverStarted?: boolean }) => over;

  it("returns destructive when destructiveRan, even alongside neverStarted", () => {
    expect(failureTier(f({ destructiveRan: true }))).toBe("destructive");
    expect(failureTier(f({ destructiveRan: true, neverStarted: true }))).toBe("destructive");
  });

  it("returns neverStarted when only neverStarted", () => {
    expect(failureTier(f({ neverStarted: true }))).toBe("neverStarted");
  });

  it("returns idempotent when the tool is idempotent and nothing more specific", () => {
    expect(failureTier(f({}), { idempotent: true })).toBe("idempotent");
    // destructiveRan still wins over an idempotent marker.
    expect(failureTier(f({ destructiveRan: true }), { idempotent: true })).toBe("destructive");
  });

  it("returns neutral otherwise, including a legacy failure with undefined fields", () => {
    expect(failureTier(f({}))).toBe("neutral");
    expect(failureTier({})).toBe("neutral");
  });

  it("has a distinct suffix for every tier", () => {
    const suffixes = new Set(Object.values(TIER_SUFFIX));
    expect(suffixes.size).toBe(4);
  });

  it("MAX_TOOL_FAILURES is the documented circuit-breaker cap", () => {
    expect(MAX_TOOL_FAILURES).toBe(10);
  });
});

describe("assertUniqueToolNames", () => {
  it("accepts a list of distinct tool names", () => {
    expect(() => assertUniqueToolNames([{ name: "read" }, { name: "write" }])).not.toThrow();
  });

  it("accepts an empty list", () => {
    expect(() => assertUniqueToolNames([])).not.toThrow();
  });

  it("throws naming the duplicate (the skillsDir/read regression)", () => {
    // Four skillsDir tools used to all be named `read` (read.partial keeps
    // the base name), which Anthropic rejects with an opaque 400.
    expect(() =>
      assertUniqueToolNames([
        { name: "read" },
        { name: "read" },
        { name: "read" },
        { name: "write" },
      ]),
    ).toThrow(/Duplicate tool name\(s\).*"read" \(×3\)/s);
  });

  it("points at .rename() in the message", () => {
    expect(() => assertUniqueToolNames([{ name: "x" }, { name: "x" }])).toThrow(/\.rename\(/);
  });
});

describe("unwrapToolResultForLlm", () => {
  const success = (value: unknown) => ({
    __type: "resultType",
    success: true,
    value,
  });

  it("unwraps a success Result to its value (string)", () => {
    expect(unwrapToolResultForLlm(success("hi"), "myTool")).toBe("hi");
  });

  it("unwraps a success Result to its value (object)", () => {
    expect(unwrapToolResultForLlm(success({ moduleId: "x" }), "myTool")).toEqual({ moduleId: "x" });
  });

  it("substitutes the no-value message when a success holds null/undefined", () => {
    expect(unwrapToolResultForLlm(success(null), "myTool")).toBe(
      "myTool ran successfully but did not return a value",
    );
    expect(unwrapToolResultForLlm(success(undefined), "myTool")).toBe(
      "myTool ran successfully but did not return a value",
    );
  });

  it("preserves legitimate falsy success values (false, 0, empty string)", () => {
    expect(unwrapToolResultForLlm(success(false), "myTool")).toBe(false);
    expect(unwrapToolResultForLlm(success(0), "myTool")).toBe(0);
    expect(unwrapToolResultForLlm(success(""), "myTool")).toBe("");
  });

  it("passes plain values through unchanged", () => {
    expect(unwrapToolResultForLlm("plain", "myTool")).toBe("plain");
    const obj = { a: 1 };
    expect(unwrapToolResultForLlm(obj, "myTool")).toBe(obj);
  });

  it("passes a failure Result through unchanged (handled upstream)", () => {
    const fail = { __type: "resultType", success: false, error: "boom" };
    expect(unwrapToolResultForLlm(fail, "myTool")).toBe(fail);
  });
});

describe("stringifyToolResult", () => {
  it("passes strings through unchanged", () => {
    expect(stringifyToolResult("hello")).toBe("hello");
  });

  it("JSON-stringifies objects/arrays", () => {
    expect(stringifyToolResult({ a: 1 })).toBe('{"a":1}');
    expect(stringifyToolResult([1, 2])).toBe("[1,2]");
  });

  it("falls back to String() on circular structures", () => {
    const a: any = {};
    a.self = a;
    // Does not throw; returns some string representation.
    expect(typeof stringifyToolResult(a)).toBe("string");
  });

  it("falls back to String() on values JSON.stringify turns into undefined", () => {
    // JSON.stringify returns undefined (without throwing) for these; a
    // raw TS interrupt can reject with any value, and the capped
    // rejection path reads .length off this result.
    expect(typeof stringifyToolResult(Symbol("denied"))).toBe("string");
    expect(typeof stringifyToolResult(() => {})).toBe("string");
    expect(typeof stringifyToolResult(undefined)).toBe("string");
  });
});

describe("capToolResultForLlm", () => {
  function withRun<T>(fn: (run: Run) => T): T {
    const ctx = makeMockCtx();
    return inFrameOf(ctx, ctx.stateStack, fn);
  }
  const page = { name: "longPage", module: "page.agency", registeredName: "longPage" };
  const reader = { name: "readSpill", module: "stdlib/spill.agency", registeredName: "readSpill" };
  const spillOver = (run: Run, over: number) => spillSettings(run, over, {});
  const storedEntries = (run: Run) =>
    (run.globals.get(GlobalStore.INTERNAL_MODULE, "__toolOutput")?.entries ?? []).length;
  const savedPath = (notice: string) => /saved as a file: (\S+) \(read it/.exec(notice)![1];
  const savedName = (notice: string) => savedPath(notice).split("/").pop()!;

  it("saves a spilled tool result under the tool name and its first string argument", () => {
    withRun((run) => {
      const args = { n: 3, url: "https://x.test/doc" };
      const out = capToolResultForLlm("a".repeat(5000), 10000, spillOver(run, 500), page, args);
      expect(findOutputSource(run, savedName(out as string))).toBe("longPage https://x.test/doc");
      expect(out).toContain('[Output of "longPage https://x.test/doc" too long');
    });
  });

  it("uses the tool name alone when no argument is a string", () => {
    withRun((run) => {
      const out = capToolResultForLlm("a".repeat(5000), 10000, spillOver(run, 500), page, { n: 3 });
      expect(findOutputSource(run, savedName(out as string))).toBe("longPage");
    });
  });

  it("returns the original value untouched when within the limits", () => {
    withRun((run) => {
      const obj = { big: "x".repeat(100) };
      // Object under the limits → returned as-is (object identity), so
      // smoltalk serializes it exactly as before — no behavior change.
      expect(capToolResultForLlm(obj, 1000, null, page, {})).toBe(obj);
      expect(capToolResultForLlm(obj, 1000, spillOver(run, 500), page, {})).toBe(obj);
      expect(capToolResultForLlm("short", 1000, spillOver(run, 500), page, {})).toBe("short");
    });
  });

  it("cuts an over-limit result when spilling is off, even with the readers offered", () => {
    withRun((run) => {
      // Only spillToolResultsOver turns spilling on.
      expect(spillSettings(run, undefined, {})).toBeNull();
      const out = capToolResultForLlm("a".repeat(5000), 100, null, page, {}) as string;
      expect(out.length).toBeLessThanOrEqual(100);
      expect(out.startsWith("a")).toBe(true);
      expect(out).toMatch(/\[tool result truncated: showing \d+ of 5000 chars\]$/);
      expect(storedEntries(run)).toBe(0);
    });
  });

  it("gives the start of the result alone when the cap is too small for the marker", () => {
    expect(capToolResultForLlm("a".repeat(5000), 30, null, page, {})).toBe("a".repeat(30));
  });

  it("cuts a reader's own result with the slice note when spilling is off", () => {
    withRun((run) => {
      const out = capToolResultForLlm("a".repeat(5000), 1000, null, reader, {}) as string;
      expect(out.length).toBeLessThanOrEqual(1000);
      expect(out).toContain("of 5000 chars]");
      expect(out).toContain("read a smaller slice with offset and limit");
      expect(storedEntries(run)).toBe(0);
    });
  });

  it("saves a result over the spill value though it is under the limit", () => {
    withRun((run) => {
      const text = "a".repeat(30_000);
      const out = capToolResultForLlm(text, 100_000, spillOver(run, 20_000), page, {}) as string;
      expect(out).toContain("30000 characters");
      const name = savedName(out);
      expect(findOutput(run, name)).toBe(text);
      expect(out).toContain(`saved as a file: ${spillPath(run.ctx.host, name)} `);
      expect(out).not.toContain("readSpill");
    });
  });

  it("saves a result over the limit though it is under the spill value", () => {
    withRun((run) => {
      const text = "a".repeat(30_000);
      const out = capToolResultForLlm(text, 20_000, spillOver(run, 50_000), page, {}) as string;
      expect(findOutput(run, savedName(out))).toBe(text);
      expect(out).not.toContain("tool result truncated");
    });
  });

  it("fits the notice under the limit", () => {
    withRun((run) => {
      const text = Array.from({ length: 5000 }, (_, index) => `line ${index}`).join("\n");
      const out = capToolResultForLlm(text, 500, spillOver(run, 100), page, {}) as string;
      expect(out.length).toBeLessThanOrEqual(500);
      expect(findOutput(run, savedName(out))).toBe(text);
    });
  });

  it("saves with no limit, and does not cut the notice", () => {
    withRun((run) => {
      const out = capToolResultForLlm("a".repeat(5000), 0, spillOver(run, 100), page, {}) as string;
      expect(findOutput(run, savedName(out))).toBe("a".repeat(5000));
      expect(storedEntries(run)).toBe(1);
    });
  });

  it("cuts a reader's own result at the spill value instead of saving a second copy", () => {
    withRun((run) => {
      const out = capToolResultForLlm("a".repeat(5000), 100_000, spillOver(run, 1000), reader, {});
      expect((out as string).length).toBeLessThanOrEqual(1000);
      expect(out).toContain("read a smaller slice with offset and limit");
      expect(storedEntries(run)).toBe(0);
    });
  });

  it("saves an over-limit object indented, so readSpill and grepSpill have lines", () => {
    withRun((run) => {
      const big = { data: "y".repeat(5000), more: [1, 2] };
      const out = capToolResultForLlm(big, 100_000, spillOver(run, 100), page, {}) as string;
      expect(findOutput(run, savedName(out))).toBe(JSON.stringify(big, null, 2));
    });
  });

  it("names the path and no tool, so it does not depend on the call's tools", () => {
    withRun((run) => {
      const out = capToolResultForLlm("a".repeat(5000), 100_000, spillOver(run, 100), page, {});
      const path = savedPath(out as string);
      expect(path).toBe(spillPath(run.ctx.host, savedName(out as string)));
      expect(out).not.toContain("readSpill");
      expect(out).not.toContain("grepSpill");
    });
  });

  it("cap of 0 disables the cap (returns original)", () => {
    const huge = "z".repeat(1_000_000);
    expect(capToolResultForLlm(huge, 0, null, page, {})).toBe(huge);
  });

  it("non-finite cap (Infinity) disables the cap", () => {
    const huge = "z".repeat(1_000_000);
    expect(capToolResultForLlm(huge, Infinity, null, page, {})).toBe(huge);
  });

  it("default cap is 100000 characters", () => {
    expect(DEFAULT_TOOL_RESULT_CHARS).toBe(100_000);
    const justOver = "q".repeat(DEFAULT_TOOL_RESULT_CHARS + 1);
    const out = capToolResultForLlm(justOver, DEFAULT_TOOL_RESULT_CHARS, null, page, {}) as string;
    expect(out.length).toBeLessThanOrEqual(DEFAULT_TOOL_RESULT_CHARS);
    expect(out).toContain("tool result truncated");
    const under = "q".repeat(DEFAULT_TOOL_RESULT_CHARS);
    expect(capToolResultForLlm(under, DEFAULT_TOOL_RESULT_CHARS, null, page, {})).toBe(under);
  });
});

describe("spillSettings", () => {
  function withRun<T>(fn: (run: Run) => T): T {
    const ctx = makeMockCtx();
    return inFrameOf(ctx, ctx.stateStack, fn);
  }
  it("is off when the option is unset, 0, or negative", () => {
    withRun((run) => {
      expect(spillSettings(run, undefined, {})).toBeNull();
      expect(spillSettings(run, 0, {})).toBeNull();
      expect(spillSettings(run, -1, {})).toBeNull();
    });
  });

  it("is on above 0, whatever tools the call has", () => {
    withRun((run) => {
      expect(spillSettings(run, 20_000, {})?.over).toBe(20_000);
    });
  });

  it("refuses a value set with setLlmOptions", () => {
    withRun((run) => {
      expect(() => spillSettings(run, undefined, { spillToolResultsOver: 20_000 })).toThrow(
        "spillToolResultsOver is set per llm() call, not with setLlmOptions.",
      );
    });
  });
});

describe("armCallTimeout", () => {
  it("aborts with a callTimeout cause after limitMs", () => {
    vi.useFakeTimers();
    const { signal, dispose } = _internal.armCallTimeout(undefined, 1000);
    expect(signal!.aborted).toBe(false);
    vi.advanceTimersByTime(1000);
    expect(signal!.aborted).toBe(true);
    expect(readCause(signal!)?.kind).toBe("callTimeout");
    expect((readCause(signal!) as { limitMs: number }).limitMs).toBe(1000);
    dispose();
    vi.useRealTimers();
  });

  it("limitMs <= 0 with no parent returns undefined (no cast lie)", () => {
    const { signal } = _internal.armCallTimeout(undefined, 0);
    expect(signal).toBeUndefined();
  });

  it("limitMs <= 0 with a parent passes it through", () => {
    const parent = new AbortController().signal;
    const { signal } = _internal.armCallTimeout(parent, 0);
    expect(signal).toBe(parent);
  });
});

describe("runWithRetry", () => {
  const policy = {
    retries: 2,
    timeout: 0,
    backoff: { initial: 1, factor: 2, max: 10 },
    validationRetries: 0,
  };
  const noHooks = { onRetry: async () => {}, onTimeout: async () => {}, onError: async () => {} };
  // Test normalizer: read status off a SmolError, else just the message.
  const normalize = (err: unknown) => {
    if (err instanceof SmolError && err.status !== undefined) {
      return { status: err.status, message: err.message };
    }
    if (err instanceof Error) {
      return { message: err.message };
    }
    return { message: String(err) };
  };

  it("retries a transient error then succeeds; onLLMRetry fires per retry", async () => {
    let calls = 0;
    const fired: Array<{ attempt: number; maxRetries: number; reason: string; delayMs: number }> =
      [];
    const dispatch = async () => {
      if (calls < 2) {
        calls += 1;
        throw new Error("ECONNRESET");
      }
      return "ok";
    };
    const hooks = {
      onRetry: (d: { attempt: number; maxRetries: number; reason: string; delayMs: number }) => {
        fired.push(d);
      },
      onTimeout: async () => {},
      onError: async () => {},
    };

    const result = await _internal.runWithRetry(dispatch, policy, undefined, hooks, normalize);

    expect(result).toBe("ok");
    expect(fired.map((f) => f.reason)).toEqual(["connectionLost", "connectionLost"]);
    expect(fired[0]).toMatchObject({ attempt: 1, maxRetries: 2 });
    expect(fired[1].delayMs).toBeGreaterThanOrEqual(fired[0].delayMs);
  });

  it("throws a terminal error with the provider's kind and code, and fires onError with them", async () => {
    const events: unknown[] = [];
    const hooks = {
      ...noHooks,
      onError: (event: unknown) => {
        events.push(event);
      },
    };
    const quota = new SmolError("Usage limit reached.", { status: 429 });
    const dispatch = async () => {
      throw quota;
    };
    const normalizeQuota = () => ({
      kind: "quota" as const,
      status: 429,
      code: "subscription_sharing_usage_limit_exceeded",
      message: "Usage limit reached.",
    });
    const thrown = await _internal
      .runWithRetry(dispatch, policy, undefined, hooks, normalizeQuota)
      .catch((err: unknown) => err);
    expect(thrown).toBeInstanceOf(LLMCallError);
    expect((thrown as LLMCallError).message).toBe("Usage limit reached.");
    expect((thrown as LLMCallError).cause).toBe(quota);
    expect((thrown as LLMCallError).data).toMatchObject({
      attempts: 1,
      kind: "quota",
      code: "subscription_sharing_usage_limit_exceeded",
    });
    expect(events).toEqual([
      {
        attempts: 1,
        message: "Usage limit reached.",
        status: 429,
        kind: "quota",
        code: "subscription_sharing_usage_limit_exceeded",
        param: undefined,
      },
    ]);
  });

  it("fires onError once when the retries run out", async () => {
    const events: Array<{ attempts: number; message: string }> = [];
    const hooks = {
      ...noHooks,
      onError: (event: { attempts: number; message: string }) => {
        events.push(event);
      },
    };
    const dispatch = async () => {
      throw new SmolError("503", { status: 503 });
    };
    await expect(
      _internal.runWithRetry(dispatch, policy, undefined, hooks, normalize),
    ).rejects.toThrow(/after 3 attempts/);
    expect(events).toHaveLength(1);
    expect(events[0].attempts).toBe(3);
    expect(events[0].message).toMatch(/after 3 attempts/);
  });

  it("rethrows a terminal circular-schema 400 ENRICHED (wiring for enrichSchemaLimitationError)", async () => {
    // Pins the prompt.ts terminal-branch wiring, not just the pure helper:
    // reverting `throw enrichSchemaLimitationError(err) ?? err` back to
    // `throw err` fails this test.
    const dispatch = async () => {
      throw new SmolError(
        "Circular reference detected in schema definitions: __schema0 -> __schema0.",
        { status: 400 },
      );
    };
    const promise = _internal.runWithRetry(dispatch, policy, undefined, noHooks, normalize);
    await expect(promise).rejects.toThrow(/recursive types as structured-output contracts/);
    await expect(promise).rejects.toThrow(/parseJSON/);
  });

  it("surfaces a plain Error (→ Failure) classified by reason after exhausting retries", async () => {
    const dispatch = async () => {
      throw new SmolError("503", { status: 503 });
    };

    // A plain Error (NOT an AgencyAbort), so the catch ladder converts it to a
    // Failure instead of aborting the run. Reason is in the message.
    const promise = _internal.runWithRetry(dispatch, policy, undefined, noHooks, normalize);
    await expect(promise).rejects.toThrow(/serverError/);
    await expect(promise).rejects.not.toHaveProperty("agencyCause");
  });

  it("#9 never swallows a user cancel during the backoff sleep", async () => {
    const ac = new AbortController();
    const dispatch = async () => {
      throw new Error("ECONNRESET");
    };
    const hooks = {
      onRetry: () => {
        ac.abort(new AgencyCancelledError(undefined, makeAbortCause({ kind: "userInterrupt" })));
      },
      onTimeout: async () => {},
      onError: async () => {},
    };

    const promise = _internal.runWithRetry(dispatch, policy, ac.signal, hooks, normalize);

    await expect(promise).rejects.toSatisfy((e: unknown) => readCause(e)?.kind === "userInterrupt");
  });

  it("#8 timeout with retries:0 fires onLLMTimeout once, no retry, surfaces", async () => {
    vi.useFakeTimers();
    const timeoutPolicy = {
      retries: 0,
      timeout: 20,
      backoff: policy.backoff,
      validationRetries: 0,
    };
    let timeouts = 0;
    const dispatch = (signal: AbortSignal | undefined) => {
      return new Promise((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason));
      });
    };
    const hooks = {
      onRetry: async () => {},
      onTimeout: () => {
        timeouts += 1;
      },
      onError: async () => {},
    };

    const promise = _internal.runWithRetry(dispatch, timeoutPolicy, undefined, hooks, normalize);
    // Attach the rejection handler BEFORE advancing timers so the rejection
    // (which fires during advanceTimersByTimeAsync) is never momentarily unhandled.
    // The exhausted timeout surfaces as a plain Error (→ Failure), not an abort.
    const settled = expect(promise).rejects.toThrow(/timeout|exceeded/);
    await vi.advanceTimersByTimeAsync(20);
    await settled;
    expect(timeouts).toBe(1);
    vi.useRealTimers();
  });

  it("#10 a retried timeout fires onLLMTimeout BEFORE onLLMRetry", async () => {
    vi.useFakeTimers();
    const order: string[] = [];
    let calls = 0;
    const dispatch = (signal: AbortSignal | undefined) => {
      if (calls === 0) {
        calls += 1;
        return new Promise((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(signal.reason));
        });
      }
      return Promise.resolve("ok");
    };
    const hooks = {
      onRetry: () => {
        order.push("retry");
      },
      onTimeout: () => {
        order.push("timeout");
      },
      onError: async () => {},
    };
    const timeoutPolicy = {
      retries: 1,
      timeout: 20,
      backoff: { initial: 1, factor: 2, max: 5 },
      validationRetries: 0,
    };

    const promise = _internal.runWithRetry(dispatch, timeoutPolicy, undefined, hooks, normalize);
    await vi.advanceTimersByTimeAsync(30);
    await promise;

    expect(order).toEqual(["timeout", "retry"]);
    vi.useRealTimers();
  });

  it("the exhaustion message reads 'attempt(s)', not 'retries' (so retries:0 reads correctly)", async () => {
    const zeroRetryPolicy = {
      retries: 0,
      timeout: 0,
      backoff: policy.backoff,
      validationRetries: 0,
    };
    const dispatch = async () => {
      throw new SmolError("503", { status: 503 });
    };
    await expect(
      _internal.runWithRetry(dispatch, zeroRetryPolicy, undefined, noHooks, normalize),
    ).rejects.toThrow(/after 1 attempt/);

    // retries:2 + always-failing → 3 attempts (1 initial + 2 retries).
    await expect(
      _internal.runWithRetry(dispatch, policy, undefined, noHooks, normalize),
    ).rejects.toThrow(/after 3 attempts/);
  });

  it("parent abort with a non-callTimeout cause wins a race with callTimeout", async () => {
    // Regression: previously, if AbortSignal.any saw `callTimeout` before the
    // parent's `userInterrupt`, the loop rethrew the `callTimeout` error and
    // the real cancel cause was masked. The fix surfaces the parent's cause.
    const parent = new AbortController();
    // Pre-abort the parent with a userInterrupt — the dispatch will see a
    // signal that's already aborted with TWO causes racing (parent +
    // callTimeout). We want the parent's cause to win.
    parent.abort(new AgencyCancelledError(undefined, makeAbortCause({ kind: "userInterrupt" })));

    const dispatch = (signal: AbortSignal | undefined) => {
      // Reject with whatever cause the composed signal carries. With the
      // parent already aborted, signal.reason may be either cause depending
      // on AbortSignal.any's ordering — the loop must still propagate the
      // parent's cause.
      return new Promise((_resolve, reject) => {
        if (signal?.aborted) reject(signal.reason);
        else signal?.addEventListener("abort", () => reject(signal.reason));
      });
    };

    await expect(
      _internal.runWithRetry(dispatch, policy, parent.signal, noHooks, normalize),
    ).rejects.toSatisfy((e: unknown) => readCause(e)?.kind === "userInterrupt");
  });
});

describe("dropNullDefaultedArgs", () => {
  const P = (name: string, hasDefault: boolean) => ({
    name,
    hasDefault,
    defaultValue: undefined,
    variadic: false,
  });

  it("drops a null argument when the param has a default (LLM omitted it)", () => {
    // Mirrors the real bug: bash(command, cwd: null) — cwd has a default of "".
    const params = [P("command", false), P("cwd", true), P("timeout", true)];
    const out = _internal.dropNullDefaultedArgs(
      { command: "ls", cwd: null, timeout: null },
      params,
    );
    expect(out).toEqual({ command: "ls" });
    expect("cwd" in out).toBe(false);
    expect("timeout" in out).toBe(false);
  });

  it("keeps a null argument when the param has NO default", () => {
    // A required (or intentionally-nullable) param keeps its value so the
    // normal type error still surfaces for the model to correct.
    const params = [P("target", false)];
    expect(_internal.dropNullDefaultedArgs({ target: null }, params)).toEqual({ target: null });
  });

  it("leaves non-null values untouched, including falsy ones", () => {
    const params = [P("cwd", true), P("count", true), P("flag", true)];
    const out = _internal.dropNullDefaultedArgs({ cwd: "/app", count: 0, flag: false }, params);
    expect(out).toEqual({ cwd: "/app", count: 0, flag: false });
  });

  it("handles null/undefined argument objects", () => {
    expect(_internal.dropNullDefaultedArgs(null, [P("cwd", true)])).toEqual({});
    expect(_internal.dropNullDefaultedArgs(undefined, [P("cwd", true)])).toEqual({});
  });

  it("does not drop keys absent from the param list", () => {
    // An arg with no matching param (e.g. an LLM hallucinated key) is left
    // as-is; only declared defaulted params are considered.
    const out = _internal.dropNullDefaultedArgs({ extra: null }, [P("cwd", true)]);
    expect(out).toEqual({ extra: null });
  });
});

describe("meteredDispatch — provider-attempt unknown-cost accounting", () => {
  function makeCtx() {
    return new RuntimeContext<GraphState>({
      statelogConfig: {
        host: "",
        apiKey: "",
        projectId: "",
        debugMode: false,
        observability: false,
      },
      smoltalkDefaults: {},
      dirname: "/project",
    });
  }

  it("a resolved dispatch records no unknown-cost attempt", async () => {
    const ctx = makeCtx();
    const out = await meteredDispatch(ctx, ctx.stateStack, "completion", async () => "ok");
    expect(out).toBe("ok");
    expect(ctx.invocationUsage.snapshot().unpricedCallCount).toBe(0);
    expect(ctx.invocationUsage.snapshot().unpricedCallCount).toBe(0);
  });

  it("a dispatched-but-unresolved throw records one unknown-cost attempt and rethrows", async () => {
    const ctx = makeCtx();
    const err = new Error("provider 500 after dispatch");
    await expect(
      meteredDispatch(ctx, ctx.stateStack, "completion", async () => {
        throw err;
      }),
    ).rejects.toBe(err);
    const s = ctx.invocationUsage.snapshot();
    expect(s.unpricedCallCount).toBe(1);
    expect(s.cost.totalCost).toBe(0);
    expect(s.unpricedCallCount).toBeGreaterThan(0);
  });

  it("failed-retry-then-success counts exactly one unknown attempt (each dispatch is an attempt)", async () => {
    const ctx = makeCtx();
    // First attempt throws (e.g. a timeout), second resolves.
    await expect(
      meteredDispatch(ctx, ctx.stateStack, "completion", async () => {
        throw new Error("timeout");
      }),
    ).rejects.toThrow();
    await meteredDispatch(ctx, ctx.stateStack, "completion", async () => "recovered");
    expect(ctx.invocationUsage.snapshot().unpricedCallCount).toBe(1);
  });
});
