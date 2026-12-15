import { describe, it as baseIt, expect, vi, afterEach } from "vitest";
import {
  interrupt,
  hasInterrupts,
  reportUnhandledInterrupts,
  checkpointInterrupts,
  escapedTurnText,
  mergeChainOutcomes,
  interruptWithHandlers,
  gatherChainOutcome,
  pass,
  approve,
  reject,
  validateResumeBatch,
  respondToInterrupts,
  isApproved,
  isRejected,
} from "./interrupts.js";
import type { InterruptResponse } from "./interrupts.js";
import { RuntimeContext } from "./state/context.js";
import { StateStack } from "./state/stateStack.js";
import { inFrameOf, withTestFrame } from "./__tests__/testHelpers.js";

// These tests call runtime functions that keep a value on the frame.
const it = withTestFrame(baseIt);

describe("interruptWithHandlers resolvedBy attribution (IPC mode)", () => {
  const originalSend = process.send;
  const originalIpc = process.env.AGENCY_IPC;

  afterEach(() => {
    process.send = originalSend;
    if (originalIpc === undefined) delete process.env.AGENCY_IPC;
    else process.env.AGENCY_IPC = originalIpc;
    vi.restoreAllMocks();
  });

  const makeCtx = (handlers: any[]): RuntimeContext<any> => {
    const ctx = new RuntimeContext({
      statelogConfig: {
        host: "",
        apiKey: "",
        projectId: "",
        debugMode: false,
        observability: false,
      },
      smoltalkDefaults: {},
      dirname: process.cwd(),
    });
    // The test's handlers take only the interrupt. `pushHandler` wraps each
    // into the shape the chain calls, as it does for a handler from TypeScript.
    handlers.forEach((fn: any) => ctx.pushHandler(fn, [], null));
    return ctx;
  };

  /** Wire process.send to reply to the interrupt consult with the given
   * parent chain outcome. */
  const parentReplies = (outcome: any) => {
    process.send = vi.fn((msg: any) => {
      if (msg.type === "interrupt") {
        setImmediate(() => {
          process.emit(
            "message" as any,
            {
              type: "decision",
              interruptId: msg.interruptId,
              outcome,
            } as any,
          );
        });
      }
      return true;
    }) as any;
  };

  it("a verdict settled purely by local handlers is resolvedBy handler", async () => {
    process.env.AGENCY_IPC = "1";
    parentReplies({ kind: "noResponse" });
    const ctx = makeCtx([async () => ({ type: "approve", value: "ok" })]);
    const resolved = vi.spyOn(ctx.statelogClient, "interruptResolved");

    const verdict = await inFrameOf(ctx, new StateStack(), (run) =>
      interruptWithHandlers(run, "std::bash", "m", {}, "o"),
    );
    expect(verdict).toEqual({ type: "approve", value: "ok" });
    expect(resolved).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: "approved", resolvedBy: "handler" }),
    );
  });

  it("a verdict the parent participated in is resolvedBy ipc", async () => {
    process.env.AGENCY_IPC = "1";
    parentReplies({ kind: "approved", value: "parent-ok" });
    const ctx = makeCtx([]);
    const resolved = vi.spyOn(ctx.statelogClient, "interruptResolved");

    const verdict = await inFrameOf(ctx, new StateStack(), (run) =>
      interruptWithHandlers(run, "std::bash", "m", {}, "o"),
    );
    expect(verdict).toEqual({ type: "approve", value: "parent-ok" });
    expect(resolved).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: "approved", resolvedBy: "ipc" }),
    );
  });

  it("a local reject emits exactly ONE terminal event and never consults the parent", async () => {
    process.env.AGENCY_IPC = "1";
    const send = vi.fn(() => true);
    process.send = send as any;
    const ctx = makeCtx([async () => ({ type: "reject", value: "no" })]);
    const resolved = vi.spyOn(ctx.statelogClient, "interruptResolved");

    const verdict = await inFrameOf(ctx, new StateStack(), (run) =>
      interruptWithHandlers(run, "std::bash", "m", {}, "o"),
    );
    expect(verdict).toEqual({ type: "reject", value: "no" });
    expect(send).not.toHaveBeenCalled();
    expect(resolved).toHaveBeenCalledTimes(1);
    expect(resolved).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: "rejected", resolvedBy: "handler" }),
    );
  });

  it("a surfaced interrupt records outcome propagated when a handler sent it up", async () => {
    const ctx = makeCtx([async () => ({ type: "propagate" })]);
    ctx.runId = "run-test"; // the surfaced Interrupt carries the runId
    const resolved = vi.spyOn(ctx.statelogClient, "interruptResolved");

    const verdict = await inFrameOf(ctx, new StateStack(), (run) =>
      interruptWithHandlers(run, "std::bash", "m", {}, "o"),
    );
    expect(Array.isArray(verdict)).toBe(true); // surfaced as Interrupt[]
    expect(resolved).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: "propagated", resolvedBy: null }),
    );
  });

  it("a surfaced interrupt records outcome passed when the chain never decided", async () => {
    // One handler that passes; without this emission a trace could not tell
    // deliberate handler behavior from a run that died mid-interrupt (#736).
    const ctx = makeCtx([async () => ({ type: "pass" })]);
    ctx.runId = "run-test";
    const resolved = vi.spyOn(ctx.statelogClient, "interruptResolved");

    const verdict = await inFrameOf(ctx, new StateStack(), (run) =>
      interruptWithHandlers(run, "std::bash", "m", {}, "o"),
    );
    expect(Array.isArray(verdict)).toBe(true);
    expect(resolved).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: "passed", resolvedBy: null }),
    );
  });

  it("an EMPTY chain also records passed, and does not claim a handler was involved", async () => {
    // The safety-trace case that matters most: nobody was watching this
    // effect. resolvedBy must not say "handler" when no handler existed.
    const ctx = makeCtx([]);
    ctx.runId = "run-test";
    const resolved = vi.spyOn(ctx.statelogClient, "interruptResolved");

    const verdict = await inFrameOf(ctx, new StateStack(), (run) =>
      interruptWithHandlers(run, "std::bash", "m", {}, "o"),
    );
    expect(Array.isArray(verdict)).toBe(true);
    expect(resolved).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: "passed", resolvedBy: null }),
    );
  });

  it("a relay hop (gatherChainOutcome) emits NO terminal event on reject", async () => {
    // The parent process evaluating a child's relayed interrupt: only
    // handlerDecision events belong to the hop — the terminal
    // interruptResolved is emitted once, at the origin.
    const ctx = makeCtx([async () => ({ type: "reject", value: "no" })]);
    const resolved = vi.spyOn(ctx.statelogClient, "interruptResolved");

    const { outcome } = await inFrameOf(ctx, new StateStack(), (run) =>
      gatherChainOutcome(
        run,
        { effect: "std::bash", message: "m", data: {}, origin: "o" },
        run.stack,
        "child-intr-1",
      ),
    );
    expect(outcome).toEqual({ kind: "rejected", value: "no" });
    expect(resolved).not.toHaveBeenCalled();
  });
});

