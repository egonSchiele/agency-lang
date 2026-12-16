import { describe, it, expect, vi, beforeEach } from "vitest";
import { z } from "zod";
import * as smoltalk from "smoltalk";

// Count metered attempts without touching the real usage sink.
vi.mock("./recordPaidUsage.js", () => ({
  meteredDispatch: vi.fn(
    (_ctx: unknown, _stack: unknown, _kind: unknown, dispatch: () => Promise<unknown>) =>
      dispatch(),
  ),
}));

import { meteredDispatch } from "./recordPaidUsage.js";
import { dispatchWithRetry } from "./llmDispatch.js";
import type { PromptConfig } from "./llmClient.js";
import { DEFAULT_RETRY_POLICY } from "./llmRetry.js";
import { runInTestContext } from "./asyncContext.js";
import { ThreadStore } from "./state/threadStore.js";

function ctxWith(client: Record<string, unknown>) {
  return {
    llmClient: client,
    // A call that gives up fires onLLMError, which looks for callbacks.
    stateStack: { collectScopedCallbacks: () => [] },
    callbacks: {},
    isCancelled: () => false,
  } as any;
}

/** Dispatch under a frame built from the test's own ctx. */
function dispatch(args: Omit<Parameters<typeof dispatchWithRetry>[0], "run">) {
  return runInTestContext(args.ctx, args.ctx.stateStack, new ThreadStore(), (run) =>
    dispatchWithRetry({ run, ...args }),
  );
}

const dept = z.union([z.literal("billing"), z.literal("support")]);

function config(over: Partial<PromptConfig> & Record<string, unknown>): PromptConfig {
  return {
    messages: [smoltalk.userMessage("Which department?")],
    responseFormat: z.object({ response: dept }),
    model: "jev-1.13",
    ...over,
  } as PromptConfig;
}

beforeEach(() => {
  vi.mocked(meteredDispatch).mockClear();
});

describe("dispatchWithRetry with a decision call", () => {
  it("refuses a call with no schema before any metered attempt", async () => {
    const decide = vi.fn();
    await expect(
      dispatch({
        ctx: ctxWith({ decide }),
        promptConfig: config({ responseFormat: undefined }),
        prompt: "Which department?",
        stream: false,
        retryPolicy: { ...DEFAULT_RETRY_POLICY, retries: 0 },
        parentSignal: undefined,
      }),
    ).rejects.toThrow(/type annotation/);
    expect(meteredDispatch).not.toHaveBeenCalled();
    expect(decide).not.toHaveBeenCalled();
  });

  it("refuses a call with tools before any metered attempt", async () => {
    const decide = vi.fn();
    await expect(
      dispatch({
        ctx: ctxWith({ decide }),
        promptConfig: config({ tools: [{ name: "t", schema: z.object({}) }] }),
        prompt: "Which department?",
        stream: false,
        retryPolicy: { ...DEFAULT_RETRY_POLICY, retries: 0 },
        parentSignal: undefined,
      }),
    ).rejects.toThrow(/cannot call tools/);
    expect(meteredDispatch).not.toHaveBeenCalled();
  });

  it("meters a sent decision call under the decision kind", async () => {
    const decide = vi.fn(async () => ({
      success: true as const,
      value: {
        answers: {
          answer: {
            type: "choice",
            choice: "billing",
            confidence: 1,
            probabilities: { billing: 1, support: 0 },
          },
        },
        usage: { inputTokens: 1, outputTokens: 0 },
        model: "jev-1.13",
      },
    }));
    const { completion, usageKind } = await dispatch({
      ctx: ctxWith({ decide }),
      promptConfig: config({}),
      prompt: "Which department?",
      stream: false,
      retryPolicy: { ...DEFAULT_RETRY_POLICY, retries: 0 },
      parentSignal: undefined,
    });
    expect(JSON.parse(completion.output!)).toEqual({ response: "billing" });
    expect(usageKind).toBe("decision");
    expect(vi.mocked(meteredDispatch).mock.calls[0][2]).toBe("decision");
  });
});

