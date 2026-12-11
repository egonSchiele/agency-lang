// A decision call that a block sent with others logs the request it went out
// in, as `decisionRequest`, on the line that ends it. See "Batching inside
// `parallel`" in docs/dev/llm/decision-models.md.
import { describe, it, expect, vi } from "vitest";
import { z } from "zod";
import { failure, success, type Result } from "smoltalk";
import { runInTestContext, withRun } from "./asyncContext.js";
import { DeterministicClient } from "./deterministicClient.js";
import { DecisionCollector, type DecisionBatchReport } from "./decision/collector.js";
import { GuardTripRetry, throwRetryForResumableTrip } from "./guardTripInterrupt.js";
import type { DecideResult } from "./llmClient.js";
import { runPrompt } from "./prompt.js";
import { RuntimeContext } from "./state/context.js";
import { ThreadStore } from "./state/threadStore.js";

const yes: DecideResult = {
  answers: { c1_answer: { type: "noul", noul: 0.9 } },
  usage: { inputTokens: 4, outputTokens: 0 },
  model: "jev-1.13",
};

/** Sends each request with the next of `replies`, recording each round. */
function collectorWith(replies: Array<Result<DecideResult>>) {
  const reports: DecisionBatchReport[] = [];
  const collector = new DecisionCollector(
    ["arm"],
    async () => {
      const reply = replies.shift();
      if (reply === undefined) throw new Error("no reply left");
      return reply;
    },
    {
      runRound: async (report, work) => {
        reports.push(report);
        await work();
      },
      capReached: () => {},
    },
  );
  return { collector, reports };
}

function setup() {
  const ctx = new RuntimeContext({
    statelogConfig: {
      host: "https://example.com",
      apiKey: "test",
      projectId: "test",
      debugMode: false,
    },
    smoltalkDefaults: { model: "jev-1.13" },
    dirname: "/tmp",
  });
  ctx.setLLMClient(new DeterministicClient([]));
  const completions = vi.spyOn(ctx.statelogClient, "promptCompletion").mockResolvedValue();
  const errors = vi.spyOn(ctx.statelogClient, "error").mockResolvedValue();
  return { ctx, completions, errors };
}

function ask(
  ctx: RuntimeContext<any>,
  collector: DecisionCollector | undefined,
  clientConfig: Record<string, unknown> = {},
) {
  const threads = ThreadStore.withDefaultActive(ctx.statelogClient);
  return runInTestContext(ctx, ctx.stateStack, threads, (run) =>
    withRun(
      collector === undefined ? run : { ...run, decisions: { collector, armKey: "arm" } },
      (inner) =>
        runPrompt(inner, {
          prompt: "Is this spam?",
          messages: threads.getOrCreateActive(),
          responseFormat: z.object({ response: z.boolean() }),
          clientConfig: { model: "jev-1.13", ...clientConfig },
        }),
    ),
  );
}

describe("a decision call's request in the log", () => {
  it("logs the request on the completion of a batched call", async () => {
    const { ctx, completions } = setup();
    const { collector, reports } = collectorWith([success(yes)]);
    expect(await ask(ctx, collector)).toBe(true);
    const id = reports[0].groups[0].requestId;
    expect(id).toMatch(/.+/);
    expect(completions.mock.calls[0][0]).toMatchObject({ decisionRequest: id });
  });

  it("logs the request on the llmError of a batched call whose request failed", async () => {
    const { ctx, errors } = setup();
    const { collector, reports } = collectorWith([failure("Jev is down")]);
    await expect(ask(ctx, collector, { retries: 0 })).rejects.toThrow();
    const logged = errors.mock.calls.map((call) => call[0]);
    expect(logged).toContainEqual(
      expect.objectContaining({
        errorType: "llmError",
        decisionRequest: reports[0].groups[0].requestId,
      }),
    );
  });

  it("logs the last request's id when a failed call is retried", async () => {
    const { ctx, completions } = setup();
    // "fetch failed" reads as a dropped connection, which is retried.
    const { collector, reports } = collectorWith([
      failure("fetch failed"),
      success({ ...yes, answers: { c2_answer: { type: "noul", noul: 0.9 } } }),
    ]);
    expect(await ask(ctx, collector, { retries: 1, backoff: { initial: 1 } })).toBe(true);
    expect(reports).toHaveLength(2);
    const [first, second] = reports.map((report) => report.groups[0].requestId);
    expect(second).not.toBe(first);
    expect(completions.mock.calls[0][0]).toMatchObject({ decisionRequest: second });
  });

  it("logs no request for a call sent alone", async () => {
    const { ctx, completions } = setup();
    ctx.setLLMClient(
      new DeterministicClient([{ decide: { answer: { type: "noul", noul: 0.9 } } }]),
    );
    expect(await ask(ctx, undefined)).toBe(true);
    expect(completions.mock.calls[0][0].decisionRequest).toBeUndefined();
  });
});

describe("a decision call that did not get its answer", () => {
  it("logs the request on the llmError of a call whose own timeout ran out in flight", async () => {
    const { ctx, errors } = setup();
    const reports: DecisionBatchReport[] = [];
    // Jev never answers, so the call's 20 ms timeout ends it.
    const collector = new DecisionCollector(["arm"], () => new Promise(() => {}), {
      runRound: async (report, work) => {
        reports.push(report);
        await work();
      },
      capReached: () => {},
    });
    await expect(ask(ctx, collector, { retries: 0, timeout: 20 })).rejects.toThrow();
    expect(errors.mock.calls.map((call) => call[0])).toContainEqual(
      expect.objectContaining({
        errorType: "llmError",
        decisionRequest: reports[0].groups[0].requestId,
      }),
    );
  });

  it("logs the request when a guard trip cancels the call for a retry", () => {
    const cancelled = vi.fn();
    const run = {
      ctx: { stateStack: { guards: [{ guardId: "g1", isRootBudget: false }] } },
      threads: { activeId: () => "t1" },
      log: { promptCancelled: cancelled },
    };
    expect(() =>
      throwRetryForResumableTrip({ kind: "guardTrip", guardId: "g1" }, run as any, undefined, "R1"),
    ).toThrow(GuardTripRetry);
    expect(cancelled).toHaveBeenCalledWith({ threadId: "t1", decisionRequest: "R1" });
  });
});