describe("interruptWithHandlers expectsValue", () => {
  const makeCtx = (handlers: any[]): RuntimeContext<any> => {
    const ctx = new RuntimeContext({
      statelogConfig: {
        host: "",
        apiKey: "",
        projectId: "",
        debugMode: false,
        observability: false,
      },
      smoltalkDefaults: {},
      dirname: process.cwd(),
    });
    // The test's handlers take only the interrupt. `pushHandler` wraps each
    // into the shape the chain calls, as it does for a handler from TypeScript.
    handlers.forEach((fn: any) => ctx.pushHandler(fn, [], null));
    // The surfaced path stamps the run id onto the Interrupt (renderVerdict →
    // ctx.getRunId()), which a real run sets when the exec context is created.
    ctx.runId = "test-run";
    return ctx;
  };

  it("a surfaced assignment-position interrupt carries expectsValue", async () => {
    const verdict = await inFrameOf(makeCtx([]), new StateStack(), (run) =>
      interruptWithHandlers(run, "unknown", "Question for user", {}, "o", { expectsValue: true }),
    );
    expect(Array.isArray(verdict)).toBe(true);
    expect((verdict as any)[0].expectsValue).toBe(true);
  });

  it("a statement-position interrupt does NOT carry expectsValue", async () => {
    const verdict = await inFrameOf(makeCtx([]), new StateStack(), (run) =>
      interruptWithHandlers(run, "std::error", "m", {}, "o"),
    );
    expect(Array.isArray(verdict)).toBe(true);
    expect((verdict as any)[0].expectsValue).toBeUndefined();
  });

  it("handlers see expectsValue on the interrupt they are deciding", async () => {
    const seen: any[] = [];
    const ctx = makeCtx([
      async (intr: any) => {
        seen.push(intr.expectsValue);
        return { type: "approve", value: "Adit" };
      },
    ]);
    const verdict = await inFrameOf(ctx, new StateStack(), (run) =>
      interruptWithHandlers(run, "unknown", "Question for user", {}, "o", { expectsValue: true }),
    );
    expect(verdict).toEqual({ type: "approve", value: "Adit" });
    expect(seen).toEqual([true]);
  });
});

