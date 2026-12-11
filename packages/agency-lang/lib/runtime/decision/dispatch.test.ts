import { describe, it, expect, vi } from "vitest";
import { z } from "zod";
import * as smoltalk from "smoltalk";
import { isDecisionCall, dispatchDecision, stateMessages, questionCapFor } from "./dispatch.js";
import { DecisionCollector, DEFAULT_QUESTION_CAP } from "./collector.js";
import type { PromptConfig } from "../llmClient.js";

const dept = z.union([z.literal("billing"), z.literal("support")]);

function base(over: Partial<PromptConfig> & Record<string, unknown>): PromptConfig {
  return {
    messages: [smoltalk.userMessage("Which department?")],
    responseFormat: z.object({ response: dept }),
    ...over,
  } as PromptConfig;
}

const answer = {
  type: "choice" as const,
  choice: "billing",
  confidence: 0.9,
  probabilities: { billing: 0.9, support: 0.1 },
};

function okDecide() {
  return vi.fn(async () => ({
    success: true as const,
    value: {
      answers: { answer },
      usage: { inputTokens: 40, outputTokens: 0 },
      cost: { inputCost: 0.000002, outputCost: 0, totalCost: 0.000002, currency: "USD" },
      model: "jev-1.13-x",
    },
  }));
}

function ctxWith(decide: unknown) {
  return { llmClient: { decide } } as any;
}

/** A run that carries just the context, for a call outside any block. */
function runWith(decide: unknown) {
  return { ctx: ctxWith(decide) } as any;
}

describe("isDecisionCall", () => {
  it("is true for an explicit typesafe provider with any model", () => {
    expect(isDecisionCall(base({ model: "my-laya", provider: "typesafe" }))).toBe(true);
  });

  it("is true for a registry decision model with no provider", () => {
    expect(isDecisionCall(base({ model: "jev-1.13" }))).toBe(true);
  });

  it("falls back to the model name when the provider has no registry entry", () => {
    expect(isDecisionCall(base({ model: "jev-1.13", provider: "openai-responses" }))).toBe(true);
  });

  it("is false for a registry text model, whatever provider is on the call", () => {
    expect(isDecisionCall(base({ model: "gpt-4o-mini" }))).toBe(false);
    expect(isDecisionCall(base({ model: "gpt-4o-mini", provider: "openai-responses" }))).toBe(
      false,
    );
    // A default provider of typesafe must not capture a stdlib text call.
    expect(isDecisionCall(base({ model: "gpt-4o-mini", provider: "typesafe" }))).toBe(false);
  });

  it("is false for an unknown model with no provider, and for no model at all", () => {
    expect(isDecisionCall(base({ model: "nobody-knows-me" }))).toBe(false);
    expect(isDecisionCall(base({}))).toBe(false);
  });
});

describe("isDecisionCall with the type option", () => {
  it("is a decision call when the type is decision, even for a text catalog entry", () => {
    expect(isDecisionCall(base({ model: "gpt-4o-mini", type: "decision" }))).toBe(true);
  });

  it("is a text call when the type is text, even for a decision catalog entry", () => {
    expect(isDecisionCall(base({ model: "jev-1.13", type: "text" }))).toBe(false);
  });

  it("is a decision call for an unknown model under any provider when the type is decision", () => {
    expect(
      isDecisionCall(base({ model: "new-decider", provider: "anthropic", type: "decision" })),
    ).toBe(true);
  });

  it("keeps the catalog's answer for a model with both entries when the option is absent", () => {
    // gpt-6-luna's first entry under openai is text, so with no option it is a chat call.
    expect(isDecisionCall(base({ model: "gpt-6-luna", provider: "openai" }))).toBe(false);
  });

  it("keeps the old rule for an unknown model with no option", () => {
    expect(isDecisionCall(base({ model: "nobody-knows-me", provider: "typesafe" }))).toBe(true);
    expect(isDecisionCall(base({ model: "nobody-knows-me", provider: "anthropic" }))).toBe(false);
  });
});

describe("provider-specific decision records", () => {
  const modelData: smoltalk.ModelDataBlob = {
    schemaVersion: 1,
    generatedAt: "2026-09-26T00:00:00Z",
    hostedTools: [],
    models: [
      { type: "decision", modelName: "gpt-4o-mini", provider: "decision-host", maxQuestions: 2 },
      { type: "decision", modelName: "jev-1.13", provider: "openrouter", maxQuestions: 3 },
      { ...smoltalk.getModel("gpt-4o-mini")!, modelName: "jev-1.13", provider: "text-host" },
    ],
  };

  it("uses the selected provider's model type when names collide", () => {
    expect(
      isDecisionCall(
        base({ model: "gpt-4o-mini", provider: "decision-host", metadata: { modelData } }),
      ),
    ).toBe(true);
    expect(
      isDecisionCall(base({ model: "jev-1.13", provider: "text-host", metadata: { modelData } })),
    ).toBe(false);
  });

  it("uses the selected provider's question cap", () => {
    expect(
      questionCapFor(base({ model: "jev-1.13", provider: "openrouter", metadata: { modelData } })),
    ).toBe(3);
  });
});

