import { MessageJSON } from "smoltalk";
import { callFromOutside } from "./toolInvocation.js";
import {
  currentRunOrNone,
  freshState,
  lineageOf,
  logOf,
  runInBootstrapFrame,
  withRun,
  type Run,
} from "./asyncContext.js";
import { callHook, setTypescriptOnlyCallbacks } from "./hooks.js";
import type { AgencyCallbacks } from "./hooks.js";
import type { RuntimeContext } from "./state/context.js";
import { freezeRuntimeForAgencyOnly, type AgencyFunction } from "./agencyFunction.js";
import { PauseSignal, RestoreSignal } from "./errors.js";
import { withExternalSignals, withInvocationSignal } from "./externalSignals.js";
import { pausedReturnObject } from "./pause.js";
import { applyRestoreSignal } from "./resumeSetup.js";
import { countRootCalls, nextCall } from "./state/calledFrom.js";
import { State, StateStack } from "./state/stateStack.js";
import { ThreadStore } from "./state/threadStore.js";
import { __initAllRegistered, __initAllRegisteredCallbacks } from "./crossModuleInitRegistry.js";
import { loadConfiguredProviders, registerAttach, takeSeedMessages } from "#platform";
import { resolveTraceFilePath } from "./trace/traceWriter.js";
import { getSubprocessRunInfo, isIpcMode } from "./subprocessRunInfo.js";
import { seedFirstThread } from "./seedMessages.js";
import { TRACE_ID_ENV } from "../config/config.js";
import { resolveInvocation, type InvocationOptions } from "./invocationOptions.js";
import { installRunPolicyHandler } from "./runPolicyHandler.js";
import type { Policy } from "./policy.js";
import { installRootBudget } from "./rootBudget.js";
import { GraphState, RunNodeCoreResult, RunNodeResult } from "./types.js";
import { createReturnObject } from "./utils.js";
import { color } from "@/utils/termcolors.js";
import { nanoid } from "nanoid";
import { hasInterrupts } from "./interrupts.js";
import {
  attachFunctionsFor,
  settleFunctionStops,
  settleStops,
  type LegOptions,
} from "./attachedDebugger.js";
import { fireAgentEnd } from "./agentEnd.js";
import { mintDebugRun } from "./debugRun.js";
import { throwIfNodeResultAborted, throwIfValueAborted } from "./abortBoundary.js";
import { takeArgTags } from "./state/shadowMetadata.js";
import {
  tokenStatsOf,
  unwrapServedInvocationOutcome,
  unwrapWithUsage,
  type ServedInvocationOutcome,
} from "./invocationUsage.js";
import { finishServedInvocation, type RawOutcome } from "./servedInvocationLifecycle.js";

export function setupNode(args: { state: GraphState }): {
  stack: State;
  step: number;
  self: Record<string, any>;
  threads: ThreadStore;
  run: Run;
} {
  const { state } = args;
  // The run the graph was started under: the frame installed by `runNode`,
  // `respondToInterrupts`, or `rewindFrom` around `graph.run`.
  const run = state.run;
  const ctx = run.ctx;

  const stack = ctx.stateStack.getNewState();
  const step = stack.step;
  const self = stack.locals;

  // Initialize or restore the ThreadStore for dynamic message thread management
  let threads: ThreadStore;
  if (stack.threads) {
    threads = ThreadStore.fromJSON(stack.threads);
    threads.setStatelogClient(run.log);
  } else if (state.messages instanceof ThreadStore) {
    threads = state.messages;
    threads.setStatelogClient(run.log);
  } else {
    // Fallback: create a new ThreadStore with a default active thread.
    // This can happen on debugger/rewind resume paths where messages is not passed
    // and the checkpoint frame doesn't have serialized threads.
    // Pass the client so the default thread is logged.
    threads = ThreadStore.withDefaultActive(run.log);
  }
  stack.threads = threads;

  return { stack, step, self, threads, run };
}

