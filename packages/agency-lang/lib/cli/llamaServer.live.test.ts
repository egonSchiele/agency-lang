import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { serve, type LocalServer } from "../local/serve.js";

// Runs a real llama-server on a real GGUF model, behind the real front
// door. It needs llama.cpp installed (`brew install llama.cpp`) and the
// model downloaded (`agency local download smollm2-135m`), so it runs only
// when this variable is set:
//
//   AGENCY_LLAMA_SERVER_LIVE     1 to run
//   AGENCY_LLAMA_SERVER_MODEL    the GGUF chat model to serve (default smollm2-135m)
//   AGENCY_LLAMA_SERVER_LOAD_MS  how long loading may take (default 120000);
//                                a 100 GB model needs several minutes
//
// It checks the context --fit gives the model and that a ceiling holds,
// a request with tools, a JSON schema after tools with
// tool_choice "none" (smoltalk's two-request shape), and whether an
// abandoned request that is not streamed frees the model for the next one.
//
// Three more cases check what the front door does to a request
// (LLAMA_SERVER_RULES): a late system message is merged into the first, a
// schema sent with tools does not stop the tool call, and a request's own
// thinking budget wins over the startup --reasoning-budget. They need a
// model that thinks, calls tools, and whose template refuses a late system
// message, such as Qwen 3.8 Flash Next or Ternary Bonsai 2.5, so they are
// skipped on the default smollm2-135m, where passing would prove nothing.
//
// Two more check the tool-call rules, and are skipped on the default model
// for the same reason: a call to a tool the request no longer offers keeps
// its name, and a call with its arguments out of order is still one
// readable call. Both depend on the model doing as the prompt asks. They
// were written against Mistral 5 Nano.
const live = process.env.AGENCY_LLAMA_SERVER_LIVE === "1";
const model = process.env.AGENCY_LLAMA_SERVER_MODEL ?? "smollm2-135m";
const loadMs = Number(process.env.AGENCY_LLAMA_SERVER_LOAD_MS ?? 120_000);
const smallDefault = model === "smollm2-135m";

/** How long one request to a thinking model may take. */
const THINKING_REQUEST_MS = 300_000;

/** The most reasoning a 32-token budget should leave, in characters. With
 *  no budget the door would send 1000 tokens (half of 2000). */
const SHORT_REASONING_CHARS = 400;

type ChatMessage = {
  content: string | null;
  reasoning_content?: string;
  tool_calls?: unknown[];
};
type Chat = { choices: { message: ChatMessage }[] };

const WEATHER_TOOL = {
  type: "function",
  function: {
    name: "weather",
    description: "The weather in a city.",
    parameters: {
      type: "object",
      properties: { city: { type: "string" } },
      required: ["city"],
    },
  },
};

type CalledTool = { function: { name: string; arguments: string } };

/** A tool as smoltalk sends it, with `additionalProperties: true`. */
function openTool(name: string, properties: Record<string, unknown>) {
  return {
    type: "function",
    function: {
      name,
      description: `The ${name} tool.`,
      parameters: { type: "object", properties, additionalProperties: true },
    },
  };
}

