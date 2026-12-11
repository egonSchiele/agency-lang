/**
 * The two statelog events a prompt writes, and the redaction every logged
 * message goes through. `_runPrompt` in prompt.ts calls these; they live
 * here so prompt.ts holds the tool loop and not the log format.
 */
import * as smoltalk from "smoltalk";
import type { PromptResult, UserContentInput } from "smoltalk";
import { redactAttachments } from "smoltalk";
import type { Run } from "./asyncContext.js";
import type { ProviderUsageKind } from "./invocationUsage.js";
import type { MessageThread } from "./state/messageThread.js";
import type { Tool } from "./prompt.js";
import type { DecisionLog } from "../statelog/wireTypes.js";

/** Deep copy of a thread's messages with attachment payloads (base64 / data
 *  URIs) redacted, for statelog. Uses `toJSON()` — the same plain shape
 *  `JSON.stringify` would emit — so wire consumers like
 *  `wireAccessors.userMessageOf` keep working. Redaction only shortens base64
 *  string values, so the result is still structurally `MessageJSON[]`. */
export function redactMessagesForLog(messages: MessageThread): smoltalk.MessageJSON[] {
  return redactAttachments(messages.toJSON().messages) as smoltalk.MessageJSON[];
}

/** A thread's redacted messages for statelog, each carrying its debug
 *  label (from `llm(label:)` / `userMessage(msg, label:)`) as a top-level
 *  `label` when it has one. The message's `metadata` is runtime
 *  bookkeeping and is left out of the dump. So is its `reasoning`: each
 *  call's reasoning is already on that call's own `promptCompletion`
 *  event, and dumping it with the thread on every call would grow a
 *  long run's log with the square of its reasoning. `redactAttachments` is 1:1
 *  over an array, so index `i` is message `i`; a test pins that through
 *  the redaction path with a real attachment.
 *
 *  Unlabeled messages carry no `label` key, so logs for label-free
 *  programs stay byte-identical. */
export function withMessageLabels(
  messages: MessageThread,
): (smoltalk.MessageJSON & { label?: string })[] {
  return redactMessagesForLog(messages).map((m, i) => {
    const {
      metadata: _metadata,
      reasoning: _reasoning,
      ...rest
    } = m as smoltalk.MessageJSON & {
      reasoning?: unknown;
    };
    const label = messages.labelAt(i);
    return label === null ? rest : { ...rest, label };
  });
}

/** A prompt with attachment payloads redacted, preserving its string-or-array
 *  shape, for statelog / hook data. */
export function redactPromptForLog(p: string | UserContentInput): string | UserContentInput {
  return redactAttachments(p) as string | UserContentInput;
}

/** In-flight visibility: record the request SHAPE before dispatch, so a
 *  call that never completes (hang, kill, runaway generation) still
 *  leaves a trace. Pairs with promptCompletion/llmError/promptCancelled
 *  by span + order. Un-awaited like promptCompletion (post() detaches
 *  the remote send; the file sink is a sync append). Called inside the
 *  same idempotent pr.step as the completion, so resumed runs do not
 *  double-emit for replayed steps. Retries inside dispatchWithRetry
 *  share the one start. */
export function emitPromptStart({
  run,
  messages,
  tools,
  responseFormat,
  clientConfig,
  callLabel,
  usageKind,
}: {
  run: Run;
  messages: MessageThread;
  tools: Tool[];
  responseFormat?: any;
  clientConfig: Partial<smoltalk.SmolConfig>;
  /** This call's `llm(label:)` debug tag, or null. Observability only. */
  callLabel?: string | null;
  usageKind: ProviderUsageKind;
}): void {
  run.log.promptStart({
    model: JSON.stringify(clientConfig.model),
    threadId: run.threads.activeId() ?? null,
    messageCount: messages.getMessages().length,
    toolCount: tools.length,
    hasResponseFormat: responseFormat != null,
    maxTokens: clientConfig.maxTokens ?? null,
    label: callLabel ?? null,
    usageKind,
  });
}

/** The `promptCompletion` event: the redacted thread with its labels, the
 *  completion, the usage and cost, and for a decision model what it was
 *  sent and what it answered. */
export function emitPromptCompletion({
  run,
  messages,
  completion,
  projectedUsage,
  modelName,
  timeTaken,
  tools,
  responseFormat,
  stream,
  usageKind,
  decision,
  decisionRequest,
  reasoningEffort,
}: {
  run: Run;
  messages: MessageThread;
  completion: PromptResult;
  projectedUsage: PromptResult["usage"];
  modelName: unknown;
  timeTaken: number;
  tools: Tool[];
  responseFormat?: any;
  stream: boolean;
  usageKind: ProviderUsageKind;
  decision?: DecisionLog;
  /** The request a block sent this decision call in, with others. */
  decisionRequest?: string;
  /** The reasoning level the call asked for, or null for the provider's
   *  default. */
  reasoningEffort: string | null;
}): void {
  run.log.promptCompletion({
    messages: withMessageLabels(messages),
    // Sanitize the nested usage too — the top-level `usage` alone isn't enough,
    // the echoed completion carries its own raw `usage` (see projectProviderTokenUsage).
    // A decision call's rawData is its answers, which `decision` carries
    // explicitly, so the echo leaves it out rather than logging them twice.
    // The reasoning record is left out too: `reasoning` already logs the
    // text, and a Responses record holds encrypted items no reader can use.
    completion: {
      ...completion,
      reasoningRecord: undefined,
      usage: projectedUsage,
      ...(decision === undefined ? {} : { rawData: undefined }),
    },
    model: JSON.stringify(modelName),
    timeTaken,
    tools,
    responseFormat,
    usage: projectedUsage,
    cost: completion.cost,
    // Statelog's field name; smoltalk's is `stopReason`.
    finishReason: completion.stopReason ?? completion.rawStopReason,
    stream,
    threadId: run.threads.activeId() ?? null,
    threadIdentity: messages.id,
    threadLabel: messages.label,
    usageKind,
    decision,
    decisionRequest,
    reasoningEffort,
    // `projectedUsage` is all zeros when the provider sent no report.
    usageReported: completion.usage != null,
  });
}
