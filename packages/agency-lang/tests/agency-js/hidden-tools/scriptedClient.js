import { ToolCall } from "smoltalk";

const usage = { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0, totalTokens: 2 };
const cost = { inputCost: 0, outputCost: 0, totalCost: 0, currency: "USD" };

/** A model client that answers each request with the next step of
 *  `script` (a tool call, or the text of a reply), and records what each
 *  request offered and declared hidden. */
export function scriptedClient(script) {
  const requests = [];
  const client = {
    async text(config) {
      requests.push({
        tools: (config.tools ?? []).map((tool) => tool.name),
        hidden: (config.hiddenTools ?? []).map((tool) => tool.name),
        messages: JSON.stringify(config.messages.map((message) => message.toJSON())),
      });
      const step = script[requests.length - 1];
      if (step === undefined) {
        throw new Error("An unexpected model request.");
      }
      return {
        success: true,
        value: {
          output: typeof step === "string" ? step : null,
          toolCalls:
            typeof step === "string"
              ? []
              : [new ToolCall(`call-${requests.length}`, step.name, step.args)],
          model: "test",
          usage,
          cost,
        },
      };
    },
    async *textStream(config) {
      const result = await this.text(config);
      yield { type: "done", result: result.value };
    },
    async embed() {
      return { success: false, error: "not implemented" };
    },
  };
  return { client, requests };
}
