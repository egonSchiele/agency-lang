// The kinds of span a statelog event can be in, and an open span.

export type SpanType =
  | "agentRun"
  | "nodeExecution"
  | "llmCall"
  | "toolExecution"
  // Wraps Runner.thread's onThreadEnd hook invocation, so hook-initiated
  // work (the eager thread summarizer's llmCall span) nests under an
  // explanation of why it ran. See the threadEndHooksStart/End events.
  | "threadEndHooks"
  | "forkAll"
  | "race"
  | "handlerChain"
  // One abort's unwind, from the first catch rung that touches a saveDraft
  // partial to the guard that converts the abort into a value. The
  // per-level abortSalvage events nest inside it. Opened lazily — a trip
  // through undrafted code opens no span. See lib/runtime/abortedResult.ts.
  | "abortUnwind"
  // Embedding-vector requests. Distinct from `llmCall` so cost
  // roll-ups in the viewer don't conflate chat-completion cost with
  // embedding cost, and so embeddings are filterable on their own.
  | "embedding"
  // One round of batched decision calls inside a fork or parallel block:
  // every group's request, sent together. Opened before the round's
  // requests go out and closed when the last group answers.
  | "decisionBatch"
  // Memory-subsystem umbrella spans. Each one wraps a single
  // user-facing memory operation; the inner `llmCall`/`embedding`
  // spans nest underneath via AsyncLocalStorage so a viewer can
  // collapse the whole operation into one row.
  | "memoryRemember"
  | "memoryRecall"
  | "memoryForget"
  | "memoryCompaction"
  // One subprocess execution segment (std::agency run()). On the parent
  // side it wraps the whole session; in the child it is the synthetic
  // root frame adopted from the parent so child spans nest under it.
  | "subprocessRun";

export type SpanContext = {
  spanId: string;
  parentSpanId: string | null;
  spanType: SpanType;
  startTime: number;
};
