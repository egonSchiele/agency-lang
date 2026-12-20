import { nanoid } from "nanoid";
import { freshRepeatStreak } from "./toolLoopGuards.js";

/** The tool loop's frame-backed locals, set once when `runPrompt` first
 *  enters a frame and restored with it after a checkpoint. Everything
 *  here is the loop's bookkeeping except `removedTools`, `messagesJSON`,
 *  and `toolNames`, which a debugger's edit may read or change
 *  (`docs/dev/runtime/checkpoint-patch.md`). */
export function initLoopFrame(self: Record<string, any>, args: Record<string, any>): void {
  if (self.__initialized === undefined) {
    self.__initialized = true;
    self.removedTools = args.removedTools || [];
    self.toolErrorCounts = {};
    self.rejectedCalls = [];
    self.rejectionCounts = {};
    self.repeatStreak = freshRepeatStreak();
    self.toolCallRound = 0;
    self.validationAttempt = 0;
    self.messagesJSON = null;
    self.pendingToolCalls = null;
  }
  // A streak of their own for the tools the loop runs itself, so a
  // `saveDraft` between two identical calls does not reset the count of the
  // others. Outside the block above for checkpoints from before it.
  self.intrinsicRepeatStreak ??= freshRepeatStreak();
  // Rounds in a row whose calls were all refused for their arguments
  // (`loopFailure` in toolLoopGuards.ts).
  self.badArgumentRounds ??= 0;
  // Recorded so a debugger's edit can check a tool name against them; a
  // checkpoint from before the field has none, and any name is accepted.
  // For a function in `tools:`, the loop records the names of each list
  // it gets (docs/dev/runtime/tool-lists.md).
  const tools: unknown = args.clientConfig?.tools;
  self.toolNames ??= Array.isArray(tools) ? tools.map((tool) => tool.name) : [];
  // The function form's lists: the one the current round's request was
  // sent with, and the next request's, computed after a round. Null until
  // there is one, and always null for a plain list.
  self.toolList ??= null;
  self.nextToolList ??= null;
  // Names this llm() call as the owner of the messages that expire with it
  // (docs/dev/runtime/expiring-messages.md). Kept on the frame, so a resume
  // reads the same key.
  self.llmCallKey ??= nanoid();
  // The final reply retry's state, set outside the block above so a
  // checkpoint from before these fields gets them
  // (docs/dev/agents/tool-loop-guards.md).
  self.cutOffAttempt ??= 0;
  self.cutOffPending ??= null;
  self.cutOffReason ??= null;
  self.lastStopReason ??= null;
  self.lastRequestOfferedTools ??= null;
}
