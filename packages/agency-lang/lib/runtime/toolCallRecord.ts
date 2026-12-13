import type { Run } from "./asyncContext.js";
import type { StateStack } from "./state/stateStack.js";

/** Where the tool loop records what it knows about a tool call: on the
 *  call's branch stack, which the body reads as `run.toolInvocationStack`.
 *  The body runs on a thread store of its own (`invokeOnFreshThreadStore`),
 *  so it cannot find these facts by itself. The string is the one an
 *  earlier version wrote, so a checkpoint from before this file still
 *  restores. */
const TOOL_CALL_KEY = "fetchCacheToolCall";

/** The function the model called. */
export type CalledTool = { module: string; registeredName: string };

/** What the loop records for one tool call. */
export type ToolCallRecord = {
  /** The threads whose messages the call's result will sit among: the
   *  conversation's thread and its ancestors, nearest first, from
   *  `ThreadStore.lineageOf`. */
  conversation: string[];
  tool: CalledTool;
  /** The names of the tools the call's request offered. */
  offered: string[];
  /** The names in the thread's hidden catalog when the call started. */
  hidden: string[];
};

/** Record a tool call on its branch stack. The tool loop calls this before
 *  it invokes the tool. */
export function recordToolCall(branchStack: StateStack, record: ToolCallRecord): void {
  branchStack.other[TOOL_CALL_KEY] = {
    conversation: record.conversation,
    tool: { module: record.tool.module, registeredName: record.tool.registeredName },
    offered: [...record.offered],
    hidden: [...record.hidden],
  };
}

/** The record of the innermost tool call this code runs in, or null
 *  outside one. A record from a checkpoint made before `offered` and
 *  `hidden` existed gets an empty list for each. */
export function currentToolCall(run: Run): ToolCallRecord | null {
  const record = run.toolInvocationStack?.other[TOOL_CALL_KEY] as
    Partial<ToolCallRecord> | undefined;
  if (record === undefined || record.tool === undefined) {
    return null;
  }
  return {
    conversation: record.conversation ?? [],
    tool: record.tool,
    offered: record.offered ?? [],
    hidden: record.hidden ?? [],
  };
}