describe("interruptWithHandlers unanswered", () => {
  const REFUSAL = "nobody answered, try another way";

  /** The verdict on a raise with `unanswered` set, under these handlers,
   *  outermost first. */
  async function verdictUnder(handlers: any[]) {
    const ctx = new RuntimeContext({
      statelogConfig: { host: "", apiKey: "", projectId: "", debugMode: false },
      smoltalkDefaults: {},
      dirname: process.cwd(),
    });
    handlers.forEach((fn: any) => ctx.pushHandler(fn, [], null));
    ctx.runId = "test-run";
    const thrown = vi.spyOn(ctx.statelogClient, "interruptThrown");
    const verdict = await inFrameOf(ctx, new StateStack(), (run) =>
      interruptWithHandlers(run, "std::grep", "m", {}, "o", { unanswered: REFUSAL }),
    );
    return { verdict, thrown };
  }

  const propagate = async () => ({ type: "propagate" });
  const unsettled = [
    { name: "no handler", handlers: [] },
    { name: "a handler that passes", handlers: [async () => pass()] },
    { name: "a handler that asks for a person", handlers: [propagate] },
    {
      name: "an approval beside a handler that asks for a person",
      handlers: [propagate, async () => approve()],
    },
  ];
  for (const { name, handlers } of unsettled) {
    it(`rejects with the text under ${name}, and surfaces nothing`, async () => {
      const { verdict, thrown } = await verdictUnder(handlers);
      expect(verdict).toEqual({ type: "reject", value: REFUSAL });
      expect(thrown).not.toHaveBeenCalled();
    });
  }

  it("is approved when a handler approves and the rest pass", async () => {
    const { verdict } = await verdictUnder([async () => pass(), async () => approve("yes")]);
    expect(verdict).toEqual({ type: "approve", value: "yes" });
  });

  it("keeps a handler's own rejection, and asks every handler", async () => {
    const outer = vi.fn(async () => reject("not here"));
    const { verdict } = await verdictUnder([outer, async () => approve()]);
    expect(verdict).toEqual({ type: "reject", value: "not here" });
    expect(outer).toHaveBeenCalledTimes(1);
  });
});

describe("mergeChainOutcomes", () => {
  const approvedA = { kind: "approved", value: "a" } as const;
  const approvedB = { kind: "approved", value: "b" } as const;
  const approvedNoValue = { kind: "approved", value: undefined } as const;
  const rejected = { kind: "rejected", value: "no" } as const;
  const propagated = { kind: "propagated" } as const;
  const silent = { kind: "noResponse" } as const;

  it("outer reject wins over inner approve", () => {
    expect(mergeChainOutcomes("std::bash", approvedA, rejected)).toEqual(rejected);
  });

  it("inner reject wins regardless of outer", () => {
    expect(mergeChainOutcomes("std::bash", rejected, approvedA)).toEqual(rejected);
  });

  it("any propagate beats approve", () => {
    expect(mergeChainOutcomes("std::bash", propagated, approvedA)).toEqual(propagated);
    expect(mergeChainOutcomes("std::bash", approvedA, propagated)).toEqual(propagated);
  });

  it("inner approve + outer silence = approve (the regression fix)", () => {
    expect(mergeChainOutcomes("std::bash", approvedA, silent)).toEqual(approvedA);
  });

  it("outer approved value wins; falls back to inner value", () => {
    expect(mergeChainOutcomes("std::bash", approvedA, approvedB)).toEqual(approvedB);
    expect(mergeChainOutcomes("std::bash", approvedA, approvedNoValue)).toEqual({
      kind: "approved",
      value: "a",
    });
  });

  it("total silence stays noResponse for the caller to map to propagate", () => {
    expect(mergeChainOutcomes("std::bash", silent, silent)).toEqual(silent);
  });
});