export function setupFunction(run: Run): {
  stateStack: StateStack;
  stack: State;
  step: number;
  self: Record<string, any>;
  threads: ThreadStore;
} {
  // Post-ALS migration: `ctx` / `stack` / `threads` come from the active
  // `agencyStore` frame seeded by the caller (a `runner.step` body,
  // `runNode`'s top-level frame, or `runBatch.runInBranchAlsFrame`).
  // Tool-dispatch from the LLM also runs inside the issuing
  // `runner.step` frame, so the previously-needed "called as tool with
  // no state" fallback (fresh StateStack + empty ThreadStore) cannot
  // arise here. Direct JS callers of `__foo_impl` from outside an
  // Agency execution frame must wrap their call in `runInTestContext`
  // (see lib/runtime/asyncContext.ts).
  //
  // CRITICAL: read `stack` from ALS, not from `ctx.stateStack`. Inside
  // a fork/parallel/race branch, `runBatch.runInBranchAlsFrame` installs
  // an ALS frame whose `stack` is the per-branch StateStack — distinct
  // from `ctx.stateStack`. Pushing a new frame onto `ctx.stateStack`
  // would corrupt the parent's stack and break per-branch isolation
  // (interrupts, abort signals, restore on resume). The pre-migration
  // code preserved this with `state.stateStack ?? state.ctx.stateStack`.
  const { stack: stateStack, threads } = run;
  const stack = stateStack.getNewState(nextCall(run.calls));
  takeArgTags(run.tagPass, stack);
  return { stateStack, stack, step: stack.step, self: stack.locals, threads };
}

/**
 * Run the fresh-run bootstrap on a freshly created execution context:
 * cross-module statics/globals, then this module's globals, then top-level
 * callback registration — each inside a bootstrap ALS frame.
 *
 * Shared by the two fresh-run entry points (`runNode`, `runExportedFunction`).
 * The resume family does NOT use this — it restores statics/globals from a
 * checkpoint and only re-registers top-level callbacks — and each member
 * handles the root budget differently:
 *   - `respondToInterrupts` (interrupts.ts) re-asserts it via
 *     `reinstallRootBudget` (and reinstalls the run-policy handler).
 *   - `rewindFrom` (rewind.ts) does NEITHER today: it only
 *     `createExecutionContext` + `restoreState`, so a rewound run installs no
 *     root budget and, if the checkpoint carries a serialized root guard, runs
 *     under the checkpoint's limit rather than a re-asserted host one. That is
 *     a pre-existing gap, out of scope here (tracked separately).
 *
 * The root run-policy handler and root cost/time budget are installed here,
 * before anything else. Global-init expressions and top-level `callback(...)`
 * registration run user code, and a raise from that code must already see the
 * root policy in the chain. Installing the policy handler after them let a
 * top-level `with approve` be the only handler in the chain, which bypassed
 * --reject and a host's InvocationOptions.policy (#966). Both installers are
 * root-only (no-op in IPC subprocesses, whose budgets the parent guard owns)
 * and shared by both fresh-run entry points, so nodes and served functions
 * are capped identically.
 */
