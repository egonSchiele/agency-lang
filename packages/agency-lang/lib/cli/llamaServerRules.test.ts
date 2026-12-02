import { describe, it, expect } from "vitest";
import { applyRequestRules } from "./requestRules.js";
import {
  LLAMA_SERVER_RULES,
  thinkingBudgetWithin,
  withOneSystemMessage,
  withoutSchemaWhenToolsAllowed,
} from "./llamaServerRules.js";

/** A chat request with `fields` added, through the llama-server rule. */
function prepare(fields: Record<string, unknown>, path = "/v1/chat/completions") {
  return applyRequestRules(LLAMA_SERVER_RULES, {
    method: "POST",
    path,
    body: { model: "m", messages: [{ role: "user", content: "hi" }], ...fields },
  });
}

/** The body the rule forwards, or a failed test when it refuses. */
function forwarded(fields: Record<string, unknown>): Record<string, unknown> {
  const prepared = prepare(fields);
  if ("refusal" in prepared) {
    throw new Error(`refused: ${prepared.refusal.message}`);
  }
  return prepared.body;
}

describe("LLAMA_SERVER_RULES", () => {
  it("drops the loop limits, which only mlx_lm reads", () => {
    expect(forwarded({ hedge_limit: 12, repeat_limit: 3, limit_answers: true })).toEqual({
      model: "m",
      messages: [{ role: "user", content: "hi" }],
    });
  });

  it("passes the sampling, the template switches and the effort through", () => {
    const fields = {
      temperature: 0.6,
      top_p: 0.95,
      top_k: 20,
      chat_template_kwargs: { enable_thinking: false },
      reasoning_effort: "low",
    };
    expect(forwarded(fields)).toMatchObject(fields);
  });

  it("answers the chat route only", () => {
    const prepared = prepare({}, "/v1/embeddings");
    expect("refusal" in prepared && prepared.refusal.status).toBe(404);
  });

  it("merges a late system message into the first", () => {
    const messages = [
      { role: "system", content: "Be brief." },
      { role: "user", content: "hi" },
      { role: "assistant", content: "Hello." },
      { role: "system", content: "Answer in French." },
      { role: "user", content: "how are you" },
    ];
    expect(forwarded({ messages }).messages).toEqual([
      { role: "system", content: "Be brief.\n\nAnswer in French." },
      { role: "user", content: "hi" },
      { role: "assistant", content: "Hello." },
      { role: "user", content: "how are you" },
    ]);
  });

  it("drops a schema sent with tools a model may call", () => {
    const body = forwarded({ tools: [{ type: "function" }], response_format: { type: "json" } });
    expect(body).not.toHaveProperty("response_format");
  });
});

describe("LLAMA_SERVER_RULES, the thinking budget", () => {
  it.each([
    [{ max_tokens: 3000 }, 1500],
    [{ max_tokens: 3000, reasoning_budget: 64 }, 64],
    [{ max_tokens: 3000, reasoning_budget: 5000 }, 2625],
    [{ max_tokens: 300 }, 44],
    [{ max_tokens: 3000, reasoning_budget: 0 }, 0],
    [{ max_completion_tokens: 3000 }, 1500],
    [{ max_tokens: 3000, thinking_budget_tokens: 64 }, 64],
  ])("%j is sent a budget of %i", (fields, budget) => {
    const body = forwarded(fields);
    expect(body.thinking_budget_tokens).toBe(budget);
    expect(body).not.toHaveProperty("reasoning_budget");
  });

  it("sends one length field, max_tokens", () => {
    const body = forwarded({ max_completion_tokens: 3000 });
    expect(body.max_tokens).toBe(3000);
    expect(body).not.toHaveProperty("max_completion_tokens");
  });

  it.each([{}, { max_tokens: null }, { max_tokens: -1 }, { max_tokens: 0 }])(
    "leaves the budget to llama-server's startup flag for %j",
    (fields) => {
      expect(forwarded(fields)).not.toHaveProperty("thinking_budget_tokens");
    },
  );

  // The front door always gives a request a length before the rules run
  // (mlxServer.test.ts checks a budget with no length is held under the
  // cap). Without one, the rule has nothing to size the budget by.
  it("keeps a requested budget when the request reaches the rule with no length", () => {
    expect(forwarded({ reasoning_budget: 64 }).thinking_budget_tokens).toBe(64);
  });

  it("reads a null budget as none, as the MLX chat server does", () => {
    expect(forwarded({ max_tokens: 3000, reasoning_budget: null }).thinking_budget_tokens).toBe(
      1500,
    );
  });

  it.each([-1, 1.5, "64"])("refuses a budget of %j", (budget) => {
    const prepared = prepare({ max_tokens: 3000, reasoning_budget: budget });
    expect("refusal" in prepared && prepared.refusal).toEqual({
      status: 400,
      message:
        "The thinking budget (reasoning_budget or thinking_budget_tokens) must be a whole number, 0 or more.",
    });
  });

  it("refuses two different lengths", () => {
    const prepared = prepare({ max_tokens: 3000, max_completion_tokens: 300 });
    expect("refusal" in prepared && prepared.refusal.status).toBe(400);
  });

  it("refuses two different budgets", () => {
    const prepared = prepare({ reasoning_budget: 64, thinking_budget_tokens: 32 });
    expect("refusal" in prepared && prepared.refusal.status).toBe(400);
  });
});

