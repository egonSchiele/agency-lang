import { describe, it, expect, vi, afterEach } from "vitest";
import { z } from "zod";
import { userMessage, assistantMessage, toolMessage, ToolCall } from "smoltalk";
import { SimpleOpenAIClient } from "./simpleOpenAIClient.js";

/** Replaces the global fetch with one that records each request and answers
 *  with `reply`. Returns the list of recorded requests. */
function fakeOpenAI(reply: unknown): { url: string; body: any }[] {
  const requests: { url: string; body: any }[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    requests.push({ url, body: JSON.parse(init.body as string) });
    return new Response(JSON.stringify(reply), { status: 200 });
  });
  return requests;
}

const textReply = {
  output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "hi" }] }],
  usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
};

describe("SimpleOpenAIClient", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("should throw if no API key is available", () => {
    const origKey = process.env.OPENAI_API_KEY;
    delete process.env.OPENAI_API_KEY;
    try {
      expect(() => new SimpleOpenAIClient()).toThrow("OPENAI_API_KEY not found");
    } finally {
      if (origKey) process.env.OPENAI_API_KEY = origKey;
    }
  });

  it("posts to the Responses API", async () => {
    const requests = fakeOpenAI(textReply);
    const client = new SimpleOpenAIClient({ apiKey: "test-key", model: "gpt-test" });
    await client.text({ messages: [userMessage("hello")] });
    expect(requests[0].url).toBe("https://api.openai.com/v1/responses");
    expect(requests[0].body.model).toBe("gpt-test");
  });

  it("sends a tool call and its result as items that share a call_id", async () => {
    const requests = fakeOpenAI(textReply);
    const client = new SimpleOpenAIClient({ apiKey: "test-key" });
    await client.text({
      messages: [
        userMessage("add 2 and 3"),
        assistantMessage(null, { toolCalls: [new ToolCall("call_1", "add", { a: 2, b: 3 })] }),
        toolMessage("5", { tool_call_id: "call_1", name: "add" }),
      ],
    });
    expect(requests[0].body.input).toEqual([
      { type: "message", role: "user", content: "add 2 and 3" },
      { type: "function_call", call_id: "call_1", name: "add", arguments: '{"a":2,"b":3}' },
      { type: "function_call_output", call_id: "call_1", output: "5" },
    ]);
  });

  it("sends tools in the flat Responses API shape", async () => {
    const requests = fakeOpenAI(textReply);
    const client = new SimpleOpenAIClient({ apiKey: "test-key" });
    const schema = z.object({ a: z.number() });
    await client.text({
      messages: [userMessage("hi")],
      tools: [{ name: "add", description: "Add numbers.", schema }],
    });
    expect(requests[0].body.tools).toEqual([
      {
        type: "function",
        name: "add",
        description: "Add numbers.",
        parameters: schema.toJSONSchema(),
      },
    ]);
  });

  it("sends a response format as text.format", async () => {
    const requests = fakeOpenAI(textReply);
    const client = new SimpleOpenAIClient({ apiKey: "test-key" });
    const schema = z.object({ mood: z.string() });
    await client.text({ messages: [userMessage("hi")], responseFormat: schema, maxTokens: 50 });
    expect(requests[0].body.text).toEqual({
      format: {
        type: "json_schema",
        name: "response",
        schema: schema.toJSONSchema(),
        strict: true,
      },
    });
    expect(requests[0].body.max_output_tokens).toBe(50);
  });

  it("reads the reply's text, tool calls, and usage", async () => {
    fakeOpenAI({
      output: [
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "adding" }] },
        { type: "function_call", call_id: "call_9", name: "add", arguments: '{"a":2,"b":3}' },
      ],
      usage: {
        input_tokens: 20,
        output_tokens: 5,
        total_tokens: 25,
        input_tokens_details: { cached_tokens: 8 },
      },
    });
    const client = new SimpleOpenAIClient({ apiKey: "test-key" });
    const result = await client.text({ messages: [userMessage("add 2 and 3")] });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.value.output).toBe("adding");
    const calls = result.value.toolCalls.map((tc) => tc.toJSON());
    expect(calls).toEqual([{ id: "call_9", name: "add", arguments: { a: 2, b: 3 } }]);
    expect(result.value.usage).toEqual({
      inputTokens: 20,
      outputTokens: 5,
      cachedInputTokens: 8,
      totalTokens: 25,
    });
  });
});