describe("hasInterrupts", () => {
  it("returns true for an array of interrupts", () => {
    const interrupts = [
      interrupt({ effect: "unknown", message: "test1", data: {}, origin: "", runId: "run1" }),
      interrupt({ effect: "unknown", message: "test2", data: {}, origin: "", runId: "run1" }),
    ];
    expect(hasInterrupts(interrupts)).toBe(true);
  });

  it("returns true for a single-element array", () => {
    expect(
      hasInterrupts([
        interrupt({ effect: "unknown", message: "test", data: {}, origin: "", runId: "run1" }),
      ]),
    ).toBe(true);
  });

  it("returns false for null/undefined", () => {
    expect(hasInterrupts(null)).toBe(false);
    expect(hasInterrupts(undefined)).toBe(false);
  });

  it("returns false for a non-array", () => {
    expect(hasInterrupts("hello")).toBe(false);
    expect(hasInterrupts({ type: "interrupt" })).toBe(false);
  });

  it("returns false for an empty array", () => {
    expect(hasInterrupts([])).toBe(false);
  });

  it("returns false for an array of non-interrupts", () => {
    expect(hasInterrupts([1, 2, 3])).toBe(false);
  });
});

describe("reportUnhandledInterrupts", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("does nothing when the result has no interrupts", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);

    await reportUnhandledInterrupts({ data: "the answer" });

    expect(err).not.toHaveBeenCalled();
    expect(exit).not.toHaveBeenCalled();
  });

  it("prints a helpful message and exits non-zero for an unhandled interrupt", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);

    await reportUnhandledInterrupts({
      data: [
        interrupt({
          effect: "std::edit",
          message: "edit the file",
          data: { path: "a.ts" },
          origin: "./foo.agency",
          runId: "run1",
        }),
      ],
    });

    expect(exit).toHaveBeenCalledWith(1);
    const printed = err.mock.calls.map((c) => c.join(" ")).join("\n");
    expect(printed).toContain('Interrupt "std::edit" was not handled');
    expect(printed).toContain("edit the file");
    expect(printed).toContain('"path":"a.ts"');
    expect(printed).toContain("wrapping them in a handler");
    expect(printed).toContain("https://agency-lang.com/guide/handlers.html");
  });

  it("reports every interrupt when several are unhandled", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(process, "exit").mockImplementation(() => undefined as never);

    await reportUnhandledInterrupts({
      data: [
        interrupt({ effect: "std::read", message: "read", data: {}, origin: "", runId: "r" }),
        interrupt({ effect: "std::edit", message: "edit", data: {}, origin: "", runId: "r" }),
      ],
    });

    const printed = err.mock.calls.map((c) => c.join(" ")).join("\n");
    expect(printed).toContain('Interrupt "std::read" was not handled');
    expect(printed).toContain('Interrupt "std::edit" was not handled');
  });
});

