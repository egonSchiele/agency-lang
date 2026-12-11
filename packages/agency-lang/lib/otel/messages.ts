// Message lists in the shape of the GenAI conventions' `gen_ai.*.messages`:
// `[{ role, parts: [...] }]`, sent as a JSON string.
import {
  completionMessageOf,
  contentText,
  messagesOf,
  normalizeMessage,
  type WireMessage,
} from "@/statelog/wireAccessors.js";
import type { EventEnvelope } from "@/logsViewer/types.js";

export type GenAiPart =
  | { type: "text"; content: string }
  | { type: "tool_call"; id?: string; name?: string; arguments?: unknown }
  | { type: "tool_call_response"; id?: string; response: string };

export type GenAiMessage = { role: string; parts: GenAiPart[]; finish_reason?: string };

function textParts(content: unknown): GenAiPart[] {
  if (Array.isArray(content)) {
    return content.flatMap((part) => textParts(part));
  }
  const text = contentText(content);
  return text === "" ? [] : [{ type: "text", content: text }];
}

function partsOf(message: WireMessage): GenAiPart[] {
  if (message.role === "tool") {
    return [
      {
        type: "tool_call_response",
        id: message.toolCallId,
        response: contentText(message.content),
      },
    ];
  }
  const calls: GenAiPart[] = (message.toolCalls ?? []).map((call) => ({
    type: "tool_call",
    id: call.id,
    name: call.name,
    arguments: call.arguments,
  }));
  return [...textParts(message.content), ...calls];
}

/** A `promptCompletion`'s input: its system messages as the system
 *  instructions, and the rest as the input messages. */
export function inputOf(completion: EventEnvelope): {
  system: GenAiPart[];
  messages: GenAiMessage[];
} {
  const system: GenAiPart[] = [];
  const messages: GenAiMessage[] = [];
  for (const raw of messagesOf(completion)) {
    const message = normalizeMessage(raw);
    if (message.role === "system") {
      system.push(...textParts(message.content));
    } else {
      messages.push({ role: message.role, parts: partsOf(message) });
    }
  }
  return { system, messages };
}

/** A `promptCompletion`'s reply, with its finish reason when it has one. */
export function outputOf(completion: EventEnvelope): GenAiMessage[] {
  const reply = completionMessageOf(completion);
  if (reply === undefined) {
    return [];
  }
  const reason = completion.data.finishReason;
  return [
    {
      role: "assistant",
      parts: partsOf(reply),
      ...(typeof reason === "string" ? { finish_reason: reason } : {}),
    },
  ];
}

/** What a person said, as one user message. */
export function userMessage(text: string): GenAiMessage[] {
  return [{ role: "user", parts: [{ type: "text", content: text }] }];
}
