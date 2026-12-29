import * as smoltalk from "smoltalk";
import type { ToolChange } from "smoltalk";
import { isAborted } from "./abortedResult.js";
import { withChildRun, type Run } from "./asyncContext.js";
import { hasInterrupts } from "./isInterrupt.js";
import { isFailure } from "./result.js";
import { uncountedCalls } from "./state/calledFrom.js";
import type { MessageThread } from "./state/messageThread.js";
import { expiryOf } from "./state/messageMetadata.js";
import { callFromOutside, invokeOnFreshThreadStore } from "./toolInvocation.js";
import { checkToolList, type CheckedToolList } from "./toolList.js";
import type { Tool } from "./promptRequest.js";

/**
 * Hidden tools, from Agency's side. A thread's hidden-tools function
 * (`setHiddenTools`) returns the catalog. Before each request the loop
 * switches on the offered tools that are in the catalog, and leaves out of
 * the request a tool that is on and not offered. The switches ride on
 * messages as `toolChange`, so the thread itself says which tools are on.
 * smoltalk turns them into the provider's switch messages. See
 * docs/dev/runtime/tool-lists.md.
 */

/** The catalog of a thread with no hidden-tools function, and of a call
 *  that offers no tools and so can never use one. */
export const NO_CATALOG: CheckedToolList = { all: [], offered: [], definitions: [] };

/**
 * Call the thread's hidden-tools function and check what it returns, or
 * return an empty catalog when the thread has none.
 *
 * It is a plain call, not a step and not a branch. Not a step, because the
 * catalog is never saved: every entry to the loop, a resume included, calls
 * the function again. Not a branch, because the function may not pause, and
 * because `runBatch` removes every branch on the frame when a batch
 * succeeds, which on a resume would remove the branches of paused tool
 * calls. A plain call is safe on a resume: the loop's frame is the deepest
 * saved frame on its stack, since tool calls keep their frames on branches,
 * so the function is given a new frame.
 *
 * It runs as a callback body: the debugger hook and an outside pause skip
 * callback bodies, and a stop inside this function would otherwise come
 * back as an interrupt and fail the `llm()` call.
 */
export async function readHiddenCatalog(
  run: Run,
  thread: MessageThread,
  removedTools: string[],
  draftSchema: unknown,
): Promise<CheckedToolList> {
  const fn = thread.hiddenToolsFunction;
  if (fn === null) {
    return NO_CATALOG;
  }
  // Run as a callback body runs: the debugger does not stop in it and an
  // outside pause waits for it to return, because a stop there has no step
  // address a resume could come back to.
  const result = await invokeOnFreshThreadStore(run, (inner) =>
    withChildRun(
      inner,
      { activeCallbacks: [...inner.activeCallbacks, fn], calls: uncountedCalls() },
      "a hidden-tools function",
      (callbackRun) => fn.invoke(callbackRun, callFromOutside({})),
    ),
  );
  // A guard trip or a cancel that stopped the function stops this call too.
  if (isAborted(result)) {
    throw result.toError();
  }
  if (hasInterrupts(result)) {
    throw new Error(
      `The hidden-tools function ${fn.name} raised an interrupt. A hidden-tools function ` +
        `cannot pause, because its result is never saved. Handle the interrupt inside it, ` +
        `or compute the list before calling setHiddenTools.`,
    );
  }
  if (isFailure(result)) {
    throw new Error(`The hidden-tools function ${fn.name} failed: ${result.error}`);
  }
  if (!Array.isArray(result)) {
    throw new TypeError(
      `The hidden-tools function ${fn.name} returned ${typeof result}, not a list of tools.`,
    );
  }
  return checkToolList(result, removedTools, draftSchema);
}

/** The change a message carries, or null. Only a user message or a tool
 *  result carries one. */
function changeOf(message: smoltalk.Message): ToolChange | null {
  if (message instanceof smoltalk.UserMessage || message instanceof smoltalk.ToolMessage) {
    return message.toolChange ?? null;
  }
  return null;
}

/** The names switched on in this thread, read from its messages in order,
 *  in the order they were first switched on. */
export function shownToolNames(thread: MessageThread): string[] {
  let shown: string[] = [];
  for (const message of thread.getMessages()) {
    const change = changeOf(message);
    if (change === null) {
      continue;
    }
    shown = shown.filter((name) => !change.removed.includes(name));
    for (const name of change.added) {
      if (!shown.includes(name)) {
        shown.push(name);
      }
    }
  }
  return shown;
}

/** True for a message that can carry a change: a user message or a tool
 *  result that stays in the thread. A message with an expiry is removed
 *  later, and its change would go with it. */
function canCarry(message: smoltalk.Message): boolean {
  return (message.role === "user" || message.role === "tool") && expiryOf(message) === null;
}

/** Put `change` on the last message that can carry one, combined with any
 *  change it already carries. Returns false when no message can carry it.
 *  The message is replaced with a copy built from its JSON: the runtime
 *  never changes a message in place, because threads share instances. */
export function recordToolChange(thread: MessageThread, change: ToolChange): boolean {
  const messages = thread.getMessages();
  let index = messages.length - 1;
  while (index >= 0 && !canCarry(messages[index])) {
    index -= 1;
  }
  if (index < 0) {
    return false;
  }
  const carrier = messages[index];
  const existing = changeOf(carrier);
  const combined = existing === null ? change : smoltalk.combineToolChanges([existing, change]);
  const json = { ...carrier.toJSON() } as smoltalk.MessageJSON & { toolChange?: ToolChange };
  if (combined === null) {
    delete json.toolChange;
  } else {
    json.toolChange = combined;
  }
  thread.replaceAt(index, smoltalk.messageFromJSON(json));
  return true;
}

/** Switch on the offered tools that are in the hidden catalog and are not
 *  on yet. It never switches a tool off: a tool the call does not offer is
 *  left out of the request (`declaredHiddenTools`). Returns true when it
 *  changed the thread. Safe to run twice for one request: the second run
 *  finds the names already on. */
export function syncShownTools(
  thread: MessageThread,
  offeredNames: string[],
  catalogNames: string[],
): boolean {
  const shown = shownToolNames(thread);
  const added = offeredNames.filter((name) => catalogNames.includes(name) && !shown.includes(name));
  if (added.length === 0) {
    return false;
  }
  return recordToolChange(thread, { added, removed: [] });
}

/** The hidden tools this request declares: the catalog without the tools
 *  that are on in the thread and that this request does not offer. A tool
 *  nobody has switched on stays declared, so the list is not empty: a
 *  request with no hidden tools goes in plain mode and misses the cache. */
export function declaredHiddenTools(
  thread: MessageThread,
  offeredNames: string[],
  catalog: Tool[],
): Tool[] {
  const shown = shownToolNames(thread);
  return catalog.filter((tool) => offeredNames.includes(tool.name) || !shown.includes(tool.name));
}