describe("pass()", () => {
  const makeCtx = (handlers: any[]): RuntimeContext<any> => {
    const ctx = new RuntimeContext({
      statelogConfig: {
        host: "",
        apiKey: "",
        projectId: "",
        debugMode: false,
        observability: false,
      },
      smoltalkDefaults: {},
      dirname: process.cwd(),
    });
    // The test's handlers take only the interrupt. `pushHandler` wraps each
    // into the shape the chain calls, as it does for a handler from TypeScript.
    handlers.forEach((fn: any) => ctx.pushHandler(fn, [], null));
    // The surfaced path stamps the run id onto the Interrupt (renderVerdict →
    // ctx.getRunId()), which a real run sets when the exec context is created.
    ctx.runId = "test-run";
    return ctx;
  };

  it("a handler returning pass() defers to the next handler", async () => {
    const ctx = makeCtx([
      async () => ({ type: "approve", value: "outer" }), // outer (walked last)
      async () => pass(), // inner (walked first)
    ]);
    const verdict = await inFrameOf(ctx, new StateStack(), (run) =>
      interruptWithHandlers(run, "std::bash", "m", {}, "o"),
    );
    expect(verdict).toEqual({ type: "approve", value: "outer" });
  });

  it("a handler returning undefined still defers (back-compat)", async () => {
    const ctx = makeCtx([async () => ({ type: "approve", value: "outer" }), async () => undefined]);
    const verdict = await inFrameOf(ctx, new StateStack(), (run) =>
      interruptWithHandlers(run, "std::bash", "m", {}, "o"),
    );
    expect(verdict).toEqual({ type: "approve", value: "outer" });
  });

  it("pass() and undefined both emit a handlerDecision of pass", async () => {
    const ctx = makeCtx([
      async () => ({ type: "approve", value: "ok" }),
      async () => undefined,
      async () => pass(),
    ]);
    const decisions = vi.spyOn(ctx.statelogClient, "handlerDecision");
    await inFrameOf(ctx, new StateStack(), (run) =>
      interruptWithHandlers(run, "std::bash", "m", {}, "o"),
    );
    const kinds = decisions.mock.calls.map((c) => c[0].decision);
    expect(kinds).toEqual(["pass", "pass", "approve"]);
  });

  it("every handler passing surfaces the interrupt", async () => {
    const ctx = makeCtx([async () => pass(), async () => pass()]);
    const verdict = await inFrameOf(ctx, new StateStack(), (run) =>
      interruptWithHandlers(run, "std::bash", "m", {}, "o"),
    );
    expect(Array.isArray(verdict)).toBe(true);
    expect((verdict as any)[0].effect).toBe("std::bash");
  });
});

describe("validateResumeBatch", () => {
  const validInterrupt = interrupt({
    effect: "delete",
    message: "?",
    data: null,
    origin: "o",
    runId: "run-1",
    interruptId: "id-1",
  });
  const approveResponse = { type: "approve" as const };

  it("accepts a well-formed approve/reject batch", () => {
    expect(validateResumeBatch([validInterrupt], [approveResponse])).toBeNull();
  });

  it("rejects non-arrays, empty, and length mismatch", () => {
    expect(validateResumeBatch("x", [])).not.toBeNull();
    expect(validateResumeBatch([], [])).not.toBeNull();
    expect(validateResumeBatch([validInterrupt], [])).not.toBeNull();
  });

  it("rejects malformed interrupt items without throwing on null/primitives", () => {
    expect(validateResumeBatch([null], [approveResponse])).not.toBeNull();
    expect(validateResumeBatch([42], [approveResponse])).not.toBeNull();
    expect(
      validateResumeBatch([{ ...validInterrupt, type: "notInterrupt" }], [approveResponse]),
    ).not.toBeNull();
    expect(
      validateResumeBatch([{ ...validInterrupt, interruptId: "" }], [approveResponse]),
    ).not.toBeNull();
  });

  it("rejects duplicate interrupt IDs", () => {
    const duplicate = { ...validInterrupt };
    expect(
      validateResumeBatch([validInterrupt, duplicate], [approveResponse, approveResponse]),
    ).not.toBeNull();
  });

  it("treats an interruptId of __proto__ as an ordinary key", () => {
    // A plain-object seen-set would report the first "__proto__" as a duplicate
    // (it inherits truthy from the prototype); a single one must be accepted,
    // and two of them must still be rejected as duplicates.
    const proto = { ...validInterrupt, interruptId: "__proto__" };
    expect(validateResumeBatch([proto], [approveResponse])).toBeNull();
    expect(
      validateResumeBatch([proto, { ...proto }], [approveResponse, approveResponse]),
    ).not.toBeNull();
  });

  it("rejects a non approve/reject response discriminant", () => {
    // Deliberately invalid discriminant — the type is cast so the test can send it.
    const badResponses = [{ type: "propagate" }] as unknown as InterruptResponse[];
    expect(validateResumeBatch([validInterrupt], badResponses)).not.toBeNull();
    expect(validateResumeBatch([validInterrupt], [null])).not.toBeNull();
  });
});