describe("stateMessages", () => {
  it("is the thread before the prompt", () => {
    const messages = [smoltalk.userMessage("ticket"), smoltalk.userMessage("Which department?")];
    expect(stateMessages(messages)).toEqual([messages[0]]);
  });

  it("is the prompt itself when the thread holds nothing else", () => {
    const messages = [smoltalk.userMessage("Which department?")];
    expect(stateMessages(messages)).toEqual(messages);
  });
});

describe("dispatchDecision", () => {
  it("sends the thread as state and the schema as questions", async () => {
    const decide = okDecide();
    const signal = new AbortController().signal;
    await dispatchDecision(
      runWith(decide),
      base({
        model: "jev-1.13",
        abortSignal: signal,
        apiKey: { typesafe: "call-key" },
        metadata: {
          apiKey: { typesafe: "meta-key", openAi: "o" },
          baseUrl: { typesafe: "http://localhost:8000" },
        },
      }),
    );
    expect(decide).toHaveBeenCalledTimes(1);
    const [state, questions, config, sig] = decide.mock.calls[0] as unknown as [
      unknown,
      Record<string, { type: string }>,
      Record<string, unknown>,
      AbortSignal,
    ];
    expect(state).toEqual([{ role: "user", content: "Which department?" }]);
    expect(questions.answer.type).toBe("choice");
    // The same key rule a text call uses: the per-call map wins over the
    // config map, one provider slot at a time.
    expect(config).toEqual({
      model: "jev-1.13",
      provider: "typesafe",
      apiKey: { typesafe: "call-key", openAi: "o" },
      baseUrl: { typesafe: "http://localhost:8000" },
      modelData: undefined,
    });
    expect(sig).toBe(signal);
  });

  it("preserves OpenRouter routing and merges its per-call key over the configured keys", async () => {
    const decide = okDecide();
    await dispatchDecision(
      runWith(decide),
      base({
        model: "jev-1.13",
        provider: "openrouter",
        apiKey: { openRouter: "call-key" },
        metadata: {
          apiKey: { openRouter: "configured-key", typesafe: "typesafe-key" },
          baseUrl: { openRouter: "https://gateway.example/api" },
        },
      }),
    );
    expect((decide.mock.calls[0] as unknown[])[2]).toEqual({
      model: "jev-1.13",
      provider: "openrouter",
      apiKey: { openRouter: "call-key", typesafe: "typesafe-key" },
      baseUrl: { openRouter: "https://gateway.example/api" },
      modelData: undefined,
    });
  });

  it("returns a completion with the enveloped JSON value, the usage, the cost, and the raw answers", async () => {
    const { completion } = await dispatchDecision(runWith(okDecide()), base({ model: "jev-1.13" }));
    expect(JSON.parse(completion.output!)).toEqual({ response: "billing" });
    expect(completion.toolCalls).toEqual([]);
    expect(completion.usage).toEqual({ inputTokens: 40, outputTokens: 0 });
    expect(completion.cost?.totalCost).toBe(0.000002);
    expect(completion.model).toBe("jev-1.13-x");
    expect(completion.stopReason).toBe("stop");
    expect((completion.rawData as { answers: Record<string, unknown> }).answers.answer).toEqual(
      answer,
    );
  });

  it("returns what the model was sent and what it answered, for the log", async () => {
    const { decision } = await dispatchDecision(runWith(okDecide()), base({ model: "jev-1.13" }));
    expect(decision.state).toEqual([{ role: "user", content: "Which department?" }]);
    expect(Object.keys(decision.questions)).toEqual(["answer"]);
    expect(decision.questions.answer.type).toBe("choice");
    expect(decision.answers).toEqual({ answer });
  });

  it("logs a state with text only: an image part never reaches the state or the log", async () => {
    const { decision } = await dispatchDecision(
      runWith(okDecide()),
      base({
        model: "jev-1.13",
        messages: [
          smoltalk.userMessage([
            { type: "text", text: "Which department?" },
            { type: "image", data: "data:image/png;base64,AAAA", mimeType: "image/png" } as any,
          ]),
        ],
      }),
    );
    expect(JSON.stringify(decision.state)).not.toContain("base64");
    expect(decision.state).toEqual([{ role: "user", content: "Which department?" }]);
  });

  it("throws before calling the client when there is no schema", async () => {
    const decide = vi.fn();
    await expect(
      dispatchDecision(runWith(decide), base({ model: "jev-1.13", responseFormat: undefined })),
    ).rejects.toThrow(/type annotation/);
    expect(decide).not.toHaveBeenCalled();
  });

  it("throws before calling the client when tools are given", async () => {
    const decide = vi.fn();
    await expect(
      dispatchDecision(
        runWith(decide),
        base({ model: "jev-1.13", tools: [{ name: "t", schema: z.object({}) }] }),
      ),
    ).rejects.toThrow(/cannot call tools/);
    expect(decide).not.toHaveBeenCalled();
  });

  it("throws when the client has no decide method", async () => {
    await expect(
      dispatchDecision({ ctx: { llmClient: {} } } as any, base({ model: "jev-1.13" })),
    ).rejects.toThrow(/does not support decision models/);
  });

  it("throws the failure message when the client fails", async () => {
    const decide = vi.fn(async () => ({
      success: false as const,
      error: "No TypeSafe API key provided.",
    }));
    await expect(dispatchDecision(runWith(decide), base({ model: "jev-1.13" }))).rejects.toThrow(
      /No TypeSafe API key/,
    );
  });

  it("carries the failure's HTTP status onto the thrown error", async () => {
    const decide = vi.fn(async () => ({
      success: false as const,
      error: "Decision request failed: rate limited",
      status: 429,
    }));
    await expect(
      dispatchDecision(runWith(decide), base({ model: "jev-1.13" })),
    ).rejects.toMatchObject({ status: 429 });
  });

  it("throws a plain error when the failure has no status", async () => {
    const decide = vi.fn(async () => ({
      success: false as const,
      error: "Decision request failed: socket hang up",
    }));
    const err = await dispatchDecision(runWith(decide), base({ model: "jev-1.13" })).catch(
      (e) => e,
    );
    expect(err).toBeInstanceOf(Error);
    expect("status" in err).toBe(false);
  });

  it("throws when the answers do not fit the schema", async () => {
    const decide = vi.fn(async () => ({
      success: true as const,
      value: {
        answers: { answer: { type: "noul", noul: 0.3 } },
        usage: { inputTokens: 1, outputTokens: 0 },
        model: "m",
      },
    }));
    await expect(dispatchDecision(runWith(decide), base({ model: "jev-1.13" }))).rejects.toThrow(
      /answered "answer" as a noul, but a choice was asked/,
    );
  });
});