describe("thinkingBudgetWithin", () => {
  it("is half the reply by default", () => {
    expect(thinkingBudgetWithin(16384, null)).toBe(8192);
  });
  it("keeps a smaller requested budget", () => {
    expect(thinkingBudgetWithin(3000, 64)).toBe(64);
  });
  it("lowers a larger one to leave an eighth of the reply for the answer", () => {
    expect(thinkingBudgetWithin(3000, 5000)).toBe(2625);
  });
  it("leaves at least 256 tokens for the answer", () => {
    expect(thinkingBudgetWithin(300, null)).toBe(44);
    expect(thinkingBudgetWithin(200, null)).toBe(0);
  });
  it("keeps 0", () => {
    expect(thinkingBudgetWithin(3000, 0)).toBe(0);
  });
  it("is never negative, which llama-server would read as no limit", () => {
    expect(thinkingBudgetWithin(-1, null)).toBe(0);
  });
});

/** The messages `withOneSystemMessage` returns for `messages`. */
function merged(messages: unknown): unknown {
  const prepared = withOneSystemMessage({ messages });
  return "body" in prepared ? prepared.body.messages : prepared;
}

describe("withOneSystemMessage", () => {
  it("makes several system messages one at the front, reading parts for their text", () => {
    expect(
      merged([
        { role: "system", content: "You are helpful." },
        { role: "system", content: [{ type: "text", text: "Be brief." }] },
        { role: "user", content: "hi" },
        { role: "system", content: "Late rule." },
        { role: "assistant", content: "hello" },
      ]),
    ).toEqual([
      { role: "system", content: "You are helpful.\n\nBe brief.\n\nLate rule." },
      { role: "user", content: "hi" },
      { role: "assistant", content: "hello" },
    ]);
  });

  it("moves a lone system message that is not first to the front", () => {
    expect(
      merged([
        { role: "user", content: "hi" },
        { role: "system", content: "Answer in French." },
      ]),
    ).toEqual([
      { role: "system", content: "Answer in French." },
      { role: "user", content: "hi" },
    ]);
  });

  it("skips empty system messages", () => {
    expect(
      merged([
        { role: "system", content: "" },
        { role: "user", content: "hi" },
        { role: "system", content: "Rule." },
      ]),
    ).toEqual([
      { role: "system", content: "Rule." },
      { role: "user", content: "hi" },
    ]);
  });

  it("leaves a conversation that is already right alone", () => {
    const oneFirst = [
      { role: "system", content: "s" },
      { role: "user", content: "u" },
    ];
    expect(merged(oneFirst)).toBe(oneFirst);
    const noSystem = [{ role: "user", content: "u" }];
    expect(merged(noSystem)).toBe(noSystem);
    expect(merged(undefined)).toBeUndefined();
  });
});

describe("withoutSchemaWhenToolsAllowed", () => {
  const schema = { type: "json_schema", json_schema: { name: "p", schema: {} } };
  const tools = [{ type: "function", function: { name: "weather" } }];
  const keepsSchema = (fields: Record<string, unknown>): boolean => {
    const prepared = withoutSchemaWhenToolsAllowed({ response_format: schema, ...fields });
    return "body" in prepared && Object.hasOwn(prepared.body, "response_format");
  };

  it.each([{}, { tool_choice: "auto" }, { tool_choice: "required" }])(
    "drops the schema when a tool may be called, with %j",
    (choice) => {
      expect(keepsSchema({ tools, ...choice })).toBe(false);
    },
  );

  it("keeps the schema when tool_choice is none", () => {
    expect(keepsSchema({ tools, tool_choice: "none" })).toBe(true);
  });

  it("keeps the schema when there are no tools", () => {
    expect(keepsSchema({})).toBe(true);
    expect(keepsSchema({ tools: [] })).toBe(true);
  });
});
