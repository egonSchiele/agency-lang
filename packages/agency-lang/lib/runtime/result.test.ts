import { describe, it, expect, vi } from "vitest";
import {
  success,
  failure,
  isSuccess,
  isFailure,
  __pipeBind,
  __tryCall,
  stampFailureBoundary,
  markDestructiveWork,
  propagateFailure,
  runtimeFailure,
  guardFailureMessage,
  type ResultFailure,
} from "./result.js";
import {
  AgencyAbort,
  AgencyCancelledError,
  LLMCallError,
  makeAbortCause,
  PauseSignal,
  RestoreSignal,
  type AbortCause,
} from "./errors.js";
import { makeCheckpoint } from "./checkpointTestHelpers.js";
import { AbortedResult } from "./abortedResult.js";
import { State } from "./state/stateStack.js";

describe("a failed LLM call's data on its Failure", () => {
  const quota = () =>
    new LLMCallError("Usage limit reached.", {
      attempts: 1,
      status: 429,
      kind: "quota",
      code: "subscription_sharing_usage_limit_exceeded",
      param: undefined,
    });

  it("__tryCall copies the call's classification into data", async () => {
    const result = await __tryCall(undefined, () => {
      throw quota();
    });
    expect(isFailure(result)).toBe(true);
    expect((result as ResultFailure).error).toBe("Usage limit reached.");
    expect((result as ResultFailure).data).toEqual({
      attempts: 1,
      status: 429,
      kind: "quota",
      code: "subscription_sharing_usage_limit_exceeded",
    });
  });

  it("runtimeFailure copies it too", () => {
    expect(runtimeFailure(quota(), {}).data).toMatchObject({ kind: "quota" });
  });

  it("leaves data empty for another error that happens to have a data field", async () => {
    const libraryError = Object.assign(new Error("boom"), { data: { secret: "x" } });
    const result = await __tryCall(undefined, () => {
      throw libraryError;
    });
    expect((result as ResultFailure).data).toEqual({});
  });
});

describe("__tryCall — guardTrip cause conversion (the CI-crash fix)", () => {
  it("converts a guardTrip-cause-carrying abort to a timeoutFailure (NOT a throw)", async () => {
    // This is the exact shape an aborted in-flight `sleep` rejects with
    // when a time guard trips. It MUST convert to a Failure here — even
    // though it is also an abort error — because the guardTrip check runs
    // BEFORE the blanket `isAbortError -> throw`.
    const cause = makeAbortCause({
      kind: "guardTrip",
      dimension: "time",
      limit: 20,
      spent: 21,
      guardId: "g1",
    });
    // The boundary OWNS guard g1, so it converts its own trip.
    const result = await __tryCall(
      undefined,
      () => {
        throw new AgencyCancelledError("sleep cancelled", cause);
      },
      { ownedGuardIds: ["g1"] },
    );
    expect(isFailure(result)).toBe(true);
    expect((result as ResultFailure).error).toBe(
      "Guard exceeded its time budget: ran 21ms of 20ms.",
    );
    expect((result as ResultFailure).data).toMatchObject({
      type: "timeoutFailure",
      maxTime: 20,
    });
  });

  it("converts a cost guardTrip cause to a guardFailure", async () => {
    const cause = makeAbortCause({
      kind: "guardTrip",
      dimension: "cost",
      limit: 2,
      spent: 3,
      guardId: "g2",
    });
    const result = await __tryCall(
      undefined,
      () => {
        throw new AgencyCancelledError("cancelled", cause);
      },
      { ownedGuardIds: ["g2"] },
    );
    expect((result as ResultFailure).error).toBe("Guard exceeded its cost budget: spent 3 of 2.");
    expect((result as ResultFailure).data).toMatchObject({
      type: "guardFailure",
      maxCost: 2,
    });
  });

  it("marks the cause `delivered` so the runner path won't re-deliver the same trip", async () => {
    const cause = makeAbortCause({
      kind: "guardTrip",
      dimension: "time",
      limit: 20,
      spent: 21,
      guardId: "g1",
    });
    await __tryCall(
      undefined,
      () => {
        throw new AgencyCancelledError("sleep cancelled", cause);
      },
      { ownedGuardIds: ["g1"] },
    );
    expect((cause as { delivered?: boolean }).delivered).toBe(true);
  });

  it("still RE-THROWS a non-guard abort (userInterrupt) — cancellation must propagate", async () => {
    const cause = makeAbortCause({ kind: "userInterrupt" });
    await expect(
      __tryCall(undefined, () => {
        throw new AgencyCancelledError("cancelled by user", cause);
      }),
    ).rejects.toBeInstanceOf(AgencyCancelledError);
  });

  it("still re-throws a bare abort with no cause", async () => {
    await expect(
      __tryCall(undefined, () => {
        throw new AgencyCancelledError("cancelled");
      }),
    ).rejects.toBeInstanceOf(AgencyCancelledError);
  });
});

