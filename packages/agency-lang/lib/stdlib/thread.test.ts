import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as smoltalk from "smoltalk";
import type { DecideResult } from "smoltalk";
import { runInTestContext, withRun } from "../runtime/asyncContext.js";
import { RuntimeContext } from "../runtime/state/context.js";
import { StateStack } from "../runtime/state/stateStack.js";
import { ThreadStore } from "../runtime/state/threadStore.js";
import { AgencyAbort, AgencyCancelledError, makeAbortCause } from "../runtime/errors.js";
import { TimeGuard } from "../runtime/guard.js";
import { isFailure } from "../runtime/result.js";
import { MAX_REPLY_ATTACHMENT_BYTES } from "../config/config.js";
import { _endTurn, _handBack, _lastReply, _runGuarded, _viewFilePrecheck } from "./thread.js";

describe("_viewFilePrecheck", () => {
  let tmp: string;
  beforeEach(() => {
    // realpath: on macOS os.tmpdir() sits under /var, which is a symlink.
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "viewfile-")));
  });
  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("classifies png as image and pdf as pdf", async () => {
    const png = path.join(tmp, "a.png");
    const pdf = path.join(tmp, "b.pdf");
    fs.writeFileSync(png, "x");
    fs.writeFileSync(pdf, "x");
    expect(await _viewFilePrecheck(png)).toEqual({ kind: "image" });
    expect(await _viewFilePrecheck(pdf)).toEqual({ kind: "pdf" });
  });

  it("refuses an extension the reply pipeline cannot send", async () => {
    const txt = path.join(tmp, "notes.txt");
    fs.writeFileSync(txt, "x");
    await expect(_viewFilePrecheck(txt)).rejects.toThrow(/\.txt.*\.png/);
  });

  it("refuses a missing file", async () => {
    await expect(_viewFilePrecheck(path.join(tmp, "gone.png"))).rejects.toThrow(/not found/);
  });

  it("refuses a directory named like an image", async () => {
    const dir = path.join(tmp, "folder.png");
    fs.mkdirSync(dir);
    await expect(_viewFilePrecheck(dir)).rejects.toThrow(/not a regular file/);
  });

  it("refuses a file over the size cap", async () => {
    const big = path.join(tmp, "big.png");
    const fd = fs.openSync(big, "w");
    fs.ftruncateSync(fd, MAX_REPLY_ATTACHMENT_BYTES + 1);
    fs.closeSync(fd);
    await expect(_viewFilePrecheck(big)).rejects.toThrow(/attachment limit/);
  });
});

function makeCtx() {
  return new RuntimeContext({
    statelogConfig: {
      host: "https://example.com",
      apiKey: "test-api-key",
      projectId: "test-project",
      debugMode: false,
    },
    smoltalkDefaults: {},
    dirname: process.cwd(),
  });
}

describe("_runGuarded — FailureOpts parity (C2)", () => {
  it("converts an OWNED guard trip and preserves functionName 'guard'", async () => {
    // The agency `try block()` this replaced lowered to __tryCall with
    // { checkpoint, functionName: <enclosing fn> = "guard", args }. _runGuarded
    // MUST forward the same opts (only adding ownedGuardIds) — a naive
    // { ownedGuardIds } would silently drop the Failure metadata that
    // retry/checkpoint + error reporting depend on.
    const ctx = makeCtx();
    const execCtx = await ctx.createExecutionContext({ runId: "r1" });
    await runInTestContext(execCtx, execCtx.stateStack, new ThreadStore(), async () => {
      const block = () => {
        throw new AgencyAbort(
          "trip",
          makeAbortCause({
            kind: "guardTrip",
            dimension: "time",
            limit: 20,
            spent: 21,
            guardId: "g1",
          }),
        );
      };
      const result = await _runGuarded(["g1"], block);
      expect(isFailure(result)).toBe(true);
      expect((result as { data: { type: string } }).data.type).toBe("timeoutFailure");
      expect((result as { functionName: string | null }).functionName).toBe("guard");
    });
  });

  it("re-throws a trip it does NOT own (outer guard's id), preserving the abort", async () => {
    const ctx = makeCtx();
    const execCtx = await ctx.createExecutionContext({ runId: "r1" });
    await runInTestContext(execCtx, execCtx.stateStack, new ThreadStore(), async () => {
      const block = () => {
        throw new AgencyAbort(
          "trip",
          makeAbortCause({
            kind: "guardTrip",
            dimension: "time",
            limit: 20,
            spent: 21,
            guardId: "gOUTER",
          }),
        );
      };
      await expect(_runGuarded(["gINNER"], block)).rejects.toBeInstanceOf(AgencyAbort);
    });
  });

  // `_guard` stops at a cancel, so its _popGuard statement never runs. The
  // REPL goes on after one. A guard left on its stack would stay held, and a
  // run never pauses while a guard is held.
  it("takes its guards off the stack when a cancel ends the block", async () => {
    const ctx = makeCtx();
    const execCtx = await ctx.createExecutionContext({ runId: "r1" });
    const stack = execCtx.stateStack;
    const guard = new TimeGuard(1000);
    stack.pushGuard(guard);
    stack.holdGuards([guard.guardId]);
    await runInTestContext(execCtx, stack, new ThreadStore(), async () => {
      const block = () => {
        throw new AgencyCancelledError();
      };
      await expect(_runGuarded([guard.guardId], block)).rejects.toBeInstanceOf(
        AgencyCancelledError,
      );
    });
    expect(stack.guards).toEqual([]);
    expect(stack.hasSuspendedGuard()).toBe(false);
  });
});

