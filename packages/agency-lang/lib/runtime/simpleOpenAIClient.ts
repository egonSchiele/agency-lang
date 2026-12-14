import { ToolCall, promptResult } from "smoltalk";
import type { PromptResult, StreamChunk, TokenUsage, CostEstimate } from "smoltalk";
import type { Result } from "smoltalk";
import { DEFAULT_EMBEDDING_MODEL } from "../constants.js";
import { DEFAULT_MODEL } from "@/config/config.js";
import type { HostNetwork } from "../host/host.js";
import { currentHost } from "./currentHost.js";

import type { EmbedConfig, EmbedResult, LLMClient, PromptConfig } from "./llmClient.js";

/** An `LLMClient` that calls OpenAI's Responses API with `fetch`, without
 *  smoltalk's provider clients. smoltalk's messages still do the conversion:
 *  each one turns itself into Responses API input items, so a tool call and
 *  its result keep their shared `call_id`. */
export class SimpleOpenAIClient implements LLMClient {
  private apiKey: string;
  private defaultModel: string;
  /** The network of the host this client was built under. */
  private network: HostNetwork;

  constructor(opts?: { apiKey?: string; model?: string }) {
    const host = currentHost();
    this.network = host.network;
    const apiKey = opts?.apiKey ?? host.settings.read("OPENAI_API_KEY");
    if (!apiKey) {
      throw new Error(
        "OPENAI_API_KEY not found. Pass apiKey option or set OPENAI_API_KEY environment variable.",
      );
    }
    this.apiKey = apiKey;
    this.defaultModel = opts?.model ?? DEFAULT_MODEL;
  }

  async text(config: PromptConfig): Promise<Result<PromptResult>> {
    const model = config.model || this.defaultModel;
    const body = this.buildRequestBody(config, model);

    try {
      const response = await this.network.fetch("https://api.openai.com/v1/responses", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify(body),
        signal: config.abortSignal,
      });

      if (!response.ok) {
        const errorText = await response.text();
        return { success: false, error: `OpenAI API error (${response.status}): ${errorText}` };
      }

      const data = await response.json();
      const items: any[] = data.output || [];

      return {
        success: true,
        value: promptResult({
          output: this.extractText(items),
          toolCalls: this.extractToolCalls(items),
          usage: this.extractUsage(data),
          cost: { inputCost: 0, outputCost: 0, totalCost: 0, currency: "USD" } as CostEstimate,
          model,
        }),
      };
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      return { success: false, error: message };
    }
  }

  async *textStream(config: PromptConfig): AsyncGenerator<StreamChunk> {
    const result = await this.text(config);
    if (result.success) {
      yield { type: "done", result: result.value } as StreamChunk;
    } else {
      yield { type: "error", error: result.error } as StreamChunk;
    }
  }

  async embed(
    input: string | string[],
    config?: Partial<EmbedConfig>,
  ): Promise<Result<EmbedResult>> {
    const apiKey = config?.apiKey?.openAi ?? this.apiKey;
    const model = config?.model ?? DEFAULT_EMBEDDING_MODEL;
    const body: Record<string, unknown> = { model, input };
    if (config?.dimensions) body.dimensions = config.dimensions;
    try {
      const response = await this.network.fetch("https://api.openai.com/v1/embeddings", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify(body),
      });
      if (!response.ok) {
        const errorText = await response.text();
        return {
          success: false,
          error: `OpenAI embeddings error (${response.status}): ${errorText}`,
        };
      }
      const data = await response.json();
      const embeddings = (data.data || []).map((d: any) => d.embedding);
      return { success: true, value: { embeddings, model } };
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      return { success: false, error: message };
    }
  }

  private buildRequestBody(config: PromptConfig, model: string): any {
    const input = (config.messages || []).flatMap((m) => m.toOpenAIResponseInputItem());
    const body: any = { model, input };

    if (config.maxTokens) body.max_output_tokens = config.maxTokens;
    if (config.temperature !== undefined) body.temperature = config.temperature;

    if (config.tools && config.tools.length > 0) {
      body.tools = config.tools.map((t) => ({
        type: "function",
        name: t.name,
        description: t.description || "",
        parameters: t.schema.toJSONSchema(),
      }));
    }

    if (config.responseFormat) {
      body.text = {
        format: {
          type: "json_schema",
          name: "response",
          schema: config.responseFormat.toJSONSchema(),
          strict: true,
        },
      };
    }

    return body;
  }

  /** The reply's text: every `output_text` part of its `message` items. */
  private extractText(items: any[]): string {
    return items
      .filter((item) => item.type === "message")
      .flatMap((item) => item.content || [])
      .filter((part: any) => part.type === "output_text")
      .map((part: any) => part.text)
      .join("");
  }

  /** smoltalk `ToolCall` objects, not plain ones: the runtime keeps them on
   *  the assistant message and serializes them with their own methods. The
   *  constructor parses the JSON `arguments` string. */
  private extractToolCalls(items: any[]): ToolCall[] {
    return items
      .filter((item) => item.type === "function_call")
      .map((item) => new ToolCall(item.call_id, item.name, item.arguments));
  }

  private extractUsage(data: any): TokenUsage {
    if (data.usage) {
      return {
        inputTokens: data.usage.input_tokens || 0,
        outputTokens: data.usage.output_tokens || 0,
        cachedInputTokens: data.usage.input_tokens_details?.cached_tokens || 0,
        totalTokens: data.usage.total_tokens || 0,
      };
    }
    return { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, totalTokens: 0 };
  }
}