async function initFreshExecCtx(
  execCtx: RuntimeContext<GraphState>,
  opts: {
    initializeGlobals?: (run: Run) => void | Promise<void>;
    // The invocation's root policy (ResolvedInvocation.policy).
    policy?: Policy;
  },
): Promise<void> {
  const { initializeGlobals } = opts;

  // First, so no log line of a child's holds an argument its parent redacted.
  for (const mark of getSubprocessRunInfo().redactions ?? []) {
    execCtx.globals.markRedacted(mark.value, mark.label);
  }
  mintDebugRun(execCtx);
  // Installed before any user code runs — see the function comment (#966).
  installRunPolicyHandler(execCtx, opts.policy);
  // Layer 3: freeze the runtime's reachable classes for an untrusted run,
  // alongside the root policy and before any program code.
  freezeRuntimeForAgencyOnly();
  installRootBudget(execCtx.stateStack, execCtx.host, execCtx.budget, execCtx.hostBudget);

  // initializeGlobals + callback registration both invoke Agency
  // code that goes through `__call` — and `__call` reads `ctx` /
  // `threads` / `stateStack` from the ALS frame after the
  // drop-per-call-context-plumbing migration. Without an ALS frame
  // installed here, calls to user-defined stdlib helpers (e.g. the
  // `callback(...)` wrapper that the codegen emits inside
  // `__registerTopLevelCallbacks`) would invoke `_callbackImpl(name,
  // fn, undefined)` and crash on `__state.ctx`.
  //
  // Consequences worth knowing:
  //  - `stack` in the bootstrap frame is `execCtx.stateStack` — the
  //    bare global stack with no node/function frames pushed. Globals
  //    must not push node frames, so this is correct.
  //  - `threads` is a `BootstrapThreadStore` sentinel. Any agency code
  //    in global-init scope that reaches for a thread/message builtin
  //    (e.g. `systemMessage("…")` at module top-level) now throws with
  //    a clear error instead of silently writing into a placeholder
  //    that this function discards on return.
  //  - The `insideGlobalInit` codegen branch still emits an explicit
  //    `{ ctx }` bag on `__call`, and `__call`'s merge prefers extras
  //    over the ALS-read fields — so `ctx` resolution inside generated
  //    global-init code does not depend on this frame's `ctx` either.
  //    The frame is mostly here to satisfy the "every helper must see
  //    *some* frame" contract.
  //
  // Closure-wide bootstrap (`__initAllRegistered`) MUST run BEFORE the
  // entry's own `initializeGlobals`:
  //   • A global-init expression in the entry can call a function /
  //     node whose body reads an imported `static const`. Those
  //     function-body reads don't show up in the compile-time
  //     per-variable dep graph (which only walks initializer
  //     expressions), so the foreign module's `__initializeGlobals`
  //     would not have been pulled in by the dep-driven prelude. If
  //     we ran the entry's globals init first, the read could hit
  //     `__UNINIT_STATIC` and throw — the exact failure mode this
  //     ordering exists to prevent.
  //   • Running `__initAllRegistered` first guarantees every JS-loaded
  //     module's statics and globals have been initialized before any
  //     user code (including global-init expressions) runs. The
  //     subsequent `initializeGlobals(execCtx)` call is then a no-op
  //     for current codegen (per-execCtx early-return guard) and
  //     double-call protected by the registry-level
  //     `globals.isInitialized` check baked into `__initAllRegistered`.
  // Register custom/local LLM providers before any user code or llm() call.
  // Process-global + idempotent (see loadProviderModules), so it is safe and
  // cheap to call on every fresh run.
  await loadConfiguredProviders(execCtx);
  await runInBootstrapFrame(execCtx, (run) => __initAllRegistered(run));
  if (initializeGlobals) {
    await runInBootstrapFrame(execCtx, (run) => initializeGlobals(run));
  }
  // Re-register top-level callbacks for EVERY module in the closure (not
  // just the entry) AFTER global init, so imported-module callbacks fire
  // and any globals they read are already set up. The driver owns the
  // single topLevelCallbacks reset. Keep this in sync with the resume
  // (interrupts.ts) and rewind (rewind.ts) paths.
  await runInBootstrapFrame(execCtx, (run) => __initAllRegisteredCallbacks(run));
}

/**
 * Tear down an execution context after a fresh run: release its
 * resources. Shared by `runNode` and `runExportedFunction`; callers run
 * their own span/trace teardown around this.
 *
 * This does not wait for remote statelog POSTs. A node returns as soon as
 * its work is done, and the log requests finish in the background. The
 * process waits for them once, before it exits (`flushPendingStatelogPosts`).
 */
async function finalizeExecCtx(execCtx: RuntimeContext<GraphState>): Promise<void> {
  execCtx.cleanup();
}

