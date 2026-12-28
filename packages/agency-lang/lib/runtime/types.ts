import { CostEstimate, TokenUsage } from "smoltalk";
import { RuntimeContext, ThreadStore } from "./index.js";
import { ThreadStoreJSON } from "./state/threadStore.js";
import type { RunUsage } from "./invocationUsage.js";
import type { Run } from "./asyncContext.js";
import type { ScopedField } from "./alwaysScope.js";
import type { InterruptSource } from "./interrupts.js";
import type { StateStack } from "./state/stateStack.js";

export type GraphState = {
  messages?: ThreadStore;
  data: any; //Record<string, any>;

  // make sure each node has access to the graph
  // and statelog client instances that were used to execute it,
  // so that they can log to the same trace and manipulate the same graph.
  ctx: RuntimeContext<GraphState>;

  // if true, restore the state from the state stack in ctx.
  isResume?: boolean;

  /** The run the graph was started under. Each node body takes it from
   *  here, because the graph engine calls a node with its state only. */
  run: Run;
};

/** A run's result before its entry point attaches `usage` and `traceId`. */
export type RunNodeCoreResult<T> = Omit<RunNodeResult<T>, "usage" | "traceId">;

export type NodeReturnValue<T> = {
  data: T;
  messages: ThreadStore;
};

export type RunNodeResult<T> = {
  messages: ThreadStoreJSON;
  data: T;
  /** What the run has spent since it began, per kind and model. A resumed
   *  run's figure includes what it spent before it paused, so a host that
   *  records a paused result replaces that record when the run reports again. */
  usage: RunUsage;
  /** The run's id, the same on every result of one run across pauses. */
  traceId: string;
};

export type Rejected = { type: "reject"; value?: any };
export type Approved = { type: "approve"; value?: any };
export type Propagated = { type: "propagate" };
export type Passed = { type: "pass" };

export type HandlerFn = (interrupt: {
  effect: string;
  message: string;
  data: any;
  origin: string;
  // True for assignment-position raises (`const x = raise …`) — an
  // approval value is expected. See Interrupt.expectsValue.
  expectsValue?: boolean;
  // Set when the raise does not wait for a person. See
  // InterruptInfo.unanswered.
  unanswered?: string;
  // The "always" fields another agent sent for its effect. See
  // InterruptInfo.alwaysScope.
  alwaysScope?: ScopedField[];
  // Where the interrupt came from, when another agent raised it and not
  // the program's own code. A handler reads it to tell the two apart: one
  // that approves by effect or by a field of the data approves what the
  // other agent does too, unless it checks this. See Interrupt.from.
  from?: InterruptSource;
}) => Promise<Approved | Rejected | Propagated | Passed | undefined>;

/** One registered handler on `ctx.handlers`. A handler belongs to the
 *  scope where it was registered: `liveGuardIds` records which guards
 *  were live on the registering branch's stack at that moment, and that
 *  set decides both which guard trips the handler may adjudicate (only
 *  guards NOT in the set — you cannot adjudicate a guard you are inside)
 *  and which guards are suspended while the handler runs (also the
 *  guards not in the set: a handler's own work spends its registration
 *  site's budget, never a budget it is deciding about). Identity-based
 *  on guardId — ids are serialized and survive resume and fork, which
 *  array indices and registration counts do not (see the resumable-
 *  guards plan, decision 14). */
export type HandlerEntry = {
  /** Called with the run it runs under, then the interrupt. A handler
   *  registered from TypeScript takes only the interrupt, and
   *  `RuntimeContext.pushHandler` wraps it into this shape. */
  fn: RunHandlerFn;
  liveGuardIds: string[];
  /** The stack that registered the handler. A raise consults the handler
   *  only when the raising stack is this one, a branch started from it,
   *  or (by mistake) one of its ancestors; a handler registered in one
   *  fork arm never answers a sibling arm. `null` means the handler has
   *  no registering stack and applies everywhere: only the `--policy`
   *  handler and the global-init wrapper. Required, so a new registration
   *  path has to choose instead of widening its reach by omission. See
   *  `runHandlerChain` and docs/dev/runtime/interrupts.md. */
  stack: StateStack | null;
};

/** A handler function as the handler chain calls it: the run, then the
 *  interrupt. */
export type RunHandlerFn = (run: Run, interrupt: Parameters<HandlerFn>[0]) => ReturnType<HandlerFn>;

/* tokenstats
{
      usage: {
        inputTokens: 0,
        outputTokens: 0,
        cachedInputTokens: 0,
        totalTokens: 0,
      },
      cost: {
        inputCost: 0,
        outputCost: 0,
        totalCost: 0,
        currency: "USD",
      },
    };
    */