describe('dispatchWithRetry with type: "decision"', () => {
  const sent = {
    success: true as const,
    value: {
      answers: { answer: { type: "choice", choice: "billing" } },
      usage: { inputTokens: 1, outputTokens: 0 },
      model: "gpt-4o-mini",
    },
  };

  it("meters a decision call on a model the catalog lists as text under the decision kind", async () => {
    const decide = vi.fn(async () => sent);
    const { usageKind } = await dispatch({
      ctx: ctxWith({ decide }),
      promptConfig: config({ model: "gpt-4o-mini", type: "decision" }),
      prompt: "Which department?",
      stream: false,
      retryPolicy: { ...DEFAULT_RETRY_POLICY, retries: 0 },
      parentSignal: undefined,
    });
    expect(decide).toHaveBeenCalledTimes(1);
    expect(usageKind).toBe("decision");
    expect(vi.mocked(meteredDispatch).mock.calls[0][2]).toBe("decision");
  });

  it("fails once, unretried, with smoltalk's message naming a provider that cannot answer", async () => {
    // The real smoltalk decide() refuses a chat provider before it sends.
    const decide = vi.fn((state, questions, cfg, signal) =>
      smoltalk.decide(state, questions, { ...cfg, abortSignal: signal }),
    );
    const failed = dispatch({
      ctx: ctxWith({ decide }),
      promptConfig: config({ model: "new-decider", provider: "anthropic", type: "decision" }),
      prompt: "Which department?",
      stream: false,
      retryPolicy: { ...DEFAULT_RETRY_POLICY, retries: 2 },
      parentSignal: undefined,
    });
    await expect(failed).rejects.toThrow('Provider "anthropic" does not answer decisions.');
    expect(decide).toHaveBeenCalledTimes(1);
  });

  it("tells onLLMError the model and provider the failed call asked for", async () => {
    const decide = vi.fn((state, questions, cfg, signal) =>
      smoltalk.decide(state, questions, { ...cfg, abortSignal: signal }),
    );
    const onLLMError = vi.fn();
    const ctx = ctxWith({ decide });
    ctx.callbacks = { onLLMError };
    const failed = dispatch({
      ctx,
      promptConfig: config({ model: "new-decider", provider: "anthropic", type: "decision" }),
      prompt: "Which department?",
      stream: false,
      retryPolicy: { ...DEFAULT_RETRY_POLICY, retries: 0 },
      parentSignal: undefined,
    });
    await expect(failed).rejects.toThrow();
    expect(onLLMError).toHaveBeenCalledTimes(1);
    expect(onLLMError.mock.calls[0][0]).toMatchObject({
      model: "new-decider",
      provider: "anthropic",
      attempts: 1,
    });
  });

  it("tells onLLMTimeout and onLLMRetry the model and provider the call asked for", async () => {
    // The first attempt hangs until its deadline, and the second answers.
    const decide = vi
      .fn(async () => sent)
      .mockImplementationOnce(
        (_state?: unknown, _questions?: unknown, _cfg?: unknown, signal?: AbortSignal) =>
          new Promise((_resolve, reject) => {
            signal?.addEventListener("abort", () => reject(signal.reason));
          }),
      );
    const onLLMTimeout = vi.fn();
    const onLLMRetry = vi.fn();
    const ctx = ctxWith({ decide });
    ctx.callbacks = { onLLMTimeout, onLLMRetry };
    await dispatch({
      ctx,
      promptConfig: config({ model: "gpt-4o-mini", provider: "openai", type: "decision" }),
      prompt: "Which department?",
      stream: false,
      retryPolicy: {
        ...DEFAULT_RETRY_POLICY,
        retries: 1,
        timeout: 20,
        backoff: { initial: 1, factor: 1, max: 1 },
      },
      parentSignal: undefined,
    });
    const asked = { model: "gpt-4o-mini", provider: "openai" };
    expect(onLLMTimeout.mock.calls.map(([data]) => data)).toEqual([
      { ...asked, limitMs: 20, attempt: 0 },
    ]);
    expect(onLLMRetry.mock.calls.map(([data]) => data)).toEqual([
      expect.objectContaining({ ...asked, reason: "timeout", attempt: 1 }),
    ]);
  });
});