/**
 * Invoke an exported Agency function from *outside* any Agency execution
 * frame — the `agency serve` path, where an HTTP/MCP request maps a
 * function name + named args to a single stateless call.
 *
 * Generated function bodies assume an ambient `agencyStore` frame: they
 * read `getRuntimeContext().ctx`, the base `StateStack`/`ThreadStore` via
 * `setupFunction()`, and globals via `__globals()`. In normal execution a
 * function only ever runs inside a node body (or an LLM tool-call that is
 * itself inside a node), so that frame is already installed. `runNode`
 * installs it for nodes; this is the equivalent entry point for a bare
 * function call. Without it the first line of every generated function
 * throws "getRuntimeContext() called outside an Agency execution frame".
 *
 * Mirrors `runNode`'s bootstrap (cross-module init, this module's globals
 * init, top-level callback registration) against a fresh execution
 * context so the function sees fully-initialized statics/globals and any
 * module-level `callback(...)` blocks, then runs the call inside a
 * node-grade ALS frame with a real `ThreadStore` (so functions that use
 * `llm()` / message threads work), and tears it down like `runNode` does
 * (release resources).
 *
 * Two deliberate divergences from `runNode`, both consequences of the
 * stateless-RPC model:
 *   - No `agentStart`/`agentEnd` span and no run-level token roll-up. The
 *     generated function body still reports its own failures to statelog
 *     and converts exceptions to a `Failure` result, so per-call errors
 *     are traced and surface to the caller; what is absent is only the
 *     run-level envelope. A practical consequence: `llm()` spend inside a
 *     served function is not attributed to `getCost` / cost dashboards.
 *   - No checkpoint/restore loop — a function call is one shot, so there
 *     is no `RestoreSignal` handling here (a `catch` would risk swallowing
 *     that and other control-flow signals).
 */
type RunExportedFunctionArgs = {
  ctx: RuntimeContext<GraphState>;
  fn: AgencyFunction;
  namedArgs: Record<string, unknown>;
  initializeGlobals?: (run: Run) => void | Promise<void>;
  invocation?: InvocationOptions;
};

/** The outcome-producing core. The lifecycle boundary starts the moment the
 *  execution context exists (invocation started), so a bootstrap/setup failure
 *  still yields an outcome with usage and still runs cleanup. */
async function runExportedFunctionCore({
  ctx,
  fn,
  namedArgs,
  initializeGlobals,
  invocation,
}: RunExportedFunctionArgs): Promise<ServedInvocationOutcome<unknown>> {
  // Inherit the subprocess run id (as runNodeCore does) so a served function
  // executed in subprocess mode joins the parent's trace instead of minting a
  // new one.
  // Read before the first await. After it no run is current, and this run
  // would start a new lineage even when it was started from inside another.
  // run-read-ok: a root run. With no run current it starts a new lineage.
  const lineage = lineageOf(currentRunOrNone());
  const resolved = resolveInvocation({
    kind: "fresh",
    options: invocation,
    inheritedRunId: getSubprocessRunInfo().runId,
  });
  const execCtx = await ctx.createExecutionContext(resolved);
  let outcome: RawOutcome<unknown>;
  try {
    await initFreshExecCtx(execCtx, { initializeGlobals, policy: resolved.policy });
    // Set after the module's top-level code has run. A raise from there is
    // a mistake in the program, and keeps the error that says how to fix it.
    execCtx.cannotPause = true;
    const threadStore = ThreadStore.withDefaultActive(execCtx.rootLog);
    // This entry takes no signals of its own, so the invocation's abort
    // signal is the only one there is to wire.
    const signals = withInvocationSignal({}, resolved.signal);
    const value = await withExternalSignals(execCtx, signals, () =>
      withRun(
        {
          ctx: execCtx,
          stack: execCtx.stateStack,
          threads: threadStore,
          globals: execCtx.globals,
          calls: countRootCalls(),
          log: logOf(execCtx, execCtx.globals),
          state: freshState(),
          ...lineage,
        },
        async (run) => {
          // The store was made before the run existed. From here its thread
          // events belong to the run.
          threadStore.setStatelogClient(run.log);
          return fn.invoke(run, callFromOutside(namedArgs));
        },
      ),
    );
    // The exported-function boundary, same rule as the node boundary above:
    // an aborted frame returns a value, and nothing above compiled code knows
    // what to do with one. No trace-writer close — this path has no
    // end-of-run tail on its success side either.
    await throwIfValueAborted(value, execCtx, { endsRun: false });
    outcome = { status: "returned", value };
  } catch (error) {
    outcome = { status: "threw", error };
  }
  return finishServedInvocation(execCtx, outcome, () => finalizeExecCtx(execCtx));
}

