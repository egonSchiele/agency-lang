import { z } from "zod";
import type { Result, PromptResult, StreamChunk } from "smoltalk";
import type * as smoltalk from "smoltalk";
import { AgencyFunction } from "./agencyFunction.js";
import { DeterministicClient, type LLMMock } from "./deterministicClient.js";
import type { EmbedConfig, EmbedResult, LLMClient, PromptConfig } from "./llmClient.js";
import { RuntimeContext } from "./state/context.js";

/** Shared setup for the unit tests that drive `runPrompt` directly. */

export function makeCtx(): RuntimeContext<any> {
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

/** A deterministic client that also records which tools, and which
 *  hosted tools, each request offered, so a test can see the request
 *  after the cap carry none of either. */
export class RecordingClient implements LLMClient {
  readonly offered: string[][] = [];
  readonly hosted: string[][] = [];
  /** The hidden tools each request declared. */
  readonly hidden: string[][] = [];
  /** The messages each request carried, copied when it was sent. */
  readonly requests: smoltalk.Message[][] = [];
  private readonly inner: DeterministicClient;

  constructor(mocks: LLMMock[]) {
    this.inner = new DeterministicClient(mocks);
  }

  private record(config: PromptConfig): void {
    this.offered.push((config.tools ?? []).map((tool) => tool.name));
    this.hosted.push(config.hostedTools ?? []);
    this.hidden.push((config.hiddenTools ?? []).map((tool) => tool.name));
    this.requests.push([...config.messages]);
  }

  async text(config: PromptConfig): Promise<Result<PromptResult>> {
    this.record(config);
    return this.inner.text(config);
  }

  textStream(config: PromptConfig): AsyncGenerator<StreamChunk> {
    this.record(config);
    return this.inner.textStream(config);
  }

  async embed(
    _input: string | string[],
    _config?: Partial<EmbedConfig>,
  ): Promise<Result<EmbedResult>> {
    return { success: false, error: "not used" };
  }
}

/** A tool shaped like the stdlib `saveDraft`: the same registered name and
 *  module, so the tool loop treats it as the intrinsic. */
export function stdlibShapedSaveDraft(): AgencyFunction {
  return new AgencyFunction({
    name: "saveDraft",
    module: "stdlib/index.agency",
    fn: () => null,
    params: [
      {
        name: "value",
        hasDefault: false,
        defaultValue: undefined,
        variadic: false,
      } as any,
    ],
    toolDefinition: {
      name: "saveDraft",
      description: "the def's own description",
      schema: z.object({ value: z.any() }),
    },
  });
}

/** A tool that counts how many times it ran. */
export function pingTool(): { ping: AgencyFunction; runs: () => number } {
  let count = 0;
  const ping = new AgencyFunction({
    name: "ping",
    module: "test.agency",
    fn: () => {
      count += 1;
      return "pong";
    },
    params: [],
    toolDefinition: { name: "ping", description: "Returns pong.", schema: z.object({}) },
  });
  return { ping, runs: () => count };
}

/** A tool shaped like the ones packages/mcp/src/toolAdapter.ts makes: its
 *  schema is plain JSON Schema, and none of its parameters has a default. */
export function mcpShapedTool(write: (args: unknown[]) => string): AgencyFunction {
  const inputSchema = {
    type: "object",
    properties: { path: { type: "string" }, content: { type: "string" } },
    required: ["path"],
  };
  return new AgencyFunction({
    name: "files__write",
    module: "mcp:files",
    fn: (_run: unknown, ...args: unknown[]) => write(args),
    params: Object.keys(inputSchema.properties).map((name) => ({
      name,
      hasDefault: false,
      defaultValue: undefined,
      variadic: false,
    })),
    toolDefinition: {
      name: "files__write",
      description: "Write a file.",
      schema: { ...inputSchema, toJSONSchema: () => inputSchema } as any,
    },
  });
}

/** A tool whose one parameter is optional, so it runs with no arguments.
 *  It records the arguments of each run. */
export function noteTool(): { note: AgencyFunction; notes: unknown[] } {
  const notes: unknown[] = [];
  const note = new AgencyFunction({
    name: "note",
    module: "test.agency",
    fn: (_run: unknown, text: unknown) => {
      notes.push(text);
      return "noted";
    },
    params: [{ name: "text", hasDefault: true, defaultValue: undefined, variadic: false }],
    toolDefinition: {
      name: "note",
      description: "Save a note.",
      schema: z.object({ text: z.string().nullable() }),
    },
  });
  return { note, notes };
}
