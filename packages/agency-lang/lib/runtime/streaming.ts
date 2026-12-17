import { nanoid } from "nanoid";
import {
  PromptResult,
  Result,
  StreamChunk,
  ToolCallJSON,
  UserContentInput,
  redactAttachments,
} from "smoltalk";
import type { RuntimeContext } from "./state/context.js";
import type { StateStack } from "./state/stateStack.js";
import { threadSlug } from "./state/threadStore.js";
import type { Run } from "./asyncContext.js";
import { GraphState } from "./types.js";
import {
  hasCallbackConsumer,
  invokeCallbacks,
  type StreamEvent,
  type StreamSource,
} from "./hooks.js";

type StreamOutcome = Result<{ completion: PromptResult; toolCalls: ToolCallJSON[] }>;

export function isGenerator(variable: any): boolean {
  const toString = Object.prototype.toString.call(variable);
  return toString === "[object Generator]" || toString === "[object AsyncGenerator]";
}

export async function handleStreamingResponse(args: {
  run: Run;
  ctx: RuntimeContext<GraphState>;
  completion: AsyncGenerator<StreamChunk>;
  prompt: string | UserContentInput;
  /** The branch-local stack, if this call runs inside a fork/race branch.
   *  Used to discover scoped `callback("onStream")` registrations on the
   *  right frame chain — passed straight through to the callback machinery. */
  stateStack?: StateStack;
}): Promise<StreamOutcome> {
  const { run, ctx, prompt, stateStack } = args;

  // Resolve `onStream` through the shared callback machinery so a callback
  // registered via the Agency `callback("onStream")` builtin — scoped inside a
  // node or at module top level — is found, not just a TS-passed one on
  // `ctx.callbacks`. See gatherCallbacks / invokeCallbacks in hooks.ts.
  if (!hasCallbackConsumer(ctx, "onStream", stateStack)) {
    run.log.debug("Got a streaming response with no onStream callback; reading it without one", {
      prompt: redactAttachments(prompt),
      callbacks: Object.keys(ctx.callbacks),
    });
    return consumeStream(args.completion, async () => undefined);
  }

  // Every chunk of this call names it, so a listener can tell apart streams
  // that run at once, and a retry, which comes back here with a new id. They
  // are delivered as they come: nothing makes one stream wait for another.
  // Each call in flight runs on its own run (runBatch gives every branch
  // one), so two streams never fire callbacks on the same run.
  const source: StreamSource = {
    callId: nanoid(),
    threadId: activeThreadSlug(run),
    threadIdentity: run.threads.active()?.id ?? null,
  };
  // Awaited, so a chunk is delivered before the next is read.
  return consumeStream(args.completion, (event) =>
    invokeCallbacks(run, { name: "onStream", data: { ...source, ...event }, stateStack }),
  );
}

/** The run's active thread in the form `currentThreadId()` gives, or null. */
function activeThreadSlug(run: Run): string | null {
  const id = run.threads.activeId();
  return id === undefined ? null : threadSlug(id);
}

/** Reads the stream to its `done` chunk, handing each chunk to `deliver`.
 *  A stream that ends without one fails with the provider's error if it
 *  sent one, so the real failure reaches the caller (dispatchLLMRequest
 *  turns a failure into a throw carrying the message). */
async function consumeStream(
  completion: AsyncGenerator<StreamChunk>,
  deliver: (event: StreamEvent) => Promise<void>,
): Promise<StreamOutcome> {
  const toolCalls: ToolCallJSON[] = [];
  let streamError: unknown = undefined;
  for await (const chunk of completion) {
    switch (chunk.type) {
      case "text":
      case "commentary":
        await deliver({ type: chunk.type, text: chunk.text });
        break;
      case "tool_call":
        toolCalls.push(chunk.toolCall);
        await deliver({ type: "tool_call", toolCall: chunk.toolCall });
        break;
      case "done":
        await deliver({ type: "done", result: chunk.result });
        // Some clients (the mock client, the browser's) send no tool_call
        // chunks, only the calls in `done`. A real stream has them in both.
        return {
          success: true,
          value: {
            completion: chunk.result,
            toolCalls: toolCalls.length > 0 ? toolCalls : (chunk.result.toolCalls ?? []),
          },
        };
      case "error":
        streamError = chunk.error;
        await deliver({ type: "error", error: chunk.error });
        break;
      default:
        break;
    }
  }
  return {
    success: false,
    error:
      streamError !== undefined
        ? String(streamError)
        : "Streaming response ended without a completion.",
  };
}