describe("__tryCall — propagate-never-swallow lock-in (C2: ownedGuardIds)", () => {
  // CLAUDE.md safety invariant: an AgencyAbort must propagate untouched, never
  // be silently converted to a Failure — EXCEPT a guardTrip that THIS boundary
  // owns. With no ownedGuardIds (a plain `try`, or a boundary that owns a
  // DIFFERENT guard), EVERY abort — including a guardTrip — re-throws. This is
  // the smallest fully-deterministic test that catches a regression where the
  // single rung is inverted, removed, or moved below the conversion path.
  const reThrows = async (cause: AbortCause) => {
    await expect(
      __tryCall(undefined, () => {
        throw new AgencyAbort("abort", cause);
      }),
    ).rejects.toBeInstanceOf(AgencyAbort);
  };

  it("re-throws a userInterrupt abort", () => reThrows(makeAbortCause({ kind: "userInterrupt" })));
  it("re-throws a userKill abort", () => reThrows(makeAbortCause({ kind: "userKill" })));
  it("re-throws a raceLoser abort", () => reThrows(makeAbortCause({ kind: "raceLoser" })));
  it("re-throws a cleanup abort", () => reThrows(makeAbortCause({ kind: "cleanup" })));

  it("re-throws a guardTrip when no ownedGuardIds (a plain try must not swallow it)", () =>
    reThrows(
      makeAbortCause({
        kind: "guardTrip",
        dimension: "time",
        limit: 20,
        spent: 21,
        guardId: "g1",
      }),
    ));

  it("negative control: a non-AgencyAbort Error converts to a Failure", async () => {
    const result = await __tryCall(undefined, () => {
      throw new Error("plain boom");
    });
    expect(isFailure(result)).toBe(true);
  });
});

describe("__tryCall — ownedGuardIds routing (C2)", () => {
  const guardTrip = (guardId: string) =>
    makeAbortCause({ kind: "guardTrip", dimension: "time", limit: 20, spent: 21, guardId });

  it("converts a trip it OWNS (guardId in ownedGuardIds)", async () => {
    const result = await __tryCall(
      undefined,
      () => {
        throw new AgencyAbort("trip", guardTrip("g1"));
      },
      { ownedGuardIds: ["g1"] },
    );
    expect(isFailure(result)).toBe(true);
    expect((result as ResultFailure).data.type).toBe("timeoutFailure");
  });

  it("re-throws an OUTER guard's trip (guardId not owned by this inner boundary)", async () => {
    await expect(
      __tryCall(
        undefined,
        () => {
          throw new AgencyAbort("trip", guardTrip("gOUTER"));
        },
        { ownedGuardIds: ["gINNER"] },
      ),
    ).rejects.toBeInstanceOf(AgencyAbort);
  });

  it("re-throws when ownedGuardIds is absent (plain try inside a guarded block)", async () => {
    await expect(
      __tryCall(undefined, () => {
        throw new AgencyAbort("trip", guardTrip("g1"));
      }),
    ).rejects.toBeInstanceOf(AgencyAbort);
  });
});

describe("success", () => {
  it("creates a success result", () => {
    const result = success(42);
    expect(result).toEqual({ __type: "resultType", success: true, value: 42 });
  });

  it("creates a success result with a string value", () => {
    const result = success("hello");
    expect(result).toEqual({ __type: "resultType", success: true, value: "hello" });
  });

  it("creates a success result with null value", () => {
    const result = success(null);
    expect(result).toEqual({ __type: "resultType", success: true, value: null });
  });
});