describe("respondToInterrupts input validation (defense in depth)", () => {
  it("rejects an invalid response before the runtime context is used", async () => {
    const validInterrupt = interrupt({
      effect: "delete",
      message: "?",
      data: null,
      origin: "o",
      runId: "run-1",
      interruptId: "id-1",
    });
    // buildResponseMap runs before ctx is touched, so this stub is never read.
    const stubCtx = {} as unknown as Parameters<typeof respondToInterrupts>[0]["ctx"];
    const badResponses = [{ type: "propagate" }] as unknown as InterruptResponse[];
    // The validator rejects with a `respondToInterrupts:`-prefixed error before
    // the context is touched (a later checkpoint error has no such prefix).
    await expect(
      respondToInterrupts({ ctx: stubCtx, interrupts: [validInterrupt], responses: badResponses }),
    ).rejects.toThrow(/^respondToInterrupts:/);
  });
});

describe("interrupt response API (moved to interruptResponse leaf, re-exported)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("approve/reject preserve an optional value", () => {
    // Re-exported from ./interrupts.js — importing them here proves that.
    expect(approve("filename.txt")).toEqual({ type: "approve", value: "filename.txt" });
    expect(reject("no")).toEqual({ type: "reject", value: "no" });
    expect(approve()).toEqual({ type: "approve", value: undefined });
  });

  it("reportUnhandledInterrupts accepts a minimal { data } InterruptResult", async () => {
    const exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    vi.spyOn(console, "error").mockImplementation(() => {});
    // No RunNodeResult fields — just { data }, proving the generalized param.
    await reportUnhandledInterrupts({
      data: [
        interrupt({
          effect: "std::edit",
          message: "edit?",
          data: null,
          origin: "o",
          runId: "run-1",
          interruptId: "id-1",
        }),
      ],
    });
    expect(exit).toHaveBeenCalledWith(1);
  });
});

describe("checkpointInterrupts", () => {
  it("keeps the id, origin, and the events' summary, and marks a debugger stop", () => {
    const read = interrupt({
      effect: "std::read",
      message: "Read?",
      data: { path: "a" },
      origin: "m",
      runId: "r",
    });
    const stop = {
      ...interrupt({ effect: "debug", message: "", data: null, origin: "m", runId: "r" }),
      debugger: true,
    };
    expect(checkpointInterrupts([read, stop])).toEqual([
      {
        interruptId: read.interruptId,
        effect: "std::read",
        message: "Read?",
        data: { path: "a" },
        origin: "m",
      },
      {
        interruptId: stop.interruptId,
        effect: "debug",
        message: "",
        data: null,
        origin: "m",
        debugger: true,
      },
    ]);
  });
});

describe("escapedTurnText", () => {
  it("says the turn stopped and names each interrupt with its message and data", () => {
    const read = interrupt({
      effect: "std::read",
      message: "Read?",
      data: { path: "a" },
      origin: "m",
      runId: "r",
    });
    expect(escapedTurnText([read])).toBe(
      [
        "The turn stopped on an interrupt that no handler answered, so it has no reply.",
        'Interrupt "std::read":',
        "  Read?",
        '  {"path":"a"}',
      ].join("\n"),
    );
  });
});