/** Public entry point — unchanged contract: returns the raw function value or
 *  throws the identical original error. An attached debugger answers the
 *  function's debug stops before it returns (`settleFunctionStops`). */
export async function runExportedFunction(args: RunExportedFunctionArgs): Promise<unknown> {
  return unwrapServedInvocationOutcome(await settledFunction(args));
}

/** Serve-only entry point: the same execution, but the outcome (value/error +
 *  usage snapshot) is handed to the serve adapter instead of unwrapped. */
export async function runExportedFunctionForServe(
  args: RunExportedFunctionArgs,
): Promise<ServedInvocationOutcome<unknown>> {
  return settledFunction(args);
}

async function settledFunction(
  args: RunExportedFunctionArgs,
): Promise<ServedInvocationOutcome<unknown>> {
  const outcome = await runExportedFunctionCore(args);
  return settleFunctionStops(args.ctx, outcome, { invocation: args.invocation });
}

type RunNodeArgs = {
  // global execution context
  ctx: RuntimeContext<GraphState>;
  // name of node to run
  nodeName: string;
  // arbitrary data to pass to the node
  data: Record<string, any>;
  // any message history to pass to the node
  messages?: MessageJSON[];
  callbacks?: AgencyCallbacks;
  // initializes global variables on the execution context
  initializeGlobals?: (run: Run) => void | Promise<void>;
  // An AbortSignal for cancelling the agent mid-execution. When aborted,
  // in-flight LLM requests are torn down and an AgencyCancelledError is thrown.
  // See pauseSignal for the case where the work should be kept.
  abortSignal?: AbortSignal;
  // An AbortSignal that asks the run to pause. Firing it stops the program
  // at its next statement boundary and returns a PausedCheckpoint in `data`.
  // Work already in flight (an LLM call, a fetch) finishes first. If both
  // signals fire, cancel wins.
  pauseSignal?: AbortSignal;
  // Per-invocation config override + optional root trace id for this run.
  invocation?: InvocationOptions;
  // What the entry node was given, when the caller names it (an eval input).
  // Recorded on agentStart; never derived from `data`, because an ordinary
  // one-parameter call and an eval input look the same there.
  input?: unknown;
};