describe("failure", () => {
  it("creates a failure result with string error", () => {
    const result = failure("something went wrong");
    expect(result).toEqual({
      __type: "resultType",
      success: false,
      error: "something went wrong",
      data: {},
      checkpoint: null,
      neverStarted: false,
      destructiveRan: false,
      rejected: false,
      functionName: null,
      args: null,
      skippedFunctions: [],
    });
  });

  it("coerces an object error into a message", () => {
    const result = failure({ code: 404, message: "not found" });
    expect(result).toEqual({
      __type: "resultType",
      success: false,
      error: '{"code":404,"message":"not found"}',
      data: {},
      checkpoint: null,
      neverStarted: false,
      destructiveRan: false,
      rejected: false,
      functionName: null,
      args: null,
      skippedFunctions: [],
    });
  });

  it("drops non-object data with a warning", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(failure("boom", [1, 2] as any).data).toEqual({});
      expect(failure("boom", "text" as any).data).toEqual({});
      expect(warn).toHaveBeenCalledTimes(2);
      expect(warn.mock.calls[0][0]).toContain("dropped an array");
      expect(warn.mock.calls[1][0]).toContain("dropped a string");
    } finally {
      warn.mockRestore();
    }
  });

  it("does not warn when data is absent", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      failure("boom");
      failure("boom", null);
      failure("boom", undefined);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it("births neverStarted, destructiveRan, and rejected false", () => {
    const f = failure("boom");
    expect(f.neverStarted).toBe(false);
    expect(f.destructiveRan).toBe(false);
    expect(f.rejected).toBe(false);
  });

  it("honors an explicit rejected opt", () => {
    const f = failure("no tools for you", null, { rejected: true });
    expect(f.rejected).toBe(true);
  });

  it("honors explicit neverStarted and destructiveRan opts", () => {
    const f = failure("boom", null, { neverStarted: true, destructiveRan: true });
    expect(f.neverStarted).toBe(true);
    expect(f.destructiveRan).toBe(true);
  });

  it("propagateFailure preserves the new fields", () => {
    const f = failure("boom", null, { destructiveRan: true, neverStarted: true });
    const p = propagateFailure(f, { name: "wrap", param: "x" });
    // propagateFailure spreads the original; the new classification fields
    // must survive onto the propagated copy, and a skip entry is appended.
    expect(p.destructiveRan).toBe(true);
    expect(p.neverStarted).toBe(true);
    expect(p.skippedFunctions).toEqual([{ name: "wrap", param: "x" }]);
  });
});

describe("stampFailureBoundary", () => {
  it("ORs destructiveRan and is sticky", () => {
    const f = failure("boom");
    expect(stampFailureBoundary(f, false).destructiveRan).toBe(false);
    expect(stampFailureBoundary(f, true).destructiveRan).toBe(true);
    expect(stampFailureBoundary(f, false).destructiveRan).toBe(true);
  });
});

describe("markDestructiveWork", () => {
  it("sets __destructiveRan on the frame locals", () => {
    const frame = { locals: {} as Record<string, any> };
    markDestructiveWork(frame);
    expect(frame.locals.__destructiveRan).toBe(true);
  });

  it("is a no-op on an undefined frame", () => {
    expect(() => markDestructiveWork(undefined)).not.toThrow();
  });

  it("accepts opts with checkpoint, functionName, args", () => {
    const cp = { id: 1 };
    const result = failure("error", null, {
      checkpoint: cp,
      functionName: "myFunc",
      args: { x: 10 },
    });
    expect(result.checkpoint).toBe(cp);
    expect(result.functionName).toBe("myFunc");
    expect(result.args).toEqual({ x: 10 });
  });

  it("defaults checkpoint to null when no opts", () => {
    const result = failure("error");
    expect(result.checkpoint).toBeNull();
  });
});