describe("runHandlerChain walks a snapshot of the handler list", () => {
  it("does not run a handler twice when a sibling removes its entry during the walk", async () => {
    // Three entries that all apply everywhere. The newest one, `b`, waits
    // until the test has removed `a`, as a sibling branch leaving its
    // `handle` block does while `b` is awaiting. Walking the live list
    // would then step onto `b` again.
    const ctx = new RuntimeContext({
      statelogConfig: {
        host: "",
        apiKey: "",
        projectId: "",
        debugMode: false,
        observability: false,
      },
      smoltalkDefaults: {},
      dirname: process.cwd(),
    });
    const heard: string[] = [];
    let release: () => void = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    ctx.pushHandler(
      async () => {
        heard.push("outer");
        return approve();
      },
      [],
      null,
    );
    const a = ctx.pushHandler(
      async () => {
        heard.push("a");
        return approve();
      },
      [],
      null,
    );
    ctx.pushHandler(
      async () => {
        heard.push("b");
        await released;
        return approve();
      },
      [],
      null,
    );
    const stack = new StateStack();
    const walk = inFrameOf(ctx, stack, (run) =>
      interruptWithHandlers(run, "test::x", "m", {}, "o", { stack }),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    ctx.removeHandler(a);
    release();
    const result = await walk;
    expect(isApproved(result)).toBe(true);
    expect(heard).toEqual(["b", "a", "outer"]);
  });
});

describe("runHandlerChain skips handlers registered in a sibling branch", () => {
  // root -> a -> a1, and root -> b, linked through `parent` as runBatch
  // links branch stacks. Each handler records the label it was registered
  // with when it hears a raise. A catch-all approver with no stack is last
  // in the chain walk, so every raise is answered without a human.
  function setup() {
    const root = new StateStack();
    const a = new StateStack();
    a.parent = { stack: root, key: "fork_0" };
    const a1 = new StateStack();
    a1.parent = { stack: a, key: "fork_0" };
    const b = new StateStack();
    b.parent = { stack: root, key: "fork_1" };
    const ctx = new RuntimeContext({
      statelogConfig: {
        host: "",
        apiKey: "",
        projectId: "",
        debugMode: false,
        observability: false,
      },
      smoltalkDefaults: {},
      dirname: process.cwd(),
    });
    const heard: string[] = [];
    ctx.handlers = [
      {
        fn: async () => approve(),
        liveGuardIds: [],
        stack: null,
      },
    ];
    const register = (
      label: string,
      stack: StateStack | null,
      verdict: "approve" | "reject" = "approve",
    ) => {
      ctx.handlers.push({
        fn: async () => {
          heard.push(label);
          return verdict === "approve" ? approve() : reject();
        },
        liveGuardIds: [],
        stack,
      });
    };
    const raiseFrom = (raising: StateStack, passed: StateStack = raising) =>
      inFrameOf(ctx, raising, (run) =>
        interruptWithHandlers(run, "test::x", "m", {}, "o", { stack: passed }),
      );
    return { root, a, a1, b, heard, register, raiseFrom };
  }

  it("does not consult a handler registered on a sibling branch", async () => {
    const { a, b, heard, register, raiseFrom } = setup();
    register("sibling", b);
    await raiseFrom(a);
    expect(heard).toEqual([]);
  });

  it("does not let a sibling branch's handler reject the raise", async () => {
    const { a, b, heard, register, raiseFrom } = setup();
    register("sibling rejects", b, "reject");
    const result = await raiseFrom(a);
    expect(heard).toEqual([]);
    expect(isApproved(result)).toBe(true);
  });

  it("does not consult a handler on a sibling of an ancestor branch", async () => {
    const { a1, b, heard, register, raiseFrom } = setup();
    register("uncle", b);
    await raiseFrom(a1);
    expect(heard).toEqual([]);
  });

  it("consults a handler registered on an ancestor stack", async () => {
    const { root, a, a1, heard, register, raiseFrom } = setup();
    register("root", root);
    register("parent", a);
    await raiseFrom(a1);
    expect(heard).toEqual(["parent", "root"]);
  });

  it("consults a handler registered on the raising stack", async () => {
    const { a, heard, register, raiseFrom } = setup();
    register("own", a);
    await raiseFrom(a);
    expect(heard).toEqual(["own"]);
  });

  it("lets a handler on an ancestor stack reject the raise", async () => {
    const { root, a, heard, register, raiseFrom } = setup();
    register("root rejects", root, "reject");
    const result = await raiseFrom(a);
    expect(heard).toEqual(["root rejects"]);
    expect(isRejected(result)).toBe(true);
  });

  it("consults a handler with no stack from every branch", async () => {
    const { root, a, a1, b, heard, register, raiseFrom } = setup();
    register("everywhere", null);
    await raiseFrom(root);
    await raiseFrom(a);
    await raiseFrom(a1);
    await raiseFrom(b);
    expect(heard).toEqual(["everywhere", "everywhere", "everywhere", "everywhere"]);
  });

  it("fails closed: a branch's handler still hears a raise that passes an ancestor of that branch", async () => {
    // A raise path that passes an ancestor of the stack it really runs on
    // is a mistake, but it must not silently skip the handler registered
    // on that real branch.
    const { root, a, a1, heard, register, raiseFrom } = setup();
    register("branch", a1);
    await raiseFrom(a1, root);
    await raiseFrom(a1, a);
    expect(heard).toEqual(["branch", "branch"]);
  });
});
