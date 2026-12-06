// `setLlmOptions({ stream: true })`: which path a later call takes.
import { describe, it, expect } from "vitest";
import { z } from "zod";
import type { Result, PromptResult, StreamChunk } from "smoltalk";
import { runInTestContext, type Run } from "./asyncContext.js";
import type { EmbedConfig, EmbedResult, LLMClient, PromptConfig } from "./llmClient.js";
import { RuntimeContext } from "./state/context.js";
import { ThreadStore } from "./state/threadStore.js";
import { _setLlmOptions } from "../stdlib/llm.js";
import { runPrompt } from "./prompt.js";
import { asRootRun } from "./__tests__/testHelpers.js";

function makeCtx(): RuntimeContext<any> {
  return new RuntimeContext({
    statelogConfig: {
      host: "https://example.com",
      apiKey: "test-api-key",
      projectId: "test-project",
      debugMode: false,
    },
    smoltalkDefaults: { model: "default-model" },
    dirname: "/tmp",
  });
}

/** Answers every call with `output`, and records which method was called. */
class PathClient implements LLMClient {
  paths: Array<"text" | "textStream"> = [];

  constructor(private readonly output: string) {}

  private answer(config: PromptConfig): PromptResult {
    return {
      output: this.output,
      toolCalls: [],
      model: (config as any).model ?? "unknown",
      usage: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0, totalTokens: 2 },
      cost: { inputCost: 0, outputCost: 0, totalCost: 0, currency: "USD" },
    } as PromptResult;
  }

  async text(config: PromptConfig): Promise<Result<PromptResult>> {
    this.paths.push("text");
    return { success: true, value: this.answer(config) };
  }

  async *textStream(config: PromptConfig): AsyncGenerator<StreamChunk> {
    this.paths.push("textStream");
    yield { type: "text", text: this.output };
    yield { type: "done", result: this.answer(config) };
  }

  async embed(
    _input: string | string[],
    _config?: Partial<EmbedConfig>,
  ): Promise<Result<EmbedResult>> {
    return { success: false, error: "not implemented" };
  }
}

/** Runs `body` in a fresh frame with `client`, and returns its value. */
async function inFrame<T>(client: LLMClient, body: (run: Run) => Promise<T>): Promise<T> {
  const ctx = makeCtx();
  ctx.setLLMClient(client);
  const threads = ThreadStore.withDefaultActive(ctx.statelogClient);
  return runInTestContext(ctx, ctx.stateStack, threads, asRootRun(body));
}

function ask(run: Run, args: { stream?: boolean; responseFormat?: z.ZodSchema } = {}) {
  return runPrompt(run, {
    prompt: "hi",
    messages: run.threads.getOrCreateActive(),
    responseFormat: args.responseFormat,
    clientConfig: args.stream === undefined ? {} : ({ stream: args.stream } as any),
    retryConfig: {},
  });
}

describe("setLlmOptions({ stream })", () => {
  it("a stream default streams a text call", async () => {
    const client = new PathClient("hello");
    const reply = await inFrame(client, (run) => {
      _setLlmOptions({ stream: true });
      return ask(run);
    });
    expect(client.paths).toEqual(["textStream"]);
    expect(reply).toBe("hello");
  });

  it("a stream default streams a typed call", async () => {
    const client = new PathClient(JSON.stringify({ answer: true }));
    const schema = z.object({ answer: z.boolean() });
    const reply = await inFrame(client, (run) => {
      _setLlmOptions({ stream: true });
      return ask(run, { responseFormat: schema });
    });
    expect(client.paths).toEqual(["textStream"]);
    expect(reply).toEqual({ answer: true });
  });

  it("a per-call stream option wins", async () => {
    const client = new PathClient("hello");
    await inFrame(client, (run) => {
      _setLlmOptions({ stream: true });
      return ask(run, { stream: false });
    });
    expect(client.paths).toEqual(["text"]);
  });

  it("a null stream removes the default", async () => {
    const client = new PathClient("hello");
    await inFrame(client, (run) => {
      _setLlmOptions({ stream: true });
      _setLlmOptions({ stream: null as unknown as boolean });
      return ask(run);
    });
    expect(client.paths).toEqual(["text"]);
  });
});