describe("isSuccess", () => {
  it("returns true for success results", () => {
    expect(isSuccess(success(42))).toBe(true);
  });

  it("returns false for failure results", () => {
    expect(isSuccess(failure("error"))).toBe(false);
  });

  it("returns false for null", () => {
    expect(isSuccess(null as any)).toBe(false);
  });

  it("returns false for undefined", () => {
    expect(isSuccess(undefined as any)).toBe(false);
  });
});

describe("isFailure", () => {
  it("returns true for failure results", () => {
    expect(isFailure(failure("error"))).toBe(true);
  });

  it("returns false for success results", () => {
    expect(isFailure(success(42))).toBe(false);
  });

  it("returns false for null", () => {
    expect(isFailure(null as any)).toBe(false);
  });

  it("returns false for undefined", () => {
    expect(isFailure(undefined as any)).toBe(false);
  });
});

describe("__pipeBind", () => {
  it("short-circuits on failure", async () => {
    const fail = failure("something went wrong");
    const result = await __pipeBind(fail, async (x) => [success(x + 1), undefined]);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toBe("something went wrong");
  });

  it("applies function on success (bind: fn returns Result)", async () => {
    const ok = success(5);
    const result = await __pipeBind(ok, async (x) => [success(x * 2), undefined]);
    expect(result.success).toBe(true);
    if (result.success) expect(result.value).toBe(10);
  });

  it("wraps plain return value in success (fmap)", async () => {
    const ok = success(5);
    const result = await __pipeBind(ok, async (x) => [x * 2, undefined]);
    expect(result.success).toBe(true);
    if (result.success) expect(result.value).toBe(10);
  });

  it("propagates failure from fn (bind)", async () => {
    const ok = success(5);
    const result = await __pipeBind(ok, async (_x) => [failure("downstream error"), undefined]);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toBe("downstream error");
  });

  it("chains multiple pipes", async () => {
    const start = success(2);
    const r1 = await __pipeBind(start, async (x) => [success(x + 3), undefined]);
    const r2 = await __pipeBind(r1, async (x) => [x * 10, undefined]);
    const r3 = await __pipeBind(r2, async (x) => [success(x + 1), undefined]);
    expect(r3.success).toBe(true);
    if (r3.success) expect(r3.value).toBe(51);
  });

  it("chains stop at first failure", async () => {
    const start = success(2);
    const r1 = await __pipeBind(start, async (_x) => [failure("oops"), undefined]);
    const r2 = await __pipeBind(r1, async (x) => [success(x + 100), undefined]);
    expect(r2.success).toBe(false);
    if (!r2.success) expect(r2.error).toBe("oops");
  });
});

describe("__tryCall converts an OWNED trip's AbortedResult into a Result", () => {
  function tripCause(guardId: string): AbortCause {
    return makeAbortCause({
      kind: "guardTrip",
      dimension: "time",
      limit: 100,
      spent: 140,
      guardId,
    });
  }

  function abortedWithDraft(guardId: string, draft?: unknown): AbortedResult {
    const frame = new State();
    if (arguments.length > 1) {
      frame.savedDraft = { value: draft };
    }
    return AbortedResult.fromError(
      undefined,
      new AgencyCancelledError("sleep cancelled", tripCause(guardId)),
      frame,
      "block",
    );
  }

  it("salvages the partial as a success when the block saved a draft", async () => {
    const aborted = abortedWithDraft("g1", "partial-report");
    const result = await __tryCall(undefined, async () => aborted, {
      ownedGuardIds: ["g1"],
    });
    expect(isSuccess(result)).toBe(true);
    expect((result as { value: unknown }).value).toBe("partial-report");
  });

  it("returns the failure when no draft was saved (additive)", async () => {
    const aborted = abortedWithDraft("g1");
    const result = await __tryCall(undefined, async () => aborted, {
      ownedGuardIds: ["g1"],
    });
    expect(isFailure(result)).toBe(true);
  });

  it("a saved null is a real draft, distinct from no draft", async () => {
    const aborted = abortedWithDraft("g1", null);
    const result = await __tryCall(undefined, async () => aborted, {
      ownedGuardIds: ["g1"],
    });
    expect(isSuccess(result)).toBe(true);
    expect((result as { value: unknown }).value).toBe(null);
  });

  it("an UNOWNED trip keeps travelling as a value, partial intact", async () => {
    const aborted = abortedWithDraft("outer", "keep-me");
    const result = await __tryCall(undefined, async () => aborted, {
      ownedGuardIds: ["inner"],
    });
    expect(result).toBe(aborted);
    expect(aborted.partial).toEqual({ value: "keep-me" });
  });

  it("a trip still in exception form converts to the failure (backstop, no salvage)", async () => {
    const abort = new AgencyCancelledError("sleep cancelled", tripCause("g1"));
    const result = await __tryCall(
      undefined,
      () => {
        throw abort;
      },
      { ownedGuardIds: ["g1"] },
    );
    expect(isFailure(result)).toBe(true);
  });
});

