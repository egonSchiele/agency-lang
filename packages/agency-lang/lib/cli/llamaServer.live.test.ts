import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { serve, type LocalServer } from "../local/serve.js";

// Runs a real llama-server on a real GGUF model, behind the real front
// door. It needs llama.cpp installed (`brew install llama.cpp`) and the
// model downloaded (`agency local download smollm2-135m`), so it runs only
// when this variable is set:
//
//   AGENCY_LLAMA_SERVER_LIVE  1 to run
//   AGENCY_LLAMA_SERVER_MODEL the GGUF chat model to serve (default smollm2-135m)
//
// It checks what the spec lists as not checked yet: a request with tools,
// a JSON schema after tools with tool_choice "none" (smoltalk's two-request
// shape), and whether an abandoned request that is not streamed frees the
// model for the next one.
const live = process.env.AGENCY_LLAMA_SERVER_LIVE === "1";
const model = process.env.AGENCY_LLAMA_SERVER_MODEL ?? "smollm2-135m";

type Chat = { choices: { message: { content: string | null; tool_calls?: unknown[] } }[] };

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

describe.skipIf(!live)("llama-server, live", () => {
  let server: LocalServer;
  let served: string;

  beforeAll(async () => {
    server = await serve({ models: [model] });
    served = server.models[0];
  }, 120_000);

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
});