// eslint-disable-next-line max-lines-per-function -- core node-execution loop; refactor tracked separately
async function runNodeCore({
  ctx,
  nodeName,
  data,
  messages,
  callbacks,
  initializeGlobals,
  abortSignal,
  pauseSignal,
  invocation,
  input,
}: RunNodeArgs): Promise<ServedInvocationOutcome<RunNodeCoreResult<any>>> {
  // Read before the first await. After it no run is current, and this run
  // would start a new lineage even when it was started from inside another.
  // run-read-ok: a root run. With no run current it starts a new lineage.
  const lineage = lineageOf(currentRunOrNone());
  // The resolver owns run-id policy: a subprocess INHERITS the parent's runId
  // (seeded from the run instruction) so child statelog events land in the same
  // trace; otherwise an injected traceId wins, then a harness-set
  // AGENCY_TRACE_ID, else a fresh id is minted.
  const resolved = resolveInvocation({
    kind: "fresh",
    options: invocation,
    inheritedRunId: getSubprocessRunInfo().runId,
    // The host for this run, when the options carry one, so a per-run host
    // decides the trace id too.
    environmentTraceId: (invocation?.host ?? ctx.host).settings.read(TRACE_ID_ENV) ?? undefined,
  });

  // runNode is the entry point for a fresh agent run (resumes go through
  // respondToInterrupts instead). If trace output is enabled, truncate the
  // target file so this run starts with a clean slate. FileSink opens in
  // append mode, so subsequent per-execCtx writers within this same run
  // accumulate into the same file naturally.
  const tracePath = resolveTraceFilePath(ctx.traceConfig, resolved.runId);
  if (tracePath) {
    const { files } = invocation?.host ?? ctx.host;
    const located = await files.wholePath(tracePath);
    await files.mkdir(located.root, ".");
    await files.writeText(located.root, located.target, "");
  }

  const execCtx = await ctx.createExecutionContext(resolved);
  setTypescriptOnlyCallbacks(execCtx, callbacks);
  // === Invocation started (context exists). A SINGLE lifecycle boundary covers
  // all remaining setup AND execution, so an already-aborted signal or a
  // bootstrap/setup failure still yields an outcome-with-usage and still runs
  // cleanup. ===
  const agentStartTime = performance.now();
  let agentRunSpanId: ReturnType<typeof execCtx.rootLogWithSpans.startSpan> | undefined;
  let outcome: RawOutcome<RunNodeCoreResult<any>>;
  try {
    // Bootstrapped and capped inside initFreshExecCtx; see its comment for
    // the ordering (root policy and budget first, then init).
    await initFreshExecCtx(execCtx, { initializeGlobals, policy: resolved.policy });
    // Externally-passed callbacks are stored on ctx; hook execution merges them
    // with scoped/top-level callbacks at call time.
    if (callbacks) {
      Object.assign(execCtx.callbacks, callbacks);
    }

    const cancel = (reason?: string) => execCtx.cancel(reason);
    // The invocation's signal cancels the run too: it is how a caller that
    // reaches this run only through `__invokeNodeForServe` stops it.
    const signals = withInvocationSignal({ abortSignal, pauseSignal }, resolved.signal);
    outcome = await withExternalSignals(execCtx, signals, async () => {
      // onAgentStart fires BEFORE any agent node has executed, so there is
      // no real per-run ThreadStore yet — use a bootstrap frame so user
      // callbacks that reach for thread/message builtins get a clear error
      // instead of writing into a placeholder. `messages` is still
      // available to the callback via `data.messages`.
      await runInBootstrapFrame(execCtx, (run) =>
        callHook(run, {
          name: "onAgentStart",
          data: { nodeName, args: data, messages: messages || [], cancel },
        }),
      );

      agentRunSpanId = execCtx.rootLogWithSpans.startSpan("agentRun");
      execCtx.rootLog.agentStart({ entryNode: nodeName, args: data, input });

      let isResume = false;
      let threadStore = ThreadStore.withDefaultActive(execCtx.rootLog);
      // The caller's own seed (`InvocationOptions.messages`) wins, and the
      // process's seed is then not read: a served process must never put
      // its own `--messages` file into a caller's conversation. Otherwise
      // the seed is `agency run --messages`. A `run()` child inherits its
      // parent's environment, and must not be seeded with the parent's
      // conversation.
      const processSeed = () => (isIpcMode(execCtx.host) ? null : takeSeedMessages());
      const seed = invocation?.messages ?? processSeed();
      if (seed !== null) {
        seedFirstThread(threadStore, seed);
      }
      while (true) {
        try {
          // Install an initial AsyncLocalStorage frame so stdlib helpers
          // that read `getRuntimeContext()` (the post-migration replacement
          // for the `__ctx, __stateStack, __threads` codegen-injected
          // args) see a sensible context even on code paths that run
          // outside a Runner-managed step. Generated function and node
          // bodies re-enter `agencyStore.run` inside each Runner step with
          // the scope-local stack/threads, so this top-level frame is just
          // the fallback for early code (callHook, validation, etc.).
          const result = await withRun(
            {
              ctx: execCtx,
              stack: execCtx.stateStack,
              threads: threadStore,
              globals: execCtx.globals,
              calls: countRootCalls(),
              log: logOf(execCtx, execCtx.globals),
              state: freshState(),
              ...lineage,
            },
            (run) =>
              execCtx.graph.run(
                nodeName,
                {
                  messages: threadStore,
                  data,
                  ctx: execCtx,
                  isResume,
                  run,
                },
                {
                  onNodeEnter: (id) => execCtx.stateStack.nodesTraversed.push(id),
                  statelogClient: execCtx.rootLogWithSpans,
                  finalValueInAgentEnd: true,
                },
              ),
          );

          await throwIfNodeResultAborted(result, execCtx, { endsRun: true });

          const returnObject = createReturnObject({
            result,
            globals: execCtx.globals,
          });

          if (hasInterrupts(returnObject.data)) {
            // Interrupt(s): attach runId and pause (no footer)
            if (execCtx.runId) {
              // eslint-disable-next-line max-depth -- attaching runId to each interrupt
              for (const intr of returnObject.data) {
                intr.runId = execCtx.runId;
              }
            }
            await execCtx.pauseTraceWriter();
          } else {
            // Final result: emit footer and close
            execCtx.rootLog.agentEnd({
              entryNode: nodeName,
              result: returnObject.data,
              timeTaken: performance.now() - agentStartTime,
              tokenStats: tokenStatsOf(execCtx.invocationUsage.snapshot()),
            });
            await fireAgentEnd(execCtx, nodeName, returnObject, threadStore, lineage);
            await execCtx.closeTraceWriter();
          }
          return { status: "returned" as const, value: returnObject };
        } catch (e) {
          if (e instanceof PauseSignal) {
            return { status: "returned" as const, value: await pausedReturnObject(execCtx, e) };
          }
          if (e instanceof RestoreSignal) {
            nodeName = applyRestoreSignal(execCtx, e);
            data = {};
            isResume = true;
            // Reset ThreadStore for the restored execution
            threadStore = ThreadStore.withDefaultActive(execCtx.rootLog);
            continue;
          }
          throw e;
        }
      }
    });
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    execCtx.rootLog.error({
      errorType: "runtimeError",
      message: errorMessage,
    });
    // Whatever was spent before the crash, so cost dashboards still attribute
    // partial spend to failed runs.
    execCtx.rootLog.agentEnd({
      entryNode: nodeName,
      timeTaken: performance.now() - agentStartTime,
      tokenStats: tokenStatsOf(execCtx.invocationUsage.snapshot()),
    });
    outcome = { status: "threw", error };
  } finally {
    // Guarded: a setup failure before the span was opened leaves it undefined.
    if (agentRunSpanId !== undefined) {
      execCtx.rootLogWithSpans.endSpan(agentRunSpanId); // end agentRun span
    }
  }
  return finishServedInvocation(execCtx, outcome, () => finalizeExecCtx(execCtx));
}

