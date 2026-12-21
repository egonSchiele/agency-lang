import { describe, it, expect } from "vitest";
import { applyRequestRules } from "./requestRules.js";
import {
  LLAMA_SERVER_RULES,
  MISSING_TOOL_DESCRIPTION,
  thinkingBudgetWithin,
  withClosedArgumentLists,
  withNamesOfMissingTools,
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

/** A tool as smoltalk sends it: named arguments, and any other allowed. */
function tool(name: string, argumentNames: string[] = ["path"]) {
  const properties = Object.fromEntries(argumentNames.map((arg) => [arg, { type: "string" }]));
  return {
    type: "function",
    function: {
      name,
      description: `Runs ${name}.`,
      parameters: { type: "object", properties, additionalProperties: true },
    },
  };
}

/** An assistant message that calls each of `names`. */
function calling(...names: string[]) {
  return {
    role: "assistant",
    content: null,
    tool_calls: names.map((name, index) => ({
      id: `call-${name}-${index}`,
      type: "function",
      function: { name, arguments: "{}" },
    })),
  };
}

/** The tools of the body a reshape step returns. */
function toolsAfter(prepared: ReturnType<typeof withNamesOfMissingTools>): unknown[] {
  if ("refusal" in prepared) {
    throw new Error(`refused: ${prepared.refusal.message}`);
  }
  return prepared.body.tools as unknown[];
}

describe("withNamesOfMissingTools", () => {
  const unavailable = (name: string) => ({
    type: "function",
    function: {
      name,
      description: MISSING_TOOL_DESCRIPTION,
      parameters: { type: "object", properties: {}, additionalProperties: false },
    },
  });

  it("adds a tool the conversation called that the request no longer offers", () => {
    const tools = [tool("codeAgent"), tool("grep")];
    const messages = [
      { role: "user", content: "run the tests" },
      calling("codeAgent"),
      calling("bash"),
      { role: "tool", tool_call_id: "call-bash-0", content: "ok" },
    ];
    expect(toolsAfter(withNamesOfMissingTools({ messages, tools }))).toEqual([
      ...tools,
      unavailable("bash"),
    ]);
  });

  it("adds each missing name once, in the order first called", () => {
    const messages = [calling("bash", "write"), calling("bash"), calling("read", "write")];
    const names = toolsAfter(withNamesOfMissingTools({ messages, tools: [tool("grep")] })).map(
      (entry) => (entry as ReturnType<typeof tool>).function.name,
    );
    expect(names).toEqual(["grep", "bash", "write", "read"]);
  });

  it("leaves a request alone when every called tool is still offered", () => {
    const body = { messages: [calling("grep")], tools: [tool("grep")] };
    expect(withNamesOfMissingTools(body)).toEqual({ body });
  });

  it("adds nothing to a request that offers no tools", () => {
    const messages = [calling("bash")];
    expect(withNamesOfMissingTools({ messages })).toEqual({ body: { messages } });
    expect(withNamesOfMissingTools({ messages, tools: [] })).toEqual({
      body: { messages, tools: [] },
    });
  });

  it("skips a call with no readable name", () => {
    const messages = [
      { role: "assistant", tool_calls: [{ id: "x" }, { function: { name: 7 } }, "junk"] },
      { role: "assistant", tool_calls: "junk" },
      "junk",
    ];
    const body = { messages, tools: [tool("grep")] };
    expect(withNamesOfMissingTools(body)).toEqual({ body });
  });

  it("does not change the request it was given", () => {
    const tools = [tool("grep")];
    withNamesOfMissingTools({ messages: [calling("bash")], tools });
    expect(tools).toHaveLength(1);
  });
});

describe("withClosedArgumentLists", () => {
  const parametersAfter = (entry: unknown): Record<string, unknown> => {
    const [closed] = toolsAfter(withClosedArgumentLists({ tools: [entry] }));
    return (closed as ReturnType<typeof tool>).function.parameters;
  };

  it("closes the list of a tool that names arguments and allows others", () => {
    const grep = tool("grep", ["pattern", "maxResults", "filesOnly"]);
    expect(parametersAfter(grep)).toEqual({
      ...grep.function.parameters,
      additionalProperties: false,
    });
    // The caller's tool is not changed.
    expect(grep.function.parameters.additionalProperties).toBe(true);
  });

  it("leaves a tool with no named arguments open, since it may take any object", () => {
    expect(parametersAfter(tool("anything", [])).additionalProperties).toBe(true);
    const bare = {
      type: "function",
      function: { name: "bare", parameters: { type: "object", additionalProperties: true } },
    };
    expect(parametersAfter(bare).additionalProperties).toBe(true);
  });

  it("leaves a list that is already closed, typed, or unset as it is", () => {
    const withExtra = (additionalProperties: unknown) => {
      const entry = tool("grep");
      return {
        ...entry,
        function: {
          ...entry.function,
          parameters: { ...entry.function.parameters, additionalProperties },
        },
      };
    };
    expect(parametersAfter(withExtra(false)).additionalProperties).toBe(false);
    expect(parametersAfter(withExtra({ type: "number" })).additionalProperties).toEqual({
      type: "number",
    });
    const unset = {
      type: "function",
      function: { name: "u", parameters: { type: "object", properties: { a: {} } } },
    };
    expect(Object.hasOwn(parametersAfter(unset), "additionalProperties")).toBe(false);
  });

  it("passes through a tool it cannot read and a request with no tools", () => {
    expect(toolsAfter(withClosedArgumentLists({ tools: ["junk", { type: "function" }] }))).toEqual([
      "junk",
      { type: "function" },
    ]);
    expect(withClosedArgumentLists({ model: "m" })).toEqual({ body: { model: "m" } });
  });
});

describe("LLAMA_SERVER_RULES, tool calls", () => {
  it("adds the missing names and closes the argument lists of the offered tools", () => {
    const body = forwarded({
      messages: [{ role: "user", content: "hi" }, calling("bash")],
      tools: [tool("grep", ["pattern", "maxResults"])],
    });
    const tools = body.tools as ReturnType<typeof tool>[];
    expect(tools.map((entry) => entry.function.name)).toEqual(["grep", "bash"]);
    expect(tools.map((entry) => entry.function.parameters.additionalProperties)).toEqual([
      false,
      false,
    ]);
  });
});