describe.skipIf(!live)("llama-server, live", () => {
  let server: LocalServer;
  let served: string;

  beforeAll(async () => {
    server = await serve({ models: [model] });
    served = server.models[0];
  }, loadMs);

  afterAll(async () => {
    await server?.close();
  });

  function chat(body: Record<string, unknown>, signal?: AbortSignal): Promise<Response> {
    return fetch(`${server.url}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: served, ...body }),
      signal,
    });
  }

  it("answers a plain chat request", async () => {
    const res = await chat({ messages: [{ role: "user", content: "Say hi." }], max_tokens: 16 });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Chat;
    expect(body.choices[0].message).toBeDefined();
  }, 60_000);

  it("reports the context --fit gave the model at GET /v1/models/{model}", async () => {
    const res = await fetch(`${server.url}/models/${encodeURIComponent(served)}`);
    const body = (await res.json()) as { contextWindow: number | null };
    // The whole of smollm2-135m's 8,192 fits on any machine; a big model
    // may get less, but always some.
    expect(body.contextWindow).toBeGreaterThan(0);
    if (smallDefault) {
      expect(body.contextWindow).toBe(8192);
    }
  });

  it(
    "gives a model with a ceiling that much context",
    async () => {
      const capped = await serve({ models: [{ model, maxContext: 4096 }] });
      try {
        const res = await fetch(`${capped.url}/models/${encodeURIComponent(capped.models[0])}`);
        expect(((await res.json()) as { contextWindow: number }).contextWindow).toBe(4096);
      } finally {
        await capped.close();
      }
    },
    loadMs,
  );

  it("answers a request with tools", async () => {
    const res = await chat({
      messages: [{ role: "user", content: "What is the weather in Paris?" }],
      tools: [WEATHER_TOOL],
      max_tokens: 64,
    });
    expect(res.status).toBe(200);
  }, 60_000);

  it("holds a reply to a schema with tool_choice none, after tools", async () => {
    const res = await chat({
      messages: [{ role: "user", content: "Name a colour." }],
      tools: [WEATHER_TOOL],
      tool_choice: "none",
      response_format: {
        type: "json_schema",
        json_schema: {
          name: "colour",
          schema: {
            type: "object",
            properties: { colour: { type: "string" } },
            required: ["colour"],
          },
        },
      },
      max_tokens: 64,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Chat;
    const parsed = JSON.parse(body.choices[0].message.content ?? "") as { colour: unknown };
    expect(typeof parsed.colour).toBe("string");
  }, 60_000);

  it("frees the model soon after a request that is not streamed is abandoned", async () => {
    const caller = new AbortController();
    const long = chat(
      { messages: [{ role: "user", content: "Count to a thousand." }], max_tokens: 4000 },
      caller.signal,
    ).catch(() => null);
    await new Promise((resolve) => setTimeout(resolve, 500));
    caller.abort();
    await long;
    const started = Date.now();
    const res = await chat({ messages: [{ role: "user", content: "Hi." }], max_tokens: 4 });
    expect(res.status).toBe(200);
    // Record the time in the dev doc; a long wait means the abandoned
    // request kept running, and stopsOnClose must say so.
    console.log(`next request after an abandoned one took ${Date.now() - started} ms`);
  }, 120_000);

  it.skipIf(smallDefault)(
    "answers a request with a system message after the first turn",
    async () => {
      const res = await chat({
        messages: [
          { role: "system", content: "Be brief." },
          { role: "user", content: "hi" },
          { role: "assistant", content: "Hello." },
          { role: "system", content: "Answer in French." },
          { role: "user", content: "How are you?" },
        ],
        max_tokens: 2000,
      });
      expect(res.status).toBe(200);
    },
    THINKING_REQUEST_MS,
  );

  it.skipIf(smallDefault)(
    "calls a tool when a schema is sent with the tools",
    async () => {
      const res = await chat({
        messages: [{ role: "user", content: "What is the weather in Paris? Use the tool." }],
        tools: [WEATHER_TOOL],
        response_format: {
          type: "json_schema",
          json_schema: {
            name: "done",
            schema: { type: "object", properties: { done: { type: "boolean" } } },
          },
        },
        max_tokens: 2000,
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as Chat;
      expect(body.choices[0].message.tool_calls?.length ?? 0).toBeGreaterThan(0);
    },
    THINKING_REQUEST_MS,
  );

  it.skipIf(smallDefault)(
    "holds thinking to the request's own budget",
    async () => {
      const res = await chat({
        messages: [
          {
            role: "user",
            content:
              "Find all integer solutions to x^3 + y^3 = z^3 + 1 with |x|, |y|, |z| <= 12. Reason it out step by step.",
          },
        ],
        // The field Agency sends, so the rename to thinking_budget_tokens
        // is checked too.
        reasoning_budget: 32,
        max_tokens: 2000,
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as Chat;
      const reasoning = body.choices[0].message.reasoning_content ?? "";
      expect(reasoning.length).toBeLessThan(SHORT_REASONING_CHARS);
    },
    THINKING_REQUEST_MS,
  );

  it.skipIf(smallDefault)(
    "keeps the name of a call to a tool the request no longer offers",
    async () => {
      const res = await chat({
        messages: [
          { role: "user", content: "Run make build." },
          {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: "call00001",
                type: "function",
                function: { name: "bash", arguments: '{"command":"make build"}' },
              },
            ],
          },
          { role: "tool", tool_call_id: "call00001", content: "build ok" },
          { role: "user", content: "Now call bash again, this time with the command make test." },
        ],
        // Without the rule, llama-server makes the model write this name.
        tools: [openTool("agencyAgent", { filename: { type: "string" } })],
        max_tokens: 2000,
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as Chat;
      const calls = (body.choices[0].message.tool_calls ?? []) as CalledTool[];
      expect(calls.map((call) => call.function.name)).toEqual(["bash"]);
    },
    THINKING_REQUEST_MS,
  );

  it.skipIf(smallDefault)(
    "reads a call whose arguments are out of order as one call",
    async () => {
      const grep = openTool("grep", {
        pattern: { type: "string" },
        maxResults: { type: "number" },
        filesOnly: { type: "boolean" },
      });
      const res = await chat({
        messages: [
          {
            role: "user",
            content:
              "Call grep once. Write its arguments in exactly this order: pattern " +
              '"x", then filesOnly true, then maxResults 20.',
          },
        ],
        tools: [grep, openTool("bash", { command: { type: "string" } })],
        max_tokens: 2000,
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as Chat;
      const calls = (body.choices[0].message.tool_calls ?? []) as CalledTool[];
      expect(calls.map((call) => call.function.name)).toEqual(["grep"]);
      // The late argument is lost. Every name left is one grep lists.
      const names = Object.keys(JSON.parse(calls[0].function.arguments) as object);
      expect(
        names.filter((name) => !["pattern", "maxResults", "filesOnly"].includes(name)),
      ).toEqual([]);
    },
    THINKING_REQUEST_MS,
  );
});