describe("failure message and data", () => {
  it("keeps a string message and defaults data to an empty object", () => {
    const failed = failure("boom");
    expect(failed.error).toBe("boom");
    expect(failed.data).toEqual({});
  });

  it("keeps the data object it was given", () => {
    expect(failure("boom", { status: 404 }).data).toEqual({ status: 404 });
  });

  it("coerces an Error to its message", () => {
    expect(failure(new Error("thrown")).error).toBe("thrown");
  });

  it("coerces a non-string, non-Error message", () => {
    expect(failure({ a: 1 }).error).toBe('{"a":1}');
  });

  it("coerces data that is not a plain object to an empty object", () => {
    expect(failure("boom", [1, 2] as any).data).toEqual({});
    expect(failure("boom", null).data).toEqual({});
  });

  it("takes options in the third position", () => {
    const failed = failure("boom", null, { functionName: "readFile", rejected: true });
    expect(failed.functionName).toBe("readFile");
    expect(failed.rejected).toBe(true);
    expect(failed.data).toEqual({});
  });

  it("runtimeFailure coerces and leaves data empty", () => {
    const failed = runtimeFailure(new Error("thrown"), { functionName: "readFile" });
    expect(failed.error).toBe("thrown");
    expect(failed.data).toEqual({});
    expect(failed.functionName).toBe("readFile");
  });

  it("carries data through propagateFailure", () => {
    const propagated = propagateFailure(failure("boom", { status: 404 }), {
      name: "wordCount",
      param: "text",
    });
    expect(propagated.data).toEqual({ status: 404 });
    expect(propagated.skippedFunctions).toEqual([{ name: "wordCount", param: "text" }]);
  });
});

describe("guard trip messages", () => {
  it("names the label and both numbers for a cost trip", () => {
    expect(guardFailureMessage("cost", 0.3, 0.42, "research")).toBe(
      "Guard 'research' exceeded its cost budget: spent 0.42 of 0.3.",
    );
  });

  it("says which budget without a label", () => {
    expect(guardFailureMessage("time", 60000, 71200)).toBe(
      "Guard exceeded its time budget: ran 71200ms of 60000ms.",
    );
  });
});

describe("a Result built by hand in imported TypeScript", () => {
  it("has its object error and missing data normalized by try", async () => {
    const foreign = { __type: "resultType", success: false, error: { code: 404 } };
    const result = (await __tryCall(undefined, () => foreign)) as ResultFailure;
    expect(result.error).toBe('{"code":404}');
    expect(result.data).toEqual({});
  });

  it("passes a well-formed failure through unchanged", async () => {
    const wellFormed = failure("boom", { status: 404 });
    expect(await __tryCall(undefined, () => wellFormed)).toBe(wellFormed);
  });

  it("leaves a success alone", async () => {
    const ok = { __type: "resultType", success: true, value: 42 };
    expect(await __tryCall(undefined, () => ok)).toBe(ok);
  });
});

describe("__tryCall — run-control signals", () => {
  it("re-throws a RestoreSignal instead of turning it into a failure", async () => {
    const cp = makeCheckpoint();
    await expect(
      __tryCall(undefined, async () => {
        throw new RestoreSignal(cp);
      }),
    ).rejects.toBeInstanceOf(RestoreSignal);
  });

  it("re-throws a PauseSignal instead of turning it into a failure", async () => {
    const cp = makeCheckpoint();
    await expect(
      __tryCall(undefined, async () => {
        throw new PauseSignal(cp);
      }),
    ).rejects.toBeInstanceOf(PauseSignal);
  });
});