describe("dispatchDecision inside a block", () => {
  it("submits to the run's collector instead of the client", async () => {
    const decide = vi.fn(); // must never be called directly
    const sent: Array<{ state: unknown; questions: Record<string, unknown> }> = [];
    const collector = new DecisionCollector(
      ["arm"],
      async (state, questions) => {
        sent.push({ state, questions });
        return {
          success: true as const,
          value: {
            answers: {
              c1_answer: {
                type: "choice" as const,
                choice: "billing",
                confidence: 1,
                probabilities: { billing: 1 },
              },
            },
            usage: { inputTokens: 4, outputTokens: 0 },
            model: "jev-1.13",
          },
        };
      },
      { runRound: (_report, work) => work(), capReached: () => {} },
    );
    const ctx = ctxWith(decide);
    const frame = {
      ctx,
      stack: {} as any,
      threads: {} as any,
      globals: {} as any,
      decisions: { collector, armKey: "arm" },
    };
    const onSent = vi.fn();
    const { completion } = await dispatchDecision(
      frame as any,
      base({ model: "jev-1.13" }),
      undefined,
      onSent,
    );
    expect(decide).not.toHaveBeenCalled();
    expect(sent).toHaveLength(1);
    expect(Object.keys(sent[0].questions)).toEqual(["c1_answer"]);
    expect(JSON.parse(completion.output!)).toEqual({ response: "billing" });
    expect(onSent).toHaveBeenCalledTimes(1);
    expect(onSent.mock.calls[0][0]).toMatch(/.+/);
    // The id is the log's, never the reply's: rawData stays the model's answer.
    expect(Object.keys(completion.rawData as object)).not.toContain("requestId");
  });

  it("sends directly when the run has no collector", async () => {
    const decide = okDecide(); // the file's existing helper
    const ctx = ctxWith(decide);
    const frame = { ctx, stack: {} as any, threads: {} as any, globals: {} as any };
    const onSent = vi.fn();
    await dispatchDecision(frame as any, base({ model: "jev-1.13" }), undefined, onSent);
    expect(decide).toHaveBeenCalledTimes(1);
    expect(onSent).not.toHaveBeenCalled();
  });
});

describe("questionCapFor", () => {
  it("is the registry cap for a known model and the default otherwise", () => {
    expect(questionCapFor(base({ model: "jev-1.13" }))).toBe(64);
    expect(questionCapFor(base({ model: "my-laya", provider: "typesafe" }))).toBe(
      DEFAULT_QUESTION_CAP,
    );
  });

  it("is the decision entry's cap for a name that also has a text entry", () => {
    expect(
      questionCapFor(base({ model: "gpt-6-luna", provider: "openai", type: "decision" })),
    ).toBe(400);
  });
});