function threadsWith(messages: smoltalk.Message[]): ThreadStore {
  const threads = new ThreadStore();
  const active = threads.getOrCreateActive();
  for (const message of messages) {
    active.push(message);
  }
  return threads;
}

async function lastReplyOn(threads: ThreadStore) {
  const ctx = makeCtx();
  const execCtx = await ctx.createExecutionContext({ runId: "r1" });
  return runInTestContext(execCtx, execCtx.stateStack, threads, () => _lastReply());
}

describe("_lastReply", () => {
  it("is null when the thread has no assistant message", async () => {
    const reply = await lastReplyOn(threadsWith([smoltalk.userMessage("hi")]));
    expect(reply).toBeNull();
  });

  it("returns the last assistant message's extras, even when a later message follows it", async () => {
    // Typed as smoltalk's DecideResult on purpose: `answers` is passed
    // through to Agency's DecisionAnswer types field for field, so a change
    // to that shape in smoltalk must fail here, not in a user's program.
    const decision: DecideResult = {
      answers: {
        answer: {
          type: "choice",
          choice: "billing",
          confidence: 0.9,
          probabilities: { billing: 0.9 },
        },
      },
      usage: { inputTokens: 5, outputTokens: 0 },
      model: "jev",
    };
    const threads = threadsWith([
      smoltalk.userMessage("which team?"),
      smoltalk.assistantMessage(JSON.stringify({ response: "billing" }), {
        rawData: decision,
        usage: { inputTokens: 5, outputTokens: 0 },
        cost: { inputCost: 0.001, outputCost: 0, totalCost: 0.001, currency: "USD" },
      }),
      smoltalk.userMessage("thanks"),
    ]);
    expect(await lastReplyOn(threads)).toEqual({
      content: JSON.stringify({ response: "billing" }),
      thinkingBlocks: [],
      logprobs: [],
      usage: { inputTokens: 5, outputTokens: 0 },
      cost: 0.001,
      answers: decision.answers,
      rawData: decision,
    });
  });

  it("passes on a choice answer with no confidence and no probabilities", async () => {
    // Some decision models leave both out. Agency reads a missing field as
    // null, so the answer must reach the program without them.
    const decision: DecideResult = {
      answers: { answer: { type: "choice", choice: "billing" } },
      usage: { inputTokens: 5, outputTokens: 0 },
      model: "gpt-6-luna",
    };
    const threads = threadsWith([
      smoltalk.assistantMessage(JSON.stringify({ response: "billing" }), { rawData: decision }),
    ]);
    const reply = await lastReplyOn(threads);
    expect(reply?.answers).toEqual({ answer: { type: "choice", choice: "billing" } });
  });

  it("gives null and empty values for a reply that carried nothing extra", async () => {
    const reply = await lastReplyOn(threadsWith([smoltalk.assistantMessage("plain")]));
    expect(reply).toEqual({
      content: "plain",
      thinkingBlocks: [],
      logprobs: [],
      usage: null,
      cost: null,
      answers: null,
      rawData: null,
    });
  });

  it("does not mistake another provider's rawData for decision answers", async () => {
    const threads = threadsWith([
      smoltalk.assistantMessage("plain", {
        rawData: { id: "chatcmpl-1", object: "chat.completion" },
      }),
    ]);
    const reply = await lastReplyOn(threads);
    expect(reply?.answers).toBeNull();
    expect(reply?.rawData).toEqual({ id: "chatcmpl-1", object: "chat.completion" });
  });

  it("gives null answers when rawData carries a non-object `answers`", async () => {
    // A provider whose rawData happens to have an `answers` field that is not a
    // record must not be handed back as decision answers — a caller reading
    // `reply.answers.answer` would crash. rawData itself is preserved.
    const threads = threadsWith([
      smoltalk.assistantMessage("plain", { rawData: { answers: "explanation" } }),
    ]);
    const reply = await lastReplyOn(threads);
    expect(reply?.answers).toBeNull();
    expect(reply?.rawData).toEqual({ answers: "explanation" });
  });

  it("returns the reply's logprobs, with an empty top when there were no alternatives", async () => {
    const threads = threadsWith([
      smoltalk.assistantMessage("Hi!", {
        logprobs: [
          { token: "Hi", logprob: -0.1, top: [{ token: "Hey", logprob: -1.9 }] },
          { token: "!", logprob: -0.5 },
        ],
      }),
    ]);
    const reply = await lastReplyOn(threads);
    expect(reply?.logprobs).toEqual([
      { token: "Hi", logprob: -0.1, top: [{ token: "Hey", logprob: -1.9 }] },
      { token: "!", logprob: -0.5, top: [] },
    ]);
  });

  it("returns an empty logprobs array for a reply without them", async () => {
    const reply = await lastReplyOn(threadsWith([smoltalk.assistantMessage("plain")]));
    expect(reply?.logprobs).toEqual([]);
  });
});