describe("__tryCall with lifted arguments", () => {
  const opts = { functionName: "caller" };
  const thrownRecord = () => ({ thrown: true as const, failure: failure("first threw") });

  it("wraps the value of an argument", async () => {
    const result = await __tryCall(undefined, async () => 5, opts, {
      earlier: [],
      isArgument: true,
    });
    expect(result).toEqual({ thrown: false, value: 5 });
  });

  it("wraps a failure an argument returns as a value, not as a throw", async () => {
    const returned = failure("returned");
    const result: any = await __tryCall(undefined, async () => returned, opts, {
      earlier: [],
      isArgument: true,
    });
    expect(result.thrown).toBe(false);
    expect(result.value).toBe(returned);
  });

  it("records what an argument threw as the failure try would have built", async () => {
    const result: any = await __tryCall(
      undefined,
      async () => {
        throw new Error("boom");
      },
      opts,
      { earlier: [], isArgument: true },
    );
    expect(result.thrown).toBe(true);
    expect(isFailure(result.failure)).toBe(true);
    expect(result.failure.error).toBe("boom");
    expect(result.failure.functionName).toBe("caller");
  });

  it("does not run an argument after an earlier one threw, and hands the record on", async () => {
    const fn = vi.fn(async () => 2);
    const first = thrownRecord();
    const result = await __tryCall(undefined, fn, opts, {
      earlier: [{ thrown: false, value: 1 }, first],
      isArgument: true,
    });
    expect(fn).not.toHaveBeenCalled();
    expect(result).toBe(first);
  });

  it("does not run the tried call after an argument threw, and returns that failure", async () => {
    const fn = vi.fn(async () => "ran");
    const first = thrownRecord();
    const result = await __tryCall(undefined, fn, opts, { earlier: [first] });
    expect(fn).not.toHaveBeenCalled();
    expect(result).toBe(first.failure);
  });

  it("marks the failure destructiveRan when the tried call is destructive", async () => {
    const first = thrownRecord();
    const result: any = await __tryCall(
      undefined,
      async () => "ran",
      { ...opts, destructiveRan: true },
      { earlier: [first] },
    );
    expect(result.error).toBe("first threw");
    expect(result.destructiveRan).toBe(true);
    expect(first.failure.destructiveRan).toBe(false);
  });

  it("runs the tried call when every argument returned, whatever the values look like", async () => {
    const lookAlike = { thrown: true, failure: success("forged") };
    const result = await __tryCall(undefined, async () => "ran", opts, {
      earlier: [
        { thrown: false, value: failure("returned") },
        { thrown: false, value: lookAlike },
      ],
    });
    expect(result).toEqual(success("ran"));
  });

  it("lets a cancellation thrown by an argument through", async () => {
    await expect(
      __tryCall(
        undefined,
        async () => {
          throw new AgencyCancelledError("cancelled");
        },
        opts,
        { earlier: [], isArgument: true },
      ),
    ).rejects.toBeInstanceOf(AgencyCancelledError);
  });

  it("recognises a thrown record that went through JSON", async () => {
    const fn = vi.fn(async () => "ran");
    const first = JSON.parse(JSON.stringify(thrownRecord()));
    const result: any = await __tryCall(undefined, fn, opts, { earlier: [first] });
    expect(fn).not.toHaveBeenCalled();
    expect(result.error).toBe("first threw");
  });

  it("returns an argument's interrupts unwrapped, so the statement halts on them", async () => {
    const interrupts = [{ type: "interrupt", interruptId: "i1" }];
    const result = await __tryCall(undefined, async () => interrupts, opts, {
      earlier: [],
      isArgument: true,
    });
    expect(result).toBe(interrupts);
  });

  it("returns an aborted argument unwrapped", async () => {
    const aborted = AbortedResult.fromError(
      undefined,
      new AgencyCancelledError("cancelled"),
      new State(),
      "block",
    );
    const result = await __tryCall(undefined, async () => aborted, opts, {
      earlier: [],
      isArgument: true,
    });
    expect(result).toBe(aborted);
  });
});