/** Public entry point — returns the RunNodeResult with its usage snapshot
 *  attached, or throws the identical original error. An attached debugger
 *  answers the leg's debug stops here, after the leg has finished, so the
 *  caller never sees one (`settleStops`). */
export async function runNode(args: RunNodeArgs): Promise<RunNodeResult<any>> {
  // Here and not in runNodeCore, so a serve, which runs many invocations
  // in one process, never registers.
  registerAttach({
    ctx: args.ctx,
    nodeName: args.nodeName,
    host: args.invocation?.host ?? args.ctx.host,
    functions: attachFunctionsFor(args.ctx),
  });
  return unwrapWithUsage(await settledNode(args));
}

/** Serve-only entry point: hands the outcome (RunNodeResult/error + usage
 *  snapshot) to the serve adapter instead of unwrapping it. */
export async function runNodeForServe(
  args: RunNodeArgs,
): Promise<ServedInvocationOutcome<RunNodeCoreResult<any>>> {
  return settledNode(args);
}

/** The node's outcome with its debug stops settled. `runNodeCore` fires
 *  `onAgentEnd` when its own leg ends with a value; when the debugger ran
 *  the leg that ended, that leg fires it (`agentEnd` in the leg options,
 *  see `fireAgentEnd`), so attaching a debugger does not change what the
 *  caller sees. */
async function settledNode(
  args: RunNodeArgs,
): Promise<ServedInvocationOutcome<RunNodeCoreResult<any>>> {
  return settleStops(args.ctx, await runNodeCore(args), legOf(args));
}

function legOf(args: RunNodeArgs): LegOptions {
  return {
    invocation: args.invocation,
    callbacks: args.callbacks,
    abortSignal: args.abortSignal,
    pauseSignal: args.pauseSignal,
    agentEnd: true,
  };
}