describe("_endTurn and _handBack", () => {
  async function inFrame(insideTool: boolean, body: () => void) {
    const ctx = makeCtx();
    const execCtx = await ctx.createExecutionContext({ runId: "r1" });
    const errors: unknown[] = [];
    execCtx.statelogClient.error = ((event: unknown) => {
      errors.push(event);
    }) as typeof execCtx.statelogClient.error;
    const toolStack = execCtx.stateStack;
    await runInTestContext(execCtx, toolStack, new ThreadStore(), (run) => {
      if (!insideTool) {
        return body();
      }
      // The tool loop records the invocation's stack on the frame; the
      // code may run on another stack, as a parallel branch of the body does.
      const branch = new StateStack();
      return withRun({ ...run, stack: branch, toolInvocationStack: toolStack }, body);
    });
    return { stack: toolStack, errors };
  }

  it("_endTurn with no frame is a no-op", () => {
    expect(() => _endTurn("llm")).not.toThrow();
  });

  it("_endTurn outside a tool invocation writes a statelog error and marks nothing", async () => {
    const { stack, errors } = await inFrame(false, () => _endTurn("llm"));
    expect(errors).toHaveLength(1);
    expect(JSON.stringify(errors[0])).toContain("endTurn");
    expect(stack.drainTurnMarks().endTurn).toBe(false);
  });

  it("_endTurn inside a tool invocation marks the invocation's stack, not the branch's", async () => {
    const { stack, errors } = await inFrame(true, () => _endTurn("turn"));
    expect(errors).toHaveLength(0);
    expect(stack.drainTurnMarks()).toEqual({ endTurn: true, scope: "turn", message: null });
  });

  it("_handBack outside a tool invocation writes a statelog error and records nothing", async () => {
    const { stack, errors } = await inFrame(false, () => _handBack("m"));
    expect(errors).toHaveLength(1);
    expect(JSON.stringify(errors[0])).toContain("handBack");
    expect(stack.drainTurnMarks().message).toBeNull();
  });

  it("_handBack inside a tool invocation records the message, even an empty one", async () => {
    const { stack } = await inFrame(true, () => _handBack(""));
    // The tool loop is what ignores an empty message; the helper is a plain writer.
    expect(stack.drainTurnMarks().message).toBe("");
  });
});
