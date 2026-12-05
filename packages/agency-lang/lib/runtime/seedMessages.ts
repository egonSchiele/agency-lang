// The conversation a program's first thread starts with, from `agency run
// --messages` (docs/dev/runtime/spawn.md). This file only edits a list of
// messages. Reading the seed is the platform's job (`takeSeedMessages`).

import type * as smoltalk from "smoltalk";
import { MessageThread } from "./state/messageThread.js";
import type { ThreadStore, ThreadStoreJSON } from "./state/threadStore.js";
import { keepToolCalls, unansweredToolCalls } from "./threadRepair.js";

/** The messages to seed a thread with: `raw` with every tool call in its
 *  last assistant message that has no result removed. A provider refuses
 *  a conversation that ends on a call with no result, which is how a
 *  conversation looks at the moment a model starts a process by calling a
 *  tool. A message left with no text and no calls is removed. Throws when
 *  `raw` is not a list. */
export function seedFrom(raw: unknown): smoltalk.Message[] {
  if (!Array.isArray(raw)) {
    throw new Error("the seed messages must be a JSON list of messages");
  }
  const thread = MessageThread.fromJSON(raw);
  const dangling = unansweredToolCalls(thread).map((call) => call.id);
  if (dangling.length === 0) {
    return thread.getMessages();
  }
  const lastAssistant = thread.getMessages().findLastIndex((m) => m.role === "assistant");
  keepToolCalls(thread, lastAssistant, (call) => !dangling.includes(call.id));
  return thread.getMessages();
}

/** The messages of a finished run's first thread, from the `messages` a
 *  node result carries. This is the thread `seedFirstThread` seeds, so a
 *  caller that keeps a conversation between runs saves this and seeds the
 *  next run with it. Null when the value has no such thread, so a caller
 *  never replaces a conversation it holds with an empty one by mistake.
 *
 *  Only the first thread is the conversation. Messages a program puts on a
 *  thread it opened with a `thread` block are not in it. */
export function firstThreadMessages(saved: unknown): smoltalk.MessageJSON[] | null {
  const store = saved as Partial<ThreadStoreJSON> | null | undefined;
  const threads = store?.threads ?? {};
  const firstId = store?.activeStack?.[0] ?? Object.keys(threads)[0];
  if (firstId === undefined || !Object.hasOwn(threads, firstId)) {
    return null;
  }
  return threads[firstId].messages ?? null;
}

/** Put `raw`'s messages, after `seedFrom`, on the store's first thread. */
export function seedFirstThread(threads: ThreadStore, raw: unknown): void {
  const first = threads.getOrCreateActive();
  for (const message of seedFrom(raw)) {
    first.push(message);
  }
}
