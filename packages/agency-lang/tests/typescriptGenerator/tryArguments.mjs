import { z } from "agency-lang/zod";
import type { Run as __Run, GraphState, Interrupt, InterruptResponse, Checkpoint, PausedCheckpoint, LLMClient, InvocationOptions, ResumeOverrides, CheckpointEdit, StopAt, PatchResult, SimpleMachine, RunNodeResult } from "agency-lang/runtime";
import {
  goToNode, color, nanoid, smoltalk,
  RuntimeContext, MessageThread, ThreadStore, Runner,
  setupNode, setupFunction, claimFrameForScope, runNode, runPrompt, callHook,
  checkpointFor as __checkpoint_impl, getCheckpointFor as __getCheckpoint_impl, restoreFor as __restore_impl, _runFor as __runtime_run_impl,
  __codeLiteral,
  interrupt, isInterrupt, hasInterrupts, reportUnhandledInterrupts, resolveCliInterrupts, reportBudgetExceededAndExit, flushPendingStatelogPosts, isDebugger, isRejected, isApproved, interruptWithHandlers, debugStep,
  isPaused,
  respondToInterrupts as _respondToInterrupts,
  respondToInterruptsForServe as _respondToInterruptsForServe,
  resumeFromCheckpoint as _resumeFromCheckpoint,
  resumeCliFromCheckpoint as _resumeCliFromCheckpoint,
  rewindFrom as _rewindFrom,
  patchCheckpoint as _patchCheckpoint,
  runExportedFunction as _runExportedFunction,
  runExportedFunctionForServe as _runExportedFunctionForServe,
  runNodeForServe as _runNodeForServe,
  RestoreSignal,
  RunControlSignal,
  AgencyAbort,
  AbortedResult,
  isAborted,
  deepClone as __deepClone,
  deepFreeze as __deepFreeze,
  __UNINIT_STATIC, __readStatic,
  __registerStaticInit, __registerGlobalsInit, __registerCallbacksInit, __awaitStaticInit, __awaitGlobalsInit, __registerAlwaysScope, __enterCallable,
  registerModuleFingerprint as __registerModuleFingerprint,
  head, tail, empty,
  success, failure, runtimeFailure, isSuccess, isFailure, stampFailureBoundary, markDestructiveWork, __pipeBind, __tryCall, __catchResult, __eq, __nn, __requireLength, __asyncDone, __asyncFinished,
  Schema, __validateType, __invalidArgument, __validateChain, __validateChainRecursive, __withUseSiteValidators, __coarseTypeTest, __checkParams, __schemaCheck, __descriptorCheck, __paramSchema, __takeArgOverrides, __rebindParameters, __releaseRebind,
  AgencyFunction as __AgencyFunction, UNSET as __UNSET,
  __call, __callMethod, withRun as __withRun, withChildRun as __withChildRun, detachedRun as __detachedRun, runInBootstrapFrame as __runInBootstrapFrame,
  functionRefReviver as __functionRefReviver,
  createLogger as __createLogger,
  defaultHost as __defaultHost,
  path, os,
  runCliEntry,
} from "agency-lang/runtime";

// The host is the platform: a Node process here, a browser elsewhere. The
// default host of the platform this module was bundled for; a run can carry
// its own through InvocationOptions.
const __host = __defaultHost();
const __dirname = __host.system.moduleDir(import.meta.url);
const __sourceFile = null;

const __globalCtx = new RuntimeContext({
  statelogConfig: {
    host: "",
    apiKey: __host.settings.read("STATELOG_API_KEY") || "",
    projectId: "",
    debugMode: false,
    observability: false
  },
  smoltalkDefaults: {
    apiKey: {
      openAi: __host.settings.read("OPENAI_API_KEY") || "",
      google: __host.settings.read("GEMINI_API_KEY") || "",
      anthropic: __host.settings.read("ANTHROPIC_API_KEY") || "",
      openRouter: __host.settings.read("OPENROUTER_API_KEY") || "",
      deepInfra: __host.settings.read("DEEPINFRA_API_KEY") || "",
      liteLlm: __host.settings.read("LITELLM_API_KEY") || "",
      openAiCompat: __host.settings.read("OPENAI_COMPAT_API_KEY") || "",
      groq: __host.settings.read("GROQ_API_KEY") || "",
      typesafe: __host.settings.read("TYPESAFE_API_KEY") || ""
    },
    baseUrl: {
      liteLlm: __host.settings.read("LITELLM_BASE_URL") || "",
      openAiCompat: __host.settings.read("OPENAI_COMPAT_BASE_URL") || ""
    },
    model: "gpt-6-luna",
    logLevel: "warn",
    provider: "openai-responses"
  },
  dirname: __dirname,
  host: __host,
  logLevel: "info",
  traceConfig: {
    program: "tryArguments.agency"
  }
});
const graph: SimpleMachine<unknown> = __globalCtx.graph;

// Handler result builtins and interrupt response constructors (unified types)
export function approve(value?: any) { return { type: "approve" as const, value }; }
export function reject(reason?: string) { return { type: "reject" as const, value: reason }; }
function propagate() { return { type: "propagate" as const }; }
function pass() { return { type: "pass" as const }; }

// Interrupt and rewind re-exports bound to this module's context
export { interrupt, isInterrupt, hasInterrupts, isPaused, isDebugger };
// A resume takes `callbacks` where a node call does. A checkpoint cannot hold
// functions, so a caller passes them again on every resume.
type __ResumeCallbacks = Parameters<typeof _respondToInterrupts>[0]["callbacks"];
type __ResumeOptions = { overrides?: Record<string, unknown>; edits?: CheckpointEdit[]; at?: StopAt; metadata?: Record<string, any>; callbacks?: __ResumeCallbacks; abortSignal?: AbortSignal; pauseSignal?: AbortSignal; invocation?: InvocationOptions };
export const respondToInterrupts = (interrupts: Interrupt[], responses: InterruptResponse[], opts?: __ResumeOptions) => _respondToInterrupts({ ctx: __globalCtx, interrupts, responses, overrides: opts?.overrides, edits: opts?.edits, at: opts?.at, metadata: opts?.metadata, callbacks: opts?.callbacks, abortSignal: opts?.abortSignal, pauseSignal: opts?.pauseSignal, invocation: opts?.invocation });
type __ResumeFromCheckpointOptions = { edits?: CheckpointEdit[]; metadata?: Record<string, any>; callbacks?: __ResumeCallbacks; abortSignal?: AbortSignal; pauseSignal?: AbortSignal; invocation?: InvocationOptions };
export const resumeFromCheckpoint = (paused: PausedCheckpoint, opts?: __ResumeFromCheckpointOptions) => _resumeFromCheckpoint({ ctx: __globalCtx, paused, edits: opts?.edits, metadata: opts?.metadata, callbacks: opts?.callbacks, abortSignal: opts?.abortSignal, pauseSignal: opts?.pauseSignal, invocation: opts?.invocation });
type __RewindOptions = { edits?: CheckpointEdit[]; at?: StopAt; metadata?: Record<string, any>; callbacks?: __ResumeCallbacks; invocation?: InvocationOptions; abortSignal?: AbortSignal; pauseSignal?: AbortSignal };
export const rewindFrom = (checkpoint: Checkpoint, overrides: Record<string, unknown>, opts?: __RewindOptions) => _rewindFrom({ ctx: __globalCtx, checkpoint, overrides, edits: opts?.edits, at: opts?.at, metadata: opts?.metadata, callbacks: opts?.callbacks, invocation: opts?.invocation, abortSignal: opts?.abortSignal, pauseSignal: opts?.pauseSignal });
const __resumeFromCheckpoint = (checkpoint: Checkpoint, overrides?: ResumeOverrides, edits?: CheckpointEdit[]) => _resumeCliFromCheckpoint({ ctx: __globalCtx, checkpoint, overrides, edits });
/** A copy of `checkpoint` with `edits` applied, validated, and re-signed, or every reason one was refused. */
export const patchCheckpoint = (checkpoint: Checkpoint, edits: CheckpointEdit[]): PatchResult => _patchCheckpoint(checkpoint, edits, __globalCtx.host.settings);

// Invoke an exported function in a node-grade execution frame. Used by
// `agency serve` to call a function from an HTTP/MCP request — outside any
// Agency execution frame, which generated function bodies otherwise require.
export const __invokeFunction = (fn: any, namedArgs: Record<string, unknown>) => _runExportedFunction({ ctx: __globalCtx, fn, namedArgs, initializeGlobals: __initializeGlobals });

// Serve-only invokers: identical execution to the entries above, but they hand
// back a ServedInvocationOutcome (value/error + per-invocation usage snapshot)
// so the serve adapters can report authoritative cost. `discoverExports`
// requires all three; a bundle without them must be recompiled.
export const __invokeFunctionForServe = (fn: any, namedArgs: Record<string, unknown>, invocation?: InvocationOptions) => _runExportedFunctionForServe({ ctx: __globalCtx, fn, namedArgs, invocation, initializeGlobals: __initializeGlobals });
export const __invokeNodeForServe = (nodeName: string, data: Record<string, any>, invocation?: InvocationOptions) => _runNodeForServe({ ctx: __globalCtx, nodeName, data, invocation, initializeGlobals: __initializeGlobals });
type ServeResumeOptions = { overrides?: Record<string, unknown>; edits?: CheckpointEdit[]; at?: StopAt; metadata?: Record<string, any>; invocation?: InvocationOptions; abortSignal?: AbortSignal; pauseSignal?: AbortSignal };
export const __respondToInterruptsForServe = (interrupts: Interrupt[], responses: InterruptResponse[], opts?: ServeResumeOptions) => _respondToInterruptsForServe({ ctx: __globalCtx, interrupts, responses, overrides: opts?.overrides, edits: opts?.edits, at: opts?.at, metadata: opts?.metadata, invocation: opts?.invocation, abortSignal: opts?.abortSignal, pauseSignal: opts?.pauseSignal });

export const __setDebugger = (dbg: any) => { __globalCtx.debuggerState = dbg; };
export const __getDebugger = () => __globalCtx.debuggerState;
// Reconfigure the trace file path at runtime. Mutates the module-level
// traceConfig; the next call to runNode (mod.main / mod.someNode) will
// truncate the file and per-execCtx writers will append to it for the
// duration of that run. NOTE: traceFile is process-wide and cannot be
// used safely with concurrent runs of the same agent — for production
// concurrency, use traceDir instead (each run gets its own
// {traceDir}/{runId}.agencytrace).
export const __setTraceFile = (filePath: string) => {
  __globalCtx.traceConfig.traceFile = filePath;
};
export const __setLLMClient = (client: LLMClient) => { __globalCtx.setLLMClient(client); };
export const __getCheckpoints = () => __globalCtx.checkpoints;

// Share a single registry object across every compiled module. With
// composite "module:name" keys, all modules' helpers — plus
// runtime-created blocks registered by `AgencyFunction.create` while
// a function is executing — stay reachable from `FunctionRefReviver`
// no matter which module touched the registry last.
export const __toolRegistry: Record<string, any> = (__functionRefReviver.registry ??= {} as any);

function __registerTool(value: unknown, _aliasName?: string) {
  // Composite "module:name" key keyed off the function's *own*
  // identity, not the importing module's local alias — so different
  // modules that import the same function don't shadow each other in
  // the shared global registry that `FunctionRefReviver` reads from.
  // `_aliasName` is kept in the signature for backwards compatibility
  // with already-compiled callers that pass it.
  if (__AgencyFunction.isAgencyFunction(value)) {
    __toolRegistry[`${value.module}:${value.name}`] = value;
  }
}

// Wrap stateful runtime functions as AgencyFunction instances. Each `_impl`
// takes the run first, as every AgencyFunction body does.
const checkpoint = __AgencyFunction.create({ name: "checkpoint", module: "__runtime", fn: __checkpoint_impl, params: [], toolDefinition: null }, __toolRegistry);
const getCheckpoint = __AgencyFunction.create({ name: "getCheckpoint", module: "__runtime", fn: __getCheckpoint_impl, params: [{ name: "checkpointId", hasDefault: false, defaultValue: undefined, variadic: false }], toolDefinition: null }, __toolRegistry);
const restore = __AgencyFunction.create({ name: "restore", module: "__runtime", fn: __restore_impl, params: [{ name: "checkpointIdOrCheckpoint", hasDefault: false, defaultValue: undefined, variadic: false }, { name: "options", hasDefault: false, defaultValue: undefined, variadic: false }], toolDefinition: null }, __toolRegistry);
const _run = __AgencyFunction.create({ name: "_run", module: "__runtime", fn: __runtime_run_impl, params: [{ name: "compiled", hasDefault: false, defaultValue: undefined, variadic: false }, { name: "node", hasDefault: false, defaultValue: undefined, variadic: false }, { name: "args", hasDefault: false, defaultValue: undefined, variadic: false }, { name: "wallClock", hasDefault: false, defaultValue: undefined, variadic: false }, { name: "memory", hasDefault: false, defaultValue: undefined, variadic: false }, { name: "ipcPayload", hasDefault: false, defaultValue: undefined, variadic: false }, { name: "stdout", hasDefault: false, defaultValue: undefined, variadic: false }, { name: "configOverrides", hasDefault: false, defaultValue: undefined, variadic: false }, { name: "cwd", hasDefault: false, defaultValue: undefined, variadic: false }, { name: "maxDepth", hasDefault: false, defaultValue: undefined, variadic: false }], toolDefinition: null }, __toolRegistry);

function setLLMClient(client: LLMClient) {
  __globalCtx.setLLMClient(client);
}


function registerTools(tools: any[]) {
  for (const tool of tools) {
    if (__AgencyFunction.isAgencyFunction(tool)) {
      __toolRegistry[`${tool.module}:${tool.name}`] = tool;
    }
  }
}

async function __initializeGlobals(__run) {
  const __ctx = __run.ctx;
  if (__ctx.globals.isInitialized("tryArguments.agency")) {
    return;
  }
  __ctx.globals.markInitialized("tryArguments.agency")
}
__registerGlobalsInit("tryArguments.agency", __initializeGlobals);
async function __registerTopLevelCallbacks(__run) {
  const __ctx = __run.ctx;
}
__registerCallbacksInit("tryArguments.agency", __registerTopLevelCallbacks);
__functionRefReviver.registry = __toolRegistry;
async function __titleFor_impl(__run: __Run, topic: string) {
  const __setupData = setupFunction(__run);
  const __stack = __setupData.stack;
const __step = __setupData.step;
const __self = __setupData.self;
const __activation = __self;
const __ctx = __run.ctx;
let __forked;
let __functionCompleted = false;
  claimFrameForScope(__stack, "titleFor", "tryArguments.agency", __run.log);
  if (!__run.globals.isInitialized("tryArguments.agency")) {
    await __initializeGlobals(__run)
  }
  let __funcStartTime: number = performance.now();
  __stack.args["topic"] = topic;
  const __overridden = __takeArgOverrides(__ctx, __stack, ["topic"]);
  if (__overridden !== undefined) {
    topic = __stack.args["topic"];
  }
  const runner = new Runner(__ctx, __stack, { state: __stack, moduleId: "tryArguments.agency", scopeName: "titleFor", stack: __run.stack, threads: __setupData.threads });
  try {
    await __withChildRun(__run, {
      ctx: __ctx,
      stack: __setupData.stateStack,
      threads: __setupData.threads
    }, "its body", async (__run) => {
      await runner.hook(0, __run, async (__run) => {
__activation.__destructiveRan = __activation.__destructiveRan ?? false;
await callHook(__run, {
          name: "onFunctionStart",
          data: {
            functionName: "titleFor",
            args: {
              topic: topic
            },
            moduleId: "tryArguments.agency"
          }
        })
      });
      await runner.step(1, __run, async (runner, __run) => {
__functionCompleted = true;
runner.halt(`About ${__stack.args.topic}`)
return;
      });
    })
    if (runner.halted) {
      if (isFailure(runner.haltResult)) {
        stampFailureBoundary(runner.haltResult, __activation.__destructiveRan ?? false)
      }
      return runner.haltResult;
    }
  } catch (__error) {
    if (__error instanceof RunControlSignal) {
  throw __error;
}
// All aborts — cancellations (Esc / abort) AND guard trips — are now a single
// AgencyAbort carrying an AbortCause, and must propagate untouched. The owning
// guard's `try` converts its own guardTrip; every other abort unwinds. One
// rung replaces the old GuardExceededError + isAbortError ladder. Converting
// any abort to a Failure here would (a) hide a guard trip so the block appears
// to succeed over budget, and (b) let a cancel limp onward / surface as a
// logged ERROR the REPL can't recognize. See lib/runtime/errors.ts (§5).
if (__error instanceof AgencyAbort) {
  // An abort stopped this function. It does not throw past its own frame:
  // it RETURNS an AbortedResult — a marker plus this frame's saved draft,
  // if it saved one. The caller's post-call check spots the marker and
  // stops too, so the abort travels up the stack as a plain value, the
  // same way interrupts do. See lib/runtime/abortedResult.ts.
  return AbortedResult.fromError(__run.log, __error, __stack, "titleFor");
}
// Surface the underlying exception via logger + statelog before
// converting to a Failure. Without this, a caller that doesn't
// inspect the result (the common case for void side-effect calls)
// silently loses the error — a debugging nightmare. See the
// recordAlwaysScoped bug debugged in
// https://ampcode.com/threads/T-019e7a3a-edfa-74d6-917a-255c31bf8491.
{
  const __errMsg = __error instanceof Error ? __error.message : String(__error);
  const __errStack = __error instanceof Error && __error.stack ? __error.stack : "";
  const __log = __createLogger(__ctx.logLevel);
  __log.error("Function " + "titleFor" + " threw an exception (converted to Failure): " + __errMsg);
  if (__errStack) __log.error(__errStack);
  __run.log?.error?.({
    errorType: "runtimeError",
    message: __errMsg,
    functionName: "titleFor",
  });
}
return runtimeFailure(__error, {
  checkpoint: __run.ctx.getResultCheckpoint(),
  destructiveRan: __activation.__destructiveRan,
  functionName: "titleFor",
  args: __stack.args,
});

  } finally {
    __run.stack.release(__stack)
    if (__functionCompleted) {
      await callHook(__run, {
        name: "onFunctionEnd",
        data: {
          functionName: "titleFor",
          timeTaken: performance.now() - __funcStartTime
        }
      })
    }
  }
}
export const titleFor = __AgencyFunction.create({
  name: "titleFor",
  module: "tryArguments.agency",
  sourceFile: __sourceFile,
  fn: __titleFor_impl,
  params: [{
    name: "topic",
    hasDefault: false,
    defaultValue: undefined,
    variadic: false,
    isFunctionTyped: false,
    acceptsResult: false
  }],
  toolDefinition: {
    name: "titleFor",
    description: "No description provided.",
    schema: z.object({"topic": z.string(), })
  },
  exported: false
}, __toolRegistry);
async function __toolsFor_impl(__run: __Run, topic: string) {
  const __setupData = setupFunction(__run);
  const __stack = __setupData.stack;
const __step = __setupData.step;
const __self = __setupData.self;
const __activation = __self;
const __ctx = __run.ctx;
let __forked;
let __functionCompleted = false;
  claimFrameForScope(__stack, "toolsFor", "tryArguments.agency", __run.log);
  if (!__run.globals.isInitialized("tryArguments.agency")) {
    await __initializeGlobals(__run)
  }
  let __funcStartTime: number = performance.now();
  __stack.args["topic"] = topic;
  const __overridden = __takeArgOverrides(__ctx, __stack, ["topic"]);
  if (__overridden !== undefined) {
    topic = __stack.args["topic"];
  }
  const runner = new Runner(__ctx, __stack, { state: __stack, moduleId: "tryArguments.agency", scopeName: "toolsFor", stack: __run.stack, threads: __setupData.threads });
  try {
    await __withChildRun(__run, {
      ctx: __ctx,
      stack: __setupData.stateStack,
      threads: __setupData.threads
    }, "its body", async (__run) => {
      await runner.hook(0, __run, async (__run) => {
__activation.__destructiveRan = __activation.__destructiveRan ?? false;
await callHook(__run, {
          name: "onFunctionStart",
          data: {
            functionName: "toolsFor",
            args: {
              topic: topic
            },
            moduleId: "tryArguments.agency"
          }
        })
      });
      await runner.step(1, __run, async (runner, __run) => {
__functionCompleted = true;
runner.halt([])
return;
      });
    })
    if (runner.halted) {
      if (isFailure(runner.haltResult)) {
        stampFailureBoundary(runner.haltResult, __activation.__destructiveRan ?? false)
      }
      return runner.haltResult;
    }
  } catch (__error) {
    if (__error instanceof RunControlSignal) {
  throw __error;
}
// All aborts — cancellations (Esc / abort) AND guard trips — are now a single
// AgencyAbort carrying an AbortCause, and must propagate untouched. The owning
// guard's `try` converts its own guardTrip; every other abort unwinds. One
// rung replaces the old GuardExceededError + isAbortError ladder. Converting
// any abort to a Failure here would (a) hide a guard trip so the block appears
// to succeed over budget, and (b) let a cancel limp onward / surface as a
// logged ERROR the REPL can't recognize. See lib/runtime/errors.ts (§5).
if (__error instanceof AgencyAbort) {
  // An abort stopped this function. It does not throw past its own frame:
  // it RETURNS an AbortedResult — a marker plus this frame's saved draft,
  // if it saved one. The caller's post-call check spots the marker and
  // stops too, so the abort travels up the stack as a plain value, the
  // same way interrupts do. See lib/runtime/abortedResult.ts.
  return AbortedResult.fromError(__run.log, __error, __stack, "toolsFor");
}
// Surface the underlying exception via logger + statelog before
// converting to a Failure. Without this, a caller that doesn't
// inspect the result (the common case for void side-effect calls)
// silently loses the error — a debugging nightmare. See the
// recordAlwaysScoped bug debugged in
// https://ampcode.com/threads/T-019e7a3a-edfa-74d6-917a-255c31bf8491.
{
  const __errMsg = __error instanceof Error ? __error.message : String(__error);
  const __errStack = __error instanceof Error && __error.stack ? __error.stack : "";
  const __log = __createLogger(__ctx.logLevel);
  __log.error("Function " + "toolsFor" + " threw an exception (converted to Failure): " + __errMsg);
  if (__errStack) __log.error(__errStack);
  __run.log?.error?.({
    errorType: "runtimeError",
    message: __errMsg,
    functionName: "toolsFor",
  });
}
return runtimeFailure(__error, {
  checkpoint: __run.ctx.getResultCheckpoint(),
  destructiveRan: __activation.__destructiveRan,
  functionName: "toolsFor",
  args: __stack.args,
});

  } finally {
    __run.stack.release(__stack)
    if (__functionCompleted) {
      await callHook(__run, {
        name: "onFunctionEnd",
        data: {
          functionName: "toolsFor",
          timeTaken: performance.now() - __funcStartTime
        }
      })
    }
  }
}
export const toolsFor = __AgencyFunction.create({
  name: "toolsFor",
  module: "tryArguments.agency",
  sourceFile: __sourceFile,
  fn: __toolsFor_impl,
  params: [{
    name: "topic",
    hasDefault: false,
    defaultValue: undefined,
    variadic: false,
    isFunctionTyped: false,
    acceptsResult: false
  }],
  toolDefinition: {
    name: "toolsFor",
    description: "No description provided.",
    schema: z.object({"topic": z.string(), })
  },
  exported: false
}, __toolRegistry);
async function __wrap_impl(__run: __Run, s: string) {
  const __setupData = setupFunction(__run);
  const __stack = __setupData.stack;
const __step = __setupData.step;
const __self = __setupData.self;
const __activation = __self;
const __ctx = __run.ctx;
let __forked;
let __functionCompleted = false;
  claimFrameForScope(__stack, "wrap", "tryArguments.agency", __run.log);
  if (!__run.globals.isInitialized("tryArguments.agency")) {
    await __initializeGlobals(__run)
  }
  let __funcStartTime: number = performance.now();
  __stack.args["s"] = s;
  const __overridden = __takeArgOverrides(__ctx, __stack, ["s"]);
  if (__overridden !== undefined) {
    s = __stack.args["s"];
  }
  const runner = new Runner(__ctx, __stack, { state: __stack, moduleId: "tryArguments.agency", scopeName: "wrap", stack: __run.stack, threads: __setupData.threads });
  try {
    await __withChildRun(__run, {
      ctx: __ctx,
      stack: __setupData.stateStack,
      threads: __setupData.threads
    }, "its body", async (__run) => {
      await runner.hook(0, __run, async (__run) => {
__activation.__destructiveRan = __activation.__destructiveRan ?? false;
await callHook(__run, {
          name: "onFunctionStart",
          data: {
            functionName: "wrap",
            args: {
              s: s
            },
            moduleId: "tryArguments.agency"
          }
        })
      });
      await runner.step(1, __run, async (runner, __run) => {
__functionCompleted = true;
runner.halt(`[${__stack.args.s}]`)
return;
      });
    })
    if (runner.halted) {
      if (isFailure(runner.haltResult)) {
        stampFailureBoundary(runner.haltResult, __activation.__destructiveRan ?? false)
      }
      return runner.haltResult;
    }
  } catch (__error) {
    if (__error instanceof RunControlSignal) {
  throw __error;
}
// All aborts — cancellations (Esc / abort) AND guard trips — are now a single
// AgencyAbort carrying an AbortCause, and must propagate untouched. The owning
// guard's `try` converts its own guardTrip; every other abort unwinds. One
// rung replaces the old GuardExceededError + isAbortError ladder. Converting
// any abort to a Failure here would (a) hide a guard trip so the block appears
// to succeed over budget, and (b) let a cancel limp onward / surface as a
// logged ERROR the REPL can't recognize. See lib/runtime/errors.ts (§5).
if (__error instanceof AgencyAbort) {
  // An abort stopped this function. It does not throw past its own frame:
  // it RETURNS an AbortedResult — a marker plus this frame's saved draft,
  // if it saved one. The caller's post-call check spots the marker and
  // stops too, so the abort travels up the stack as a plain value, the
  // same way interrupts do. See lib/runtime/abortedResult.ts.
  return AbortedResult.fromError(__run.log, __error, __stack, "wrap");
}
// Surface the underlying exception via logger + statelog before
// converting to a Failure. Without this, a caller that doesn't
// inspect the result (the common case for void side-effect calls)
// silently loses the error — a debugging nightmare. See the
// recordAlwaysScoped bug debugged in
// https://ampcode.com/threads/T-019e7a3a-edfa-74d6-917a-255c31bf8491.
{
  const __errMsg = __error instanceof Error ? __error.message : String(__error);
  const __errStack = __error instanceof Error && __error.stack ? __error.stack : "";
  const __log = __createLogger(__ctx.logLevel);
  __log.error("Function " + "wrap" + " threw an exception (converted to Failure): " + __errMsg);
  if (__errStack) __log.error(__errStack);
  __run.log?.error?.({
    errorType: "runtimeError",
    message: __errMsg,
    functionName: "wrap",
  });
}
return runtimeFailure(__error, {
  checkpoint: __run.ctx.getResultCheckpoint(),
  destructiveRan: __activation.__destructiveRan,
  functionName: "wrap",
  args: __stack.args,
});

  } finally {
    __run.stack.release(__stack)
    if (__functionCompleted) {
      await callHook(__run, {
        name: "onFunctionEnd",
        data: {
          functionName: "wrap",
          timeTaken: performance.now() - __funcStartTime
        }
      })
    }
  }
}
export const wrap = __AgencyFunction.create({
  name: "wrap",
  module: "tryArguments.agency",
  sourceFile: __sourceFile,
  fn: __wrap_impl,
  params: [{
    name: "s",
    hasDefault: false,
    defaultValue: undefined,
    variadic: false,
    isFunctionTyped: false,
    acceptsResult: false
  }],
  toolDefinition: {
    name: "wrap",
    description: "No description provided.",
    schema: z.object({"s": z.string(), })
  },
  exported: false
}, __toolRegistry);
async function __add_impl(__run: __Run, a: number, b: number) {
  const __setupData = setupFunction(__run);
  const __stack = __setupData.stack;
const __step = __setupData.step;
const __self = __setupData.self;
const __activation = __self;
const __ctx = __run.ctx;
let __forked;
let __functionCompleted = false;
  claimFrameForScope(__stack, "add", "tryArguments.agency", __run.log);
  if (!__run.globals.isInitialized("tryArguments.agency")) {
    await __initializeGlobals(__run)
  }
  let __funcStartTime: number = performance.now();
  __stack.args["a"] = a;
  __stack.args["b"] = b;
  const __overridden = __takeArgOverrides(__ctx, __stack, ["a", "b"]);
  if (__overridden !== undefined) {
    a = __stack.args["a"];
    b = __stack.args["b"];
  }
  const runner = new Runner(__ctx, __stack, { state: __stack, moduleId: "tryArguments.agency", scopeName: "add", stack: __run.stack, threads: __setupData.threads });
  try {
    await __withChildRun(__run, {
      ctx: __ctx,
      stack: __setupData.stateStack,
      threads: __setupData.threads
    }, "its body", async (__run) => {
      await runner.hook(0, __run, async (__run) => {
__activation.__destructiveRan = __activation.__destructiveRan ?? false;
await callHook(__run, {
          name: "onFunctionStart",
          data: {
            functionName: "add",
            args: {
              a: a,
              b: b
            },
            moduleId: "tryArguments.agency"
          }
        })
      });
      await runner.step(1, __run, async (runner, __run) => {
__functionCompleted = true;
runner.halt(__stack.args.a + __stack.args.b)
return;
      });
    })
    if (runner.halted) {
      if (isFailure(runner.haltResult)) {
        stampFailureBoundary(runner.haltResult, __activation.__destructiveRan ?? false)
      }
      return runner.haltResult;
    }
  } catch (__error) {
    if (__error instanceof RunControlSignal) {
  throw __error;
}
// All aborts — cancellations (Esc / abort) AND guard trips — are now a single
// AgencyAbort carrying an AbortCause, and must propagate untouched. The owning
// guard's `try` converts its own guardTrip; every other abort unwinds. One
// rung replaces the old GuardExceededError + isAbortError ladder. Converting
// any abort to a Failure here would (a) hide a guard trip so the block appears
// to succeed over budget, and (b) let a cancel limp onward / surface as a
// logged ERROR the REPL can't recognize. See lib/runtime/errors.ts (§5).
if (__error instanceof AgencyAbort) {
  // An abort stopped this function. It does not throw past its own frame:
  // it RETURNS an AbortedResult — a marker plus this frame's saved draft,
  // if it saved one. The caller's post-call check spots the marker and
  // stops too, so the abort travels up the stack as a plain value, the
  // same way interrupts do. See lib/runtime/abortedResult.ts.
  return AbortedResult.fromError(__run.log, __error, __stack, "add");
}
// Surface the underlying exception via logger + statelog before
// converting to a Failure. Without this, a caller that doesn't
// inspect the result (the common case for void side-effect calls)
// silently loses the error — a debugging nightmare. See the
// recordAlwaysScoped bug debugged in
// https://ampcode.com/threads/T-019e7a3a-edfa-74d6-917a-255c31bf8491.
{
  const __errMsg = __error instanceof Error ? __error.message : String(__error);
  const __errStack = __error instanceof Error && __error.stack ? __error.stack : "";
  const __log = __createLogger(__ctx.logLevel);
  __log.error("Function " + "add" + " threw an exception (converted to Failure): " + __errMsg);
  if (__errStack) __log.error(__errStack);
  __run.log?.error?.({
    errorType: "runtimeError",
    message: __errMsg,
    functionName: "add",
  });
}
return runtimeFailure(__error, {
  checkpoint: __run.ctx.getResultCheckpoint(),
  destructiveRan: __activation.__destructiveRan,
  functionName: "add",
  args: __stack.args,
});

  } finally {
    __run.stack.release(__stack)
    if (__functionCompleted) {
      await callHook(__run, {
        name: "onFunctionEnd",
        data: {
          functionName: "add",
          timeTaken: performance.now() - __funcStartTime
        }
      })
    }
  }
}
export const add = __AgencyFunction.create({
  name: "add",
  module: "tryArguments.agency",
  sourceFile: __sourceFile,
  fn: __add_impl,
  params: [{
    name: "a",
    hasDefault: false,
    defaultValue: undefined,
    variadic: false,
    isFunctionTyped: false,
    acceptsResult: false
  }, {
    name: "b",
    hasDefault: false,
    defaultValue: undefined,
    variadic: false,
    isFunctionTyped: false,
    acceptsResult: false
  }],
  toolDefinition: {
    name: "add",
    description: "No description provided.",
    schema: z.object({"a": z.number(), "b": z.number(), })
  },
  exported: false
}, __toolRegistry);
async function __one_impl(__run: __Run) {
  const __setupData = setupFunction(__run);
  const __stack = __setupData.stack;
const __step = __setupData.step;
const __self = __setupData.self;
const __activation = __self;
const __ctx = __run.ctx;
let __forked;
let __functionCompleted = false;
  claimFrameForScope(__stack, "one", "tryArguments.agency", __run.log);
  if (!__run.globals.isInitialized("tryArguments.agency")) {
    await __initializeGlobals(__run)
  }
  let __funcStartTime: number = performance.now();
  __takeArgOverrides(__ctx, __stack, [])
  const runner = new Runner(__ctx, __stack, { state: __stack, moduleId: "tryArguments.agency", scopeName: "one", stack: __run.stack, threads: __setupData.threads });
  try {
    await __withChildRun(__run, {
      ctx: __ctx,
      stack: __setupData.stateStack,
      threads: __setupData.threads
    }, "its body", async (__run) => {
      await runner.hook(0, __run, async (__run) => {
__activation.__destructiveRan = __activation.__destructiveRan ?? false;
await callHook(__run, {
          name: "onFunctionStart",
          data: {
            functionName: "one",
            args: {},
            moduleId: "tryArguments.agency"
          }
        })
      });
      await runner.step(1, __run, async (runner, __run) => {
__functionCompleted = true;
runner.halt(1)
return;
      });
    })
    if (runner.halted) {
      if (isFailure(runner.haltResult)) {
        stampFailureBoundary(runner.haltResult, __activation.__destructiveRan ?? false)
      }
      return runner.haltResult;
    }
  } catch (__error) {
    if (__error instanceof RunControlSignal) {
  throw __error;
}
// All aborts — cancellations (Esc / abort) AND guard trips — are now a single
// AgencyAbort carrying an AbortCause, and must propagate untouched. The owning
// guard's `try` converts its own guardTrip; every other abort unwinds. One
// rung replaces the old GuardExceededError + isAbortError ladder. Converting
// any abort to a Failure here would (a) hide a guard trip so the block appears
// to succeed over budget, and (b) let a cancel limp onward / surface as a
// logged ERROR the REPL can't recognize. See lib/runtime/errors.ts (§5).
if (__error instanceof AgencyAbort) {
  // An abort stopped this function. It does not throw past its own frame:
  // it RETURNS an AbortedResult — a marker plus this frame's saved draft,
  // if it saved one. The caller's post-call check spots the marker and
  // stops too, so the abort travels up the stack as a plain value, the
  // same way interrupts do. See lib/runtime/abortedResult.ts.
  return AbortedResult.fromError(__run.log, __error, __stack, "one");
}
// Surface the underlying exception via logger + statelog before
// converting to a Failure. Without this, a caller that doesn't
// inspect the result (the common case for void side-effect calls)
// silently loses the error — a debugging nightmare. See the
// recordAlwaysScoped bug debugged in
// https://ampcode.com/threads/T-019e7a3a-edfa-74d6-917a-255c31bf8491.
{
  const __errMsg = __error instanceof Error ? __error.message : String(__error);
  const __errStack = __error instanceof Error && __error.stack ? __error.stack : "";
  const __log = __createLogger(__ctx.logLevel);
  __log.error("Function " + "one" + " threw an exception (converted to Failure): " + __errMsg);
  if (__errStack) __log.error(__errStack);
  __run.log?.error?.({
    errorType: "runtimeError",
    message: __errMsg,
    functionName: "one",
  });
}
return runtimeFailure(__error, {
  checkpoint: __run.ctx.getResultCheckpoint(),
  destructiveRan: __activation.__destructiveRan,
  functionName: "one",
  args: __stack.args,
});

  } finally {
    __run.stack.release(__stack)
    if (__functionCompleted) {
      await callHook(__run, {
        name: "onFunctionEnd",
        data: {
          functionName: "one",
          timeTaken: performance.now() - __funcStartTime
        }
      })
    }
  }
}
export const one = __AgencyFunction.create({
  name: "one",
  module: "tryArguments.agency",
  sourceFile: __sourceFile,
  fn: __one_impl,
  params: [],
  toolDefinition: {
    name: "one",
    description: "No description provided.",
    schema: z.object({})
  },
  exported: false
}, __toolRegistry);
async function __two_impl(__run: __Run) {
  const __setupData = setupFunction(__run);
  const __stack = __setupData.stack;
const __step = __setupData.step;
const __self = __setupData.self;
const __activation = __self;
const __ctx = __run.ctx;
let __forked;
let __functionCompleted = false;
  claimFrameForScope(__stack, "two", "tryArguments.agency", __run.log);
  if (!__run.globals.isInitialized("tryArguments.agency")) {
    await __initializeGlobals(__run)
  }
  let __funcStartTime: number = performance.now();
  __takeArgOverrides(__ctx, __stack, [])
  const runner = new Runner(__ctx, __stack, { state: __stack, moduleId: "tryArguments.agency", scopeName: "two", stack: __run.stack, threads: __setupData.threads });
  try {
    await __withChildRun(__run, {
      ctx: __ctx,
      stack: __setupData.stateStack,
      threads: __setupData.threads
    }, "its body", async (__run) => {
      await runner.hook(0, __run, async (__run) => {
__activation.__destructiveRan = __activation.__destructiveRan ?? false;
await callHook(__run, {
          name: "onFunctionStart",
          data: {
            functionName: "two",
            args: {},
            moduleId: "tryArguments.agency"
          }
        })
      });
      await runner.step(1, __run, async (runner, __run) => {
__functionCompleted = true;
runner.halt(2)
return;
      });
    })
    if (runner.halted) {
      if (isFailure(runner.haltResult)) {
        stampFailureBoundary(runner.haltResult, __activation.__destructiveRan ?? false)
      }
      return runner.haltResult;
    }
  } catch (__error) {
    if (__error instanceof RunControlSignal) {
  throw __error;
}
// All aborts — cancellations (Esc / abort) AND guard trips — are now a single
// AgencyAbort carrying an AbortCause, and must propagate untouched. The owning
// guard's `try` converts its own guardTrip; every other abort unwinds. One
// rung replaces the old GuardExceededError + isAbortError ladder. Converting
// any abort to a Failure here would (a) hide a guard trip so the block appears
// to succeed over budget, and (b) let a cancel limp onward / surface as a
// logged ERROR the REPL can't recognize. See lib/runtime/errors.ts (§5).
if (__error instanceof AgencyAbort) {
  // An abort stopped this function. It does not throw past its own frame:
  // it RETURNS an AbortedResult — a marker plus this frame's saved draft,
  // if it saved one. The caller's post-call check spots the marker and
  // stops too, so the abort travels up the stack as a plain value, the
  // same way interrupts do. See lib/runtime/abortedResult.ts.
  return AbortedResult.fromError(__run.log, __error, __stack, "two");
}
// Surface the underlying exception via logger + statelog before
// converting to a Failure. Without this, a caller that doesn't
// inspect the result (the common case for void side-effect calls)
// silently loses the error — a debugging nightmare. See the
// recordAlwaysScoped bug debugged in
// https://ampcode.com/threads/T-019e7a3a-edfa-74d6-917a-255c31bf8491.
{
  const __errMsg = __error instanceof Error ? __error.message : String(__error);
  const __errStack = __error instanceof Error && __error.stack ? __error.stack : "";
  const __log = __createLogger(__ctx.logLevel);
  __log.error("Function " + "two" + " threw an exception (converted to Failure): " + __errMsg);
  if (__errStack) __log.error(__errStack);
  __run.log?.error?.({
    errorType: "runtimeError",
    message: __errMsg,
    functionName: "two",
  });
}
return runtimeFailure(__error, {
  checkpoint: __run.ctx.getResultCheckpoint(),
  destructiveRan: __activation.__destructiveRan,
  functionName: "two",
  args: __stack.args,
});

  } finally {
    __run.stack.release(__stack)
    if (__functionCompleted) {
      await callHook(__run, {
        name: "onFunctionEnd",
        data: {
          functionName: "two",
          timeTaken: performance.now() - __funcStartTime
        }
      })
    }
  }
}
export const two = __AgencyFunction.create({
  name: "two",
  module: "tryArguments.agency",
  sourceFile: __sourceFile,
  fn: __two_impl,
  params: [],
  toolDefinition: {
    name: "two",
    description: "No description provided.",
    schema: z.object({})
  },
  exported: false
}, __toolRegistry);
async function __wipe_impl(__run: __Run, name: string) {
  const __setupData = setupFunction(__run);
  const __stack = __setupData.stack;
const __step = __setupData.step;
const __self = __setupData.self;
const __activation = __self;
const __ctx = __run.ctx;
let __forked;
let __functionCompleted = false;
  claimFrameForScope(__stack, "wipe", "tryArguments.agency", __run.log);
  if (!__run.globals.isInitialized("tryArguments.agency")) {
    await __initializeGlobals(__run)
  }
  let __funcStartTime: number = performance.now();
  __stack.args["name"] = name;
  const __overridden = __takeArgOverrides(__ctx, __stack, ["name"]);
  if (__overridden !== undefined) {
    name = __stack.args["name"];
  }
  const runner = new Runner(__ctx, __stack, { state: __stack, moduleId: "tryArguments.agency", scopeName: "wipe", stack: __run.stack, threads: __setupData.threads });
  try {
    await __withChildRun(__run, {
      ctx: __ctx,
      stack: __setupData.stateStack,
      threads: __setupData.threads
    }, "its body", async (__run) => {
      await runner.hook(0, __run, async (__run) => {
__activation.__destructiveRan = true;
await callHook(__run, {
          name: "onFunctionStart",
          data: {
            functionName: "wipe",
            args: {
              name: name
            },
            moduleId: "tryArguments.agency"
          }
        })
      });
      await runner.step(1, __run, async (runner, __run) => {
__functionCompleted = true;
runner.halt(__stack.args.name)
return;
      });
    })
    if (runner.halted) {
      if (isFailure(runner.haltResult)) {
        stampFailureBoundary(runner.haltResult, __activation.__destructiveRan ?? false)
      }
      return runner.haltResult;
    }
  } catch (__error) {
    if (__error instanceof RunControlSignal) {
  throw __error;
}
// All aborts — cancellations (Esc / abort) AND guard trips — are now a single
// AgencyAbort carrying an AbortCause, and must propagate untouched. The owning
// guard's `try` converts its own guardTrip; every other abort unwinds. One
// rung replaces the old GuardExceededError + isAbortError ladder. Converting
// any abort to a Failure here would (a) hide a guard trip so the block appears
// to succeed over budget, and (b) let a cancel limp onward / surface as a
// logged ERROR the REPL can't recognize. See lib/runtime/errors.ts (§5).
if (__error instanceof AgencyAbort) {
  // An abort stopped this function. It does not throw past its own frame:
  // it RETURNS an AbortedResult — a marker plus this frame's saved draft,
  // if it saved one. The caller's post-call check spots the marker and
  // stops too, so the abort travels up the stack as a plain value, the
  // same way interrupts do. See lib/runtime/abortedResult.ts.
  return AbortedResult.fromError(__run.log, __error, __stack, "wipe");
}
// Surface the underlying exception via logger + statelog before
// converting to a Failure. Without this, a caller that doesn't
// inspect the result (the common case for void side-effect calls)
// silently loses the error — a debugging nightmare. See the
// recordAlwaysScoped bug debugged in
// https://ampcode.com/threads/T-019e7a3a-edfa-74d6-917a-255c31bf8491.
{
  const __errMsg = __error instanceof Error ? __error.message : String(__error);
  const __errStack = __error instanceof Error && __error.stack ? __error.stack : "";
  const __log = __createLogger(__ctx.logLevel);
  __log.error("Function " + "wipe" + " threw an exception (converted to Failure): " + __errMsg);
  if (__errStack) __log.error(__errStack);
  __run.log?.error?.({
    errorType: "runtimeError",
    message: __errMsg,
    functionName: "wipe",
  });
}
return runtimeFailure(__error, {
  checkpoint: __run.ctx.getResultCheckpoint(),
  destructiveRan: __activation.__destructiveRan,
  functionName: "wipe",
  args: __stack.args,
});

  } finally {
    __run.stack.release(__stack)
    if (__functionCompleted) {
      await callHook(__run, {
        name: "onFunctionEnd",
        data: {
          functionName: "wipe",
          timeTaken: performance.now() - __funcStartTime
        }
      })
    }
  }
}
export const wipe = __AgencyFunction.create({
  name: "wipe",
  module: "tryArguments.agency",
  sourceFile: __sourceFile,
  fn: __wipe_impl,
  params: [{
    name: "name",
    hasDefault: false,
    defaultValue: undefined,
    variadic: false,
    isFunctionTyped: false,
    acceptsResult: false
  }],
  toolDefinition: {
    name: "wipe",
    description: "No description provided.",
    schema: z.object({"name": z.string(), })
  },
  exported: false,
  markers: {
    destructive: true
  }
}, __toolRegistry);
async function __twoArguments_impl(__run: __Run) {
  const __setupData = setupFunction(__run);
  const __stack = __setupData.stack;
const __step = __setupData.step;
const __self = __setupData.self;
const __activation = __self;
const __ctx = __run.ctx;
let __forked;
let __functionCompleted = false;
  claimFrameForScope(__stack, "twoArguments", "tryArguments.agency", __run.log);
  if (!__run.globals.isInitialized("tryArguments.agency")) {
    await __initializeGlobals(__run)
  }
  let __funcStartTime: number = performance.now();
  __takeArgOverrides(__ctx, __stack, [])
  const runner = new Runner(__ctx, __stack, { state: __stack, moduleId: "tryArguments.agency", scopeName: "twoArguments", stack: __run.stack, threads: __setupData.threads });
  try {
    await __withChildRun(__run, {
      ctx: __ctx,
      stack: __setupData.stateStack,
      threads: __setupData.threads
    }, "its body", async (__run) => {
      await runner.hook(0, __run, async (__run) => {
__activation.__destructiveRan = __activation.__destructiveRan ?? false;
await callHook(__run, {
          name: "onFunctionStart",
          data: {
            functionName: "twoArguments",
            args: {},
            moduleId: "tryArguments.agency"
          }
        })
      });
      await runner.step(1, __run, async (runner, __run) => {
__stack.locals.__hoist_0 = await __tryCall(__run.log, async () => await __call(__run, one, {
          type: "positional",
          args: []
        }), {
          checkpoint: __run.ctx.getResultCheckpoint(),
          functionName: "twoArguments",
          args: __stack.args
        }, {
          earlier: [],
          isArgument: true
        });
if (hasInterrupts(__stack.locals.__hoist_0)) {
          runner.halt(__stack.locals.__hoist_0)
          return;
        }
if (isAborted(__stack.locals.__hoist_0)) {
          runner.halt(__stack.locals.__hoist_0.carryThrough(__run.log, __stack, "twoArguments"))
          return;
        }
      });
      await runner.step(2, __run, async (runner, __run) => {
__stack.locals.__hoist_1 = await __tryCall(__run.log, async () => await __call(__run, two, {
          type: "positional",
          args: []
        }), {
          checkpoint: __run.ctx.getResultCheckpoint(),
          functionName: "twoArguments",
          args: __stack.args
        }, {
          earlier: [__stack.locals.__hoist_0],
          isArgument: true
        });
if (hasInterrupts(__stack.locals.__hoist_1)) {
          runner.halt(__stack.locals.__hoist_1)
          return;
        }
if (isAborted(__stack.locals.__hoist_1)) {
          runner.halt(__stack.locals.__hoist_1.carryThrough(__run.log, __stack, "twoArguments"))
          return;
        }
      });
      await runner.step(3, __run, async (runner, __run) => {
__stack.locals.r = await __tryCall(__run.log, async () => await __call(__run, add, {
          type: "positional",
          args: [__stack.locals.__hoist_0.value, __stack.locals.__hoist_1.value]
        }), {
          checkpoint: __run.ctx.getResultCheckpoint(),
          functionName: "twoArguments",
          args: __stack.args
        }, {
          earlier: [__stack.locals.__hoist_0, __stack.locals.__hoist_1]
        });
if (hasInterrupts(__stack.locals.r)) {
          runner.halt(__stack.locals.r)
          return;
        }
if (isAborted(__stack.locals.r)) {
          runner.halt(__stack.locals.r.carryThrough(__run.log, __stack, "twoArguments"))
          return;
        }
      });
      await runner.step(4, __run, async (runner, __run) => {
__functionCompleted = true;
runner.halt(__stack.locals.r)
return;
      });
    })
    if (runner.halted) {
      if (isFailure(runner.haltResult)) {
        stampFailureBoundary(runner.haltResult, __activation.__destructiveRan ?? false)
      }
      return runner.haltResult;
    }
  } catch (__error) {
    if (__error instanceof RunControlSignal) {
  throw __error;
}
// All aborts — cancellations (Esc / abort) AND guard trips — are now a single
// AgencyAbort carrying an AbortCause, and must propagate untouched. The owning
// guard's `try` converts its own guardTrip; every other abort unwinds. One
// rung replaces the old GuardExceededError + isAbortError ladder. Converting
// any abort to a Failure here would (a) hide a guard trip so the block appears
// to succeed over budget, and (b) let a cancel limp onward / surface as a
// logged ERROR the REPL can't recognize. See lib/runtime/errors.ts (§5).
if (__error instanceof AgencyAbort) {
  // An abort stopped this function. It does not throw past its own frame:
  // it RETURNS an AbortedResult — a marker plus this frame's saved draft,
  // if it saved one. The caller's post-call check spots the marker and
  // stops too, so the abort travels up the stack as a plain value, the
  // same way interrupts do. See lib/runtime/abortedResult.ts.
  return AbortedResult.fromError(__run.log, __error, __stack, "twoArguments");
}
// Surface the underlying exception via logger + statelog before
// converting to a Failure. Without this, a caller that doesn't
// inspect the result (the common case for void side-effect calls)
// silently loses the error — a debugging nightmare. See the
// recordAlwaysScoped bug debugged in
// https://ampcode.com/threads/T-019e7a3a-edfa-74d6-917a-255c31bf8491.
{
  const __errMsg = __error instanceof Error ? __error.message : String(__error);
  const __errStack = __error instanceof Error && __error.stack ? __error.stack : "";
  const __log = __createLogger(__ctx.logLevel);
  __log.error("Function " + "twoArguments" + " threw an exception (converted to Failure): " + __errMsg);
  if (__errStack) __log.error(__errStack);
  __run.log?.error?.({
    errorType: "runtimeError",
    message: __errMsg,
    functionName: "twoArguments",
  });
}
return runtimeFailure(__error, {
  checkpoint: __run.ctx.getResultCheckpoint(),
  destructiveRan: __activation.__destructiveRan,
  functionName: "twoArguments",
  args: __stack.args,
});

  } finally {
    __run.stack.release(__stack)
    if (__functionCompleted) {
      await callHook(__run, {
        name: "onFunctionEnd",
        data: {
          functionName: "twoArguments",
          timeTaken: performance.now() - __funcStartTime
        }
      })
    }
  }
}
export const twoArguments = __AgencyFunction.create({
  name: "twoArguments",
  module: "tryArguments.agency",
  sourceFile: __sourceFile,
  fn: __twoArguments_impl,
  params: [],
  toolDefinition: {
    name: "twoArguments",
    description: "No description provided.",
    schema: z.object({})
  },
  exported: false
}, __toolRegistry);
async function __nested_impl(__run: __Run) {
  const __setupData = setupFunction(__run);
  const __stack = __setupData.stack;
const __step = __setupData.step;
const __self = __setupData.self;
const __activation = __self;
const __ctx = __run.ctx;
let __forked;
let __functionCompleted = false;
  claimFrameForScope(__stack, "nested", "tryArguments.agency", __run.log);
  if (!__run.globals.isInitialized("tryArguments.agency")) {
    await __initializeGlobals(__run)
  }
  let __funcStartTime: number = performance.now();
  __takeArgOverrides(__ctx, __stack, [])
  const runner = new Runner(__ctx, __stack, { state: __stack, moduleId: "tryArguments.agency", scopeName: "nested", stack: __run.stack, threads: __setupData.threads });
  try {
    await __withChildRun(__run, {
      ctx: __ctx,
      stack: __setupData.stateStack,
      threads: __setupData.threads
    }, "its body", async (__run) => {
      await runner.hook(0, __run, async (__run) => {
__activation.__destructiveRan = __activation.__destructiveRan ?? false;
await callHook(__run, {
          name: "onFunctionStart",
          data: {
            functionName: "nested",
            args: {},
            moduleId: "tryArguments.agency"
          }
        })
      });
      await runner.step(1, __run, async (runner, __run) => {
__stack.locals.__hoist_0 = await __tryCall(__run.log, async () => await __call(__run, titleFor, {
          type: "positional",
          args: [`x`]
        }), {
          checkpoint: __run.ctx.getResultCheckpoint(),
          functionName: "nested",
          args: __stack.args
        }, {
          earlier: [],
          isArgument: true
        });
if (hasInterrupts(__stack.locals.__hoist_0)) {
          runner.halt(__stack.locals.__hoist_0)
          return;
        }
if (isAborted(__stack.locals.__hoist_0)) {
          runner.halt(__stack.locals.__hoist_0.carryThrough(__run.log, __stack, "nested"))
          return;
        }
      });
      await runner.step(2, __run, async (runner, __run) => {
__stack.locals.__hoist_1 = await __tryCall(__run.log, async () => await __call(__run, wrap, {
          type: "positional",
          args: [__stack.locals.__hoist_0.value]
        }), {
          checkpoint: __run.ctx.getResultCheckpoint(),
          functionName: "nested",
          args: __stack.args
        }, {
          earlier: [__stack.locals.__hoist_0],
          isArgument: true
        });
if (hasInterrupts(__stack.locals.__hoist_1)) {
          runner.halt(__stack.locals.__hoist_1)
          return;
        }
if (isAborted(__stack.locals.__hoist_1)) {
          runner.halt(__stack.locals.__hoist_1.carryThrough(__run.log, __stack, "nested"))
          return;
        }
      });
      await runner.step(3, __run, async (runner, __run) => {
__stack.locals.r = await __tryCall(__run.log, async () => await __call(__run, wrap, {
          type: "positional",
          args: [__stack.locals.__hoist_1.value]
        }), {
          checkpoint: __run.ctx.getResultCheckpoint(),
          functionName: "nested",
          args: __stack.args
        }, {
          earlier: [__stack.locals.__hoist_0, __stack.locals.__hoist_1]
        });
if (hasInterrupts(__stack.locals.r)) {
          runner.halt(__stack.locals.r)
          return;
        }
if (isAborted(__stack.locals.r)) {
          runner.halt(__stack.locals.r.carryThrough(__run.log, __stack, "nested"))
          return;
        }
      });
      await runner.step(4, __run, async (runner, __run) => {
__functionCompleted = true;
runner.halt(__stack.locals.r)
return;
      });
    })
    if (runner.halted) {
      if (isFailure(runner.haltResult)) {
        stampFailureBoundary(runner.haltResult, __activation.__destructiveRan ?? false)
      }
      return runner.haltResult;
    }
  } catch (__error) {
    if (__error instanceof RunControlSignal) {
  throw __error;
}
// All aborts — cancellations (Esc / abort) AND guard trips — are now a single
// AgencyAbort carrying an AbortCause, and must propagate untouched. The owning
// guard's `try` converts its own guardTrip; every other abort unwinds. One
// rung replaces the old GuardExceededError + isAbortError ladder. Converting
// any abort to a Failure here would (a) hide a guard trip so the block appears
// to succeed over budget, and (b) let a cancel limp onward / surface as a
// logged ERROR the REPL can't recognize. See lib/runtime/errors.ts (§5).
if (__error instanceof AgencyAbort) {
  // An abort stopped this function. It does not throw past its own frame:
  // it RETURNS an AbortedResult — a marker plus this frame's saved draft,
  // if it saved one. The caller's post-call check spots the marker and
  // stops too, so the abort travels up the stack as a plain value, the
  // same way interrupts do. See lib/runtime/abortedResult.ts.
  return AbortedResult.fromError(__run.log, __error, __stack, "nested");
}
// Surface the underlying exception via logger + statelog before
// converting to a Failure. Without this, a caller that doesn't
// inspect the result (the common case for void side-effect calls)
// silently loses the error — a debugging nightmare. See the
// recordAlwaysScoped bug debugged in
// https://ampcode.com/threads/T-019e7a3a-edfa-74d6-917a-255c31bf8491.
{
  const __errMsg = __error instanceof Error ? __error.message : String(__error);
  const __errStack = __error instanceof Error && __error.stack ? __error.stack : "";
  const __log = __createLogger(__ctx.logLevel);
  __log.error("Function " + "nested" + " threw an exception (converted to Failure): " + __errMsg);
  if (__errStack) __log.error(__errStack);
  __run.log?.error?.({
    errorType: "runtimeError",
    message: __errMsg,
    functionName: "nested",
  });
}
return runtimeFailure(__error, {
  checkpoint: __run.ctx.getResultCheckpoint(),
  destructiveRan: __activation.__destructiveRan,
  functionName: "nested",
  args: __stack.args,
});

  } finally {
    __run.stack.release(__stack)
    if (__functionCompleted) {
      await callHook(__run, {
        name: "onFunctionEnd",
        data: {
          functionName: "nested",
          timeTaken: performance.now() - __funcStartTime
        }
      })
    }
  }
}
export const nested = __AgencyFunction.create({
  name: "nested",
  module: "tryArguments.agency",
  sourceFile: __sourceFile,
  fn: __nested_impl,
  params: [],
  toolDefinition: {
    name: "nested",
    description: "No description provided.",
    schema: z.object({})
  },
  exported: false
}, __toolRegistry);
async function __withFallback_impl(__run: __Run) {
  const __setupData = setupFunction(__run);
  const __stack = __setupData.stack;
const __step = __setupData.step;
const __self = __setupData.self;
const __activation = __self;
const __ctx = __run.ctx;
let __forked;
let __functionCompleted = false;
  claimFrameForScope(__stack, "withFallback", "tryArguments.agency", __run.log);
  if (!__run.globals.isInitialized("tryArguments.agency")) {
    await __initializeGlobals(__run)
  }
  let __funcStartTime: number = performance.now();
  __takeArgOverrides(__ctx, __stack, [])
  const runner = new Runner(__ctx, __stack, { state: __stack, moduleId: "tryArguments.agency", scopeName: "withFallback", stack: __run.stack, threads: __setupData.threads });
  try {
    await __withChildRun(__run, {
      ctx: __ctx,
      stack: __setupData.stateStack,
      threads: __setupData.threads
    }, "its body", async (__run) => {
      await runner.hook(0, __run, async (__run) => {
__activation.__destructiveRan = __activation.__destructiveRan ?? false;
await callHook(__run, {
          name: "onFunctionStart",
          data: {
            functionName: "withFallback",
            args: {},
            moduleId: "tryArguments.agency"
          }
        })
      });
      await runner.step(1, __run, async (runner, __run) => {
__stack.locals.__hoist_0 = await __tryCall(__run.log, async () => await __call(__run, one, {
          type: "positional",
          args: []
        }), {
          checkpoint: __run.ctx.getResultCheckpoint(),
          functionName: "withFallback",
          args: __stack.args
        }, {
          earlier: [],
          isArgument: true
        });
if (hasInterrupts(__stack.locals.__hoist_0)) {
          runner.halt(__stack.locals.__hoist_0)
          return;
        }
if (isAborted(__stack.locals.__hoist_0)) {
          runner.halt(__stack.locals.__hoist_0.carryThrough(__run.log, __stack, "withFallback"))
          return;
        }
      });
      await runner.step(2, __run, async (runner, __run) => {
__stack.locals.__hoist_1 = await __tryCall(__run.log, async () => await __call(__run, two, {
          type: "positional",
          args: []
        }), {
          checkpoint: __run.ctx.getResultCheckpoint(),
          functionName: "withFallback",
          args: __stack.args
        }, {
          earlier: [__stack.locals.__hoist_0],
          isArgument: true
        });
if (hasInterrupts(__stack.locals.__hoist_1)) {
          runner.halt(__stack.locals.__hoist_1)
          return;
        }
if (isAborted(__stack.locals.__hoist_1)) {
          runner.halt(__stack.locals.__hoist_1.carryThrough(__run.log, __stack, "withFallback"))
          return;
        }
      });
      await runner.step(3, __run, async (runner, __run) => {
__stack.locals.r = await __catchResult(await __tryCall(__run.log, async () => await __call(__run, add, {
          type: "positional",
          args: [__stack.locals.__hoist_0.value, __stack.locals.__hoist_1.value]
        }), {
          checkpoint: __run.ctx.getResultCheckpoint(),
          functionName: "withFallback",
          args: __stack.args
        }, {
          earlier: [__stack.locals.__hoist_0, __stack.locals.__hoist_1]
        }), async () => {
          return 0;
        });
if (hasInterrupts(__stack.locals.r)) {
          runner.halt(__stack.locals.r)
          return;
        }
if (isAborted(__stack.locals.r)) {
          runner.halt(__stack.locals.r.carryThrough(__run.log, __stack, "withFallback"))
          return;
        }
      });
      await runner.step(4, __run, async (runner, __run) => {
__functionCompleted = true;
runner.halt(__stack.locals.r)
return;
      });
    })
    if (runner.halted) {
      if (isFailure(runner.haltResult)) {
        stampFailureBoundary(runner.haltResult, __activation.__destructiveRan ?? false)
      }
      return runner.haltResult;
    }
  } catch (__error) {
    if (__error instanceof RunControlSignal) {
  throw __error;
}
// All aborts — cancellations (Esc / abort) AND guard trips — are now a single
// AgencyAbort carrying an AbortCause, and must propagate untouched. The owning
// guard's `try` converts its own guardTrip; every other abort unwinds. One
// rung replaces the old GuardExceededError + isAbortError ladder. Converting
// any abort to a Failure here would (a) hide a guard trip so the block appears
// to succeed over budget, and (b) let a cancel limp onward / surface as a
// logged ERROR the REPL can't recognize. See lib/runtime/errors.ts (§5).
if (__error instanceof AgencyAbort) {
  // An abort stopped this function. It does not throw past its own frame:
  // it RETURNS an AbortedResult — a marker plus this frame's saved draft,
  // if it saved one. The caller's post-call check spots the marker and
  // stops too, so the abort travels up the stack as a plain value, the
  // same way interrupts do. See lib/runtime/abortedResult.ts.
  return AbortedResult.fromError(__run.log, __error, __stack, "withFallback");
}
// Surface the underlying exception via logger + statelog before
// converting to a Failure. Without this, a caller that doesn't
// inspect the result (the common case for void side-effect calls)
// silently loses the error — a debugging nightmare. See the
// recordAlwaysScoped bug debugged in
// https://ampcode.com/threads/T-019e7a3a-edfa-74d6-917a-255c31bf8491.
{
  const __errMsg = __error instanceof Error ? __error.message : String(__error);
  const __errStack = __error instanceof Error && __error.stack ? __error.stack : "";
  const __log = __createLogger(__ctx.logLevel);
  __log.error("Function " + "withFallback" + " threw an exception (converted to Failure): " + __errMsg);
  if (__errStack) __log.error(__errStack);
  __run.log?.error?.({
    errorType: "runtimeError",
    message: __errMsg,
    functionName: "withFallback",
  });
}
return runtimeFailure(__error, {
  checkpoint: __run.ctx.getResultCheckpoint(),
  destructiveRan: __activation.__destructiveRan,
  functionName: "withFallback",
  args: __stack.args,
});

  } finally {
    __run.stack.release(__stack)
    if (__functionCompleted) {
      await callHook(__run, {
        name: "onFunctionEnd",
        data: {
          functionName: "withFallback",
          timeTaken: performance.now() - __funcStartTime
        }
      })
    }
  }
}
export const withFallback = __AgencyFunction.create({
  name: "withFallback",
  module: "tryArguments.agency",
  sourceFile: __sourceFile,
  fn: __withFallback_impl,
  params: [],
  toolDefinition: {
    name: "withFallback",
    description: "No description provided.",
    schema: z.object({})
  },
  exported: false
}, __toolRegistry);
async function __underWith_impl(__run: __Run) {
  const __setupData = setupFunction(__run);
  const __stack = __setupData.stack;
const __step = __setupData.step;
const __self = __setupData.self;
const __activation = __self;
const __ctx = __run.ctx;
let __forked;
let __functionCompleted = false;
  claimFrameForScope(__stack, "underWith", "tryArguments.agency", __run.log);
  if (!__run.globals.isInitialized("tryArguments.agency")) {
    await __initializeGlobals(__run)
  }
  let __funcStartTime: number = performance.now();
  __takeArgOverrides(__ctx, __stack, [])
  const runner = new Runner(__ctx, __stack, { state: __stack, moduleId: "tryArguments.agency", scopeName: "underWith", stack: __run.stack, threads: __setupData.threads });
  try {
    await __withChildRun(__run, {
      ctx: __ctx,
      stack: __setupData.stateStack,
      threads: __setupData.threads
    }, "its body", async (__run) => {
      await runner.hook(0, __run, async (__run) => {
__activation.__destructiveRan = __activation.__destructiveRan ?? false;
await callHook(__run, {
          name: "onFunctionStart",
          data: {
            functionName: "underWith",
            args: {},
            moduleId: "tryArguments.agency"
          }
        })
      });
      await runner.handle(1, __run, async (__run: __Run, __data: any) => approve(), async (runner, __run) => {
await runner.step(0, __run, async (runner, __run) => {
__stack.locals.__hoist_0 = await __tryCall(__run.log, async () => await __call(__run, one, {
            type: "positional",
            args: []
          }), {
            checkpoint: __run.ctx.getResultCheckpoint(),
            functionName: "underWith",
            args: __stack.args
          }, {
            earlier: [],
            isArgument: true
          });
if (hasInterrupts(__stack.locals.__hoist_0)) {
            runner.halt(__stack.locals.__hoist_0)
            return;
          }
if (isAborted(__stack.locals.__hoist_0)) {
            runner.halt(__stack.locals.__hoist_0.carryThrough(__run.log, __stack, "underWith"))
            return;
          }
        });
await runner.step(1, __run, async (runner, __run) => {
__stack.locals.__hoist_1 = await __tryCall(__run.log, async () => await __call(__run, two, {
            type: "positional",
            args: []
          }), {
            checkpoint: __run.ctx.getResultCheckpoint(),
            functionName: "underWith",
            args: __stack.args
          }, {
            earlier: [__stack.locals.__hoist_0],
            isArgument: true
          });
if (hasInterrupts(__stack.locals.__hoist_1)) {
            runner.halt(__stack.locals.__hoist_1)
            return;
          }
if (isAborted(__stack.locals.__hoist_1)) {
            runner.halt(__stack.locals.__hoist_1.carryThrough(__run.log, __stack, "underWith"))
            return;
          }
        });
await runner.step(2, __run, async (runner, __run) => {
__stack.locals.r = await __tryCall(__run.log, async () => await __call(__run, add, {
            type: "positional",
            args: [__stack.locals.__hoist_0.value, __stack.locals.__hoist_1.value]
          }), {
            checkpoint: __run.ctx.getResultCheckpoint(),
            functionName: "underWith",
            args: __stack.args
          }, {
            earlier: [__stack.locals.__hoist_0, __stack.locals.__hoist_1]
          });
if (hasInterrupts(__stack.locals.r)) {
            runner.halt(__stack.locals.r)
            return;
          }
if (isAborted(__stack.locals.r)) {
            runner.halt(__stack.locals.r.carryThrough(__run.log, __stack, "underWith"))
            return;
          }
        });
      });
      await runner.step(2, __run, async (runner, __run) => {
__functionCompleted = true;
runner.halt(__stack.locals.r)
return;
      });
    })
    if (runner.halted) {
      if (isFailure(runner.haltResult)) {
        stampFailureBoundary(runner.haltResult, __activation.__destructiveRan ?? false)
      }
      return runner.haltResult;
    }
  } catch (__error) {
    if (__error instanceof RunControlSignal) {
  throw __error;
}
// All aborts — cancellations (Esc / abort) AND guard trips — are now a single
// AgencyAbort carrying an AbortCause, and must propagate untouched. The owning
// guard's `try` converts its own guardTrip; every other abort unwinds. One
// rung replaces the old GuardExceededError + isAbortError ladder. Converting
// any abort to a Failure here would (a) hide a guard trip so the block appears
// to succeed over budget, and (b) let a cancel limp onward / surface as a
// logged ERROR the REPL can't recognize. See lib/runtime/errors.ts (§5).
if (__error instanceof AgencyAbort) {
  // An abort stopped this function. It does not throw past its own frame:
  // it RETURNS an AbortedResult — a marker plus this frame's saved draft,
  // if it saved one. The caller's post-call check spots the marker and
  // stops too, so the abort travels up the stack as a plain value, the
  // same way interrupts do. See lib/runtime/abortedResult.ts.
  return AbortedResult.fromError(__run.log, __error, __stack, "underWith");
}
// Surface the underlying exception via logger + statelog before
// converting to a Failure. Without this, a caller that doesn't
// inspect the result (the common case for void side-effect calls)
// silently loses the error — a debugging nightmare. See the
// recordAlwaysScoped bug debugged in
// https://ampcode.com/threads/T-019e7a3a-edfa-74d6-917a-255c31bf8491.
{
  const __errMsg = __error instanceof Error ? __error.message : String(__error);
  const __errStack = __error instanceof Error && __error.stack ? __error.stack : "";
  const __log = __createLogger(__ctx.logLevel);
  __log.error("Function " + "underWith" + " threw an exception (converted to Failure): " + __errMsg);
  if (__errStack) __log.error(__errStack);
  __run.log?.error?.({
    errorType: "runtimeError",
    message: __errMsg,
    functionName: "underWith",
  });
}
return runtimeFailure(__error, {
  checkpoint: __run.ctx.getResultCheckpoint(),
  destructiveRan: __activation.__destructiveRan,
  functionName: "underWith",
  args: __stack.args,
});

  } finally {
    __run.stack.release(__stack)
    if (__functionCompleted) {
      await callHook(__run, {
        name: "onFunctionEnd",
        data: {
          functionName: "underWith",
          timeTaken: performance.now() - __funcStartTime
        }
      })
    }
  }
}
export const underWith = __AgencyFunction.create({
  name: "underWith",
  module: "tryArguments.agency",
  sourceFile: __sourceFile,
  fn: __underWith_impl,
  params: [],
  toolDefinition: {
    name: "underWith",
    description: "No description provided.",
    schema: z.object({})
  },
  exported: false
}, __toolRegistry);
async function __destructiveArgument_impl(__run: __Run) {
  const __setupData = setupFunction(__run);
  const __stack = __setupData.stack;
const __step = __setupData.step;
const __self = __setupData.self;
const __activation = __self;
const __ctx = __run.ctx;
let __forked;
let __functionCompleted = false;
  claimFrameForScope(__stack, "destructiveArgument", "tryArguments.agency", __run.log);
  if (!__run.globals.isInitialized("tryArguments.agency")) {
    await __initializeGlobals(__run)
  }
  let __funcStartTime: number = performance.now();
  __takeArgOverrides(__ctx, __stack, [])
  const runner = new Runner(__ctx, __stack, { state: __stack, moduleId: "tryArguments.agency", scopeName: "destructiveArgument", stack: __run.stack, threads: __setupData.threads });
  try {
    await __withChildRun(__run, {
      ctx: __ctx,
      stack: __setupData.stateStack,
      threads: __setupData.threads
    }, "its body", async (__run) => {
      await runner.hook(0, __run, async (__run) => {
__activation.__destructiveRan = __activation.__destructiveRan ?? false;
await callHook(__run, {
          name: "onFunctionStart",
          data: {
            functionName: "destructiveArgument",
            args: {},
            moduleId: "tryArguments.agency"
          }
        })
      });
      await runner.step(1, __run, async (runner, __run) => {
try {
          __stack.locals.__hoist_0 = await __tryCall(__run.log, async () => await __call(__run, wipe, {
            type: "positional",
            args: [`x`]
          }), {
            checkpoint: __run.ctx.getResultCheckpoint(),
            functionName: "destructiveArgument",
            args: __stack.args
          }, {
            earlier: [],
            isArgument: true
          });
if (hasInterrupts(__stack.locals.__hoist_0)) {
            runner.halt(__stack.locals.__hoist_0)
            return;
          }
if (isAborted(__stack.locals.__hoist_0)) {
            runner.halt(__stack.locals.__hoist_0.carryThrough(__run.log, __stack, "destructiveArgument"))
            return;
          }
        } catch (__error) {
          if (!(__error instanceof RunControlSignal)) {
            __activation.__destructiveRan = true;
          }
          throw __error
        }
__activation.__destructiveRan = __activation.__destructiveRan || (isFailure(__self.__hoist_0) ? (__self.__hoist_0.destructiveRan) : (true));
      });
      await runner.step(2, __run, async (runner, __run) => {
__stack.locals.r = await __tryCall(__run.log, async () => await __call(__run, wrap, {
          type: "positional",
          args: [__stack.locals.__hoist_0.value]
        }), {
          checkpoint: __run.ctx.getResultCheckpoint(),
          functionName: "destructiveArgument",
          args: __stack.args
        }, {
          earlier: [__stack.locals.__hoist_0]
        });
if (hasInterrupts(__stack.locals.r)) {
          runner.halt(__stack.locals.r)
          return;
        }
if (isAborted(__stack.locals.r)) {
          runner.halt(__stack.locals.r.carryThrough(__run.log, __stack, "destructiveArgument"))
          return;
        }
      });
      await runner.step(3, __run, async (runner, __run) => {
__functionCompleted = true;
runner.halt(__stack.locals.r)
return;
      });
    })
    if (runner.halted) {
      if (isFailure(runner.haltResult)) {
        stampFailureBoundary(runner.haltResult, __activation.__destructiveRan ?? false)
      }
      return runner.haltResult;
    }
  } catch (__error) {
    if (__error instanceof RunControlSignal) {
  throw __error;
}
// All aborts — cancellations (Esc / abort) AND guard trips — are now a single
// AgencyAbort carrying an AbortCause, and must propagate untouched. The owning
// guard's `try` converts its own guardTrip; every other abort unwinds. One
// rung replaces the old GuardExceededError + isAbortError ladder. Converting
// any abort to a Failure here would (a) hide a guard trip so the block appears
// to succeed over budget, and (b) let a cancel limp onward / surface as a
// logged ERROR the REPL can't recognize. See lib/runtime/errors.ts (§5).
if (__error instanceof AgencyAbort) {
  // An abort stopped this function. It does not throw past its own frame:
  // it RETURNS an AbortedResult — a marker plus this frame's saved draft,
  // if it saved one. The caller's post-call check spots the marker and
  // stops too, so the abort travels up the stack as a plain value, the
  // same way interrupts do. See lib/runtime/abortedResult.ts.
  return AbortedResult.fromError(__run.log, __error, __stack, "destructiveArgument");
}
// Surface the underlying exception via logger + statelog before
// converting to a Failure. Without this, a caller that doesn't
// inspect the result (the common case for void side-effect calls)
// silently loses the error — a debugging nightmare. See the
// recordAlwaysScoped bug debugged in
// https://ampcode.com/threads/T-019e7a3a-edfa-74d6-917a-255c31bf8491.
{
  const __errMsg = __error instanceof Error ? __error.message : String(__error);
  const __errStack = __error instanceof Error && __error.stack ? __error.stack : "";
  const __log = __createLogger(__ctx.logLevel);
  __log.error("Function " + "destructiveArgument" + " threw an exception (converted to Failure): " + __errMsg);
  if (__errStack) __log.error(__errStack);
  __run.log?.error?.({
    errorType: "runtimeError",
    message: __errMsg,
    functionName: "destructiveArgument",
  });
}
return runtimeFailure(__error, {
  checkpoint: __run.ctx.getResultCheckpoint(),
  destructiveRan: __activation.__destructiveRan,
  functionName: "destructiveArgument",
  args: __stack.args,
});

  } finally {
    __run.stack.release(__stack)
    if (__functionCompleted) {
      await callHook(__run, {
        name: "onFunctionEnd",
        data: {
          functionName: "destructiveArgument",
          timeTaken: performance.now() - __funcStartTime
        }
      })
    }
  }
}
export const destructiveArgument = __AgencyFunction.create({
  name: "destructiveArgument",
  module: "tryArguments.agency",
  sourceFile: __sourceFile,
  fn: __destructiveArgument_impl,
  params: [],
  toolDefinition: {
    name: "destructiveArgument",
    description: "No description provided.",
    schema: z.object({})
  },
  exported: false
}, __toolRegistry);
async function __destructiveCallee_impl(__run: __Run) {
  const __setupData = setupFunction(__run);
  const __stack = __setupData.stack;
const __step = __setupData.step;
const __self = __setupData.self;
const __activation = __self;
const __ctx = __run.ctx;
let __forked;
let __functionCompleted = false;
  claimFrameForScope(__stack, "destructiveCallee", "tryArguments.agency", __run.log);
  if (!__run.globals.isInitialized("tryArguments.agency")) {
    await __initializeGlobals(__run)
  }
  let __funcStartTime: number = performance.now();
  __takeArgOverrides(__ctx, __stack, [])
  const runner = new Runner(__ctx, __stack, { state: __stack, moduleId: "tryArguments.agency", scopeName: "destructiveCallee", stack: __run.stack, threads: __setupData.threads });
  try {
    await __withChildRun(__run, {
      ctx: __ctx,
      stack: __setupData.stateStack,
      threads: __setupData.threads
    }, "its body", async (__run) => {
      await runner.hook(0, __run, async (__run) => {
__activation.__destructiveRan = __activation.__destructiveRan ?? false;
await callHook(__run, {
          name: "onFunctionStart",
          data: {
            functionName: "destructiveCallee",
            args: {},
            moduleId: "tryArguments.agency"
          }
        })
      });
      await runner.step(1, __run, async (runner, __run) => {
__stack.locals.__hoist_0 = await __tryCall(__run.log, async () => await __call(__run, wrap, {
          type: "positional",
          args: [`x`]
        }), {
          checkpoint: __run.ctx.getResultCheckpoint(),
          functionName: "destructiveCallee",
          args: __stack.args
        }, {
          earlier: [],
          isArgument: true
        });
if (hasInterrupts(__stack.locals.__hoist_0)) {
          runner.halt(__stack.locals.__hoist_0)
          return;
        }
if (isAborted(__stack.locals.__hoist_0)) {
          runner.halt(__stack.locals.__hoist_0.carryThrough(__run.log, __stack, "destructiveCallee"))
          return;
        }
      });
      await runner.step(2, __run, async (runner, __run) => {
try {
          __stack.locals.r = await __tryCall(__run.log, async () => await __call(__run, wipe, {
            type: "positional",
            args: [__stack.locals.__hoist_0.value]
          }), {
            checkpoint: __run.ctx.getResultCheckpoint(),
            functionName: "destructiveCallee",
            args: __stack.args,
            destructiveRan: true
          }, {
            earlier: [__stack.locals.__hoist_0]
          });
if (hasInterrupts(__stack.locals.r)) {
            runner.halt(__stack.locals.r)
            return;
          }
if (isAborted(__stack.locals.r)) {
            runner.halt(__stack.locals.r.carryThrough(__run.log, __stack, "destructiveCallee"))
            return;
          }
        } catch (__error) {
          if (!(__error instanceof RunControlSignal)) {
            __activation.__destructiveRan = true;
          }
          throw __error
        }
__activation.__destructiveRan = __activation.__destructiveRan || (isFailure(__self.r) ? (__self.r.destructiveRan) : (true));
      });
      await runner.step(3, __run, async (runner, __run) => {
__functionCompleted = true;
runner.halt(__stack.locals.r)
return;
      });
    })
    if (runner.halted) {
      if (isFailure(runner.haltResult)) {
        stampFailureBoundary(runner.haltResult, __activation.__destructiveRan ?? false)
      }
      return runner.haltResult;
    }
  } catch (__error) {
    if (__error instanceof RunControlSignal) {
  throw __error;
}
// All aborts — cancellations (Esc / abort) AND guard trips — are now a single
// AgencyAbort carrying an AbortCause, and must propagate untouched. The owning
// guard's `try` converts its own guardTrip; every other abort unwinds. One
// rung replaces the old GuardExceededError + isAbortError ladder. Converting
// any abort to a Failure here would (a) hide a guard trip so the block appears
// to succeed over budget, and (b) let a cancel limp onward / surface as a
// logged ERROR the REPL can't recognize. See lib/runtime/errors.ts (§5).
if (__error instanceof AgencyAbort) {
  // An abort stopped this function. It does not throw past its own frame:
  // it RETURNS an AbortedResult — a marker plus this frame's saved draft,
  // if it saved one. The caller's post-call check spots the marker and
  // stops too, so the abort travels up the stack as a plain value, the
  // same way interrupts do. See lib/runtime/abortedResult.ts.
  return AbortedResult.fromError(__run.log, __error, __stack, "destructiveCallee");
}
// Surface the underlying exception via logger + statelog before
// converting to a Failure. Without this, a caller that doesn't
// inspect the result (the common case for void side-effect calls)
// silently loses the error — a debugging nightmare. See the
// recordAlwaysScoped bug debugged in
// https://ampcode.com/threads/T-019e7a3a-edfa-74d6-917a-255c31bf8491.
{
  const __errMsg = __error instanceof Error ? __error.message : String(__error);
  const __errStack = __error instanceof Error && __error.stack ? __error.stack : "";
  const __log = __createLogger(__ctx.logLevel);
  __log.error("Function " + "destructiveCallee" + " threw an exception (converted to Failure): " + __errMsg);
  if (__errStack) __log.error(__errStack);
  __run.log?.error?.({
    errorType: "runtimeError",
    message: __errMsg,
    functionName: "destructiveCallee",
  });
}
return runtimeFailure(__error, {
  checkpoint: __run.ctx.getResultCheckpoint(),
  destructiveRan: __activation.__destructiveRan,
  functionName: "destructiveCallee",
  args: __stack.args,
});

  } finally {
    __run.stack.release(__stack)
    if (__functionCompleted) {
      await callHook(__run, {
        name: "onFunctionEnd",
        data: {
          functionName: "destructiveCallee",
          timeTaken: performance.now() - __funcStartTime
        }
      })
    }
  }
}
export const destructiveCallee = __AgencyFunction.create({
  name: "destructiveCallee",
  module: "tryArguments.agency",
  sourceFile: __sourceFile,
  fn: __destructiveCallee_impl,
  params: [],
  toolDefinition: {
    name: "destructiveCallee",
    description: "No description provided.",
    schema: z.object({})
  },
  exported: false
}, __toolRegistry);
async function __triedLlm_impl(__run: __Run, topic: string) {
  const __setupData = setupFunction(__run);
  const __stack = __setupData.stack;
const __step = __setupData.step;
const __self = __setupData.self;
const __activation = __self;
const __ctx = __run.ctx;
let __forked;
let __functionCompleted = false;
  claimFrameForScope(__stack, "triedLlm", "tryArguments.agency", __run.log);
  if (!__run.globals.isInitialized("tryArguments.agency")) {
    await __initializeGlobals(__run)
  }
  let __funcStartTime: number = performance.now();
  __stack.args["topic"] = topic;
  const __overridden = __takeArgOverrides(__ctx, __stack, ["topic"]);
  if (__overridden !== undefined) {
    topic = __stack.args["topic"];
  }
  const runner = new Runner(__ctx, __stack, { state: __stack, moduleId: "tryArguments.agency", scopeName: "triedLlm", stack: __run.stack, threads: __setupData.threads });
  try {
    await __withChildRun(__run, {
      ctx: __ctx,
      stack: __setupData.stateStack,
      threads: __setupData.threads
    }, "its body", async (__run) => {
      await runner.hook(0, __run, async (__run) => {
__activation.__destructiveRan = __activation.__destructiveRan ?? false;
await callHook(__run, {
          name: "onFunctionStart",
          data: {
            functionName: "triedLlm",
            args: {
              topic: topic
            },
            moduleId: "tryArguments.agency"
          }
        })
      });
      await runner.step(1, __run, async (runner, __run) => {
__stack.locals.__hoist_0 = await __tryCall(__run.log, async () => await __call(__run, titleFor, {
          type: "positional",
          args: [__stack.args.topic]
        }), {
          checkpoint: __run.ctx.getResultCheckpoint(),
          functionName: "triedLlm",
          args: __stack.args
        }, {
          earlier: [],
          isArgument: true
        });
if (hasInterrupts(__stack.locals.__hoist_0)) {
          runner.halt(__stack.locals.__hoist_0)
          return;
        }
if (isAborted(__stack.locals.__hoist_0)) {
          runner.halt(__stack.locals.__hoist_0.carryThrough(__run.log, __stack, "triedLlm"))
          return;
        }
      });
      await runner.step(2, __run, async (runner, __run) => {
__stack.locals.__hoist_1 = await __tryCall(__run.log, async () => await __call(__run, toolsFor, {
          type: "positional",
          args: [__stack.args.topic]
        }), {
          checkpoint: __run.ctx.getResultCheckpoint(),
          functionName: "triedLlm",
          args: __stack.args
        }, {
          earlier: [__stack.locals.__hoist_0],
          isArgument: true
        });
if (hasInterrupts(__stack.locals.__hoist_1)) {
          runner.halt(__stack.locals.__hoist_1)
          return;
        }
if (isAborted(__stack.locals.__hoist_1)) {
          runner.halt(__stack.locals.__hoist_1.carryThrough(__run.log, __stack, "triedLlm"))
          return;
        }
      });
      await runner.step(3, __run, async (runner, __run) => {
__stack.locals.reply = await __tryCall(__run.log, async () => {
          __activation.__removedTools = __activation.__removedTools || [];
__stack.locals.__promptVar = await runPrompt(__run, {
            prompt: `Write about ${__stack.locals.__hoist_0.value}`,
            messages: __run.threads.getOrCreateActive(),
            clientConfig: {
              "tools": __stack.locals.__hoist_1.value
            },
            draftSchema: z.union([z.object({ __type: z.literal("resultType"), success: z.literal(true), value: z.any() }), z.object({ __type: z.literal("resultType"), success: z.literal(false), error: z.string(), data: z.record(z.any()) })]),
            maxToolCallRounds: 10,
            removedTools: __activation.__removedTools,
            destructiveSink: __activation,
            checkpointInfo: runner.getCheckpointInfo()
          });
if (hasInterrupts(__stack.locals.__promptVar)) {
            return __stack.locals.__promptVar;
          }
          return __stack.locals.__promptVar;
        }, {
          checkpoint: __run.ctx.getResultCheckpoint(),
          functionName: "triedLlm",
          args: __stack.args
        }, {
          earlier: [__stack.locals.__hoist_0, __stack.locals.__hoist_1]
        });
if (hasInterrupts(__stack.locals.reply)) {
          runner.halt(__stack.locals.reply)
          return;
        }
if (isAborted(__stack.locals.reply)) {
          runner.halt(__stack.locals.reply.carryThrough(__run.log, __stack, "triedLlm"))
          return;
        }
      });
      await runner.step(4, __run, async (runner, __run) => {
__functionCompleted = true;
runner.halt(__stack.locals.reply)
return;
      });
    })
    if (runner.halted) {
      if (isFailure(runner.haltResult)) {
        stampFailureBoundary(runner.haltResult, __activation.__destructiveRan ?? false)
      }
      return runner.haltResult;
    }
  } catch (__error) {
    if (__error instanceof RunControlSignal) {
  throw __error;
}
// All aborts — cancellations (Esc / abort) AND guard trips — are now a single
// AgencyAbort carrying an AbortCause, and must propagate untouched. The owning
// guard's `try` converts its own guardTrip; every other abort unwinds. One
// rung replaces the old GuardExceededError + isAbortError ladder. Converting
// any abort to a Failure here would (a) hide a guard trip so the block appears
// to succeed over budget, and (b) let a cancel limp onward / surface as a
// logged ERROR the REPL can't recognize. See lib/runtime/errors.ts (§5).
if (__error instanceof AgencyAbort) {
  // An abort stopped this function. It does not throw past its own frame:
  // it RETURNS an AbortedResult — a marker plus this frame's saved draft,
  // if it saved one. The caller's post-call check spots the marker and
  // stops too, so the abort travels up the stack as a plain value, the
  // same way interrupts do. See lib/runtime/abortedResult.ts.
  return AbortedResult.fromError(__run.log, __error, __stack, "triedLlm");
}
// Surface the underlying exception via logger + statelog before
// converting to a Failure. Without this, a caller that doesn't
// inspect the result (the common case for void side-effect calls)
// silently loses the error — a debugging nightmare. See the
// recordAlwaysScoped bug debugged in
// https://ampcode.com/threads/T-019e7a3a-edfa-74d6-917a-255c31bf8491.
{
  const __errMsg = __error instanceof Error ? __error.message : String(__error);
  const __errStack = __error instanceof Error && __error.stack ? __error.stack : "";
  const __log = __createLogger(__ctx.logLevel);
  __log.error("Function " + "triedLlm" + " threw an exception (converted to Failure): " + __errMsg);
  if (__errStack) __log.error(__errStack);
  __run.log?.error?.({
    errorType: "runtimeError",
    message: __errMsg,
    functionName: "triedLlm",
  });
}
return runtimeFailure(__error, {
  checkpoint: __run.ctx.getResultCheckpoint(),
  destructiveRan: __activation.__destructiveRan,
  functionName: "triedLlm",
  args: __stack.args,
});

  } finally {
    __run.stack.release(__stack)
    if (__functionCompleted) {
      await callHook(__run, {
        name: "onFunctionEnd",
        data: {
          functionName: "triedLlm",
          timeTaken: performance.now() - __funcStartTime
        }
      })
    }
  }
}
export const triedLlm = __AgencyFunction.create({
  name: "triedLlm",
  module: "tryArguments.agency",
  sourceFile: __sourceFile,
  fn: __triedLlm_impl,
  params: [{
    name: "topic",
    hasDefault: false,
    defaultValue: undefined,
    variadic: false,
    isFunctionTyped: false,
    acceptsResult: false
  }],
  toolDefinition: {
    name: "triedLlm",
    description: "No description provided.",
    schema: z.object({"topic": z.string(), })
  },
  exported: false
}, __toolRegistry);
async function __noArgumentCalls_impl(__run: __Run) {
  const __setupData = setupFunction(__run);
  const __stack = __setupData.stack;
const __step = __setupData.step;
const __self = __setupData.self;
const __activation = __self;
const __ctx = __run.ctx;
let __forked;
let __functionCompleted = false;
  claimFrameForScope(__stack, "noArgumentCalls", "tryArguments.agency", __run.log);
  if (!__run.globals.isInitialized("tryArguments.agency")) {
    await __initializeGlobals(__run)
  }
  let __funcStartTime: number = performance.now();
  __takeArgOverrides(__ctx, __stack, [])
  const runner = new Runner(__ctx, __stack, { state: __stack, moduleId: "tryArguments.agency", scopeName: "noArgumentCalls", stack: __run.stack, threads: __setupData.threads });
  try {
    await __withChildRun(__run, {
      ctx: __ctx,
      stack: __setupData.stateStack,
      threads: __setupData.threads
    }, "its body", async (__run) => {
      await runner.hook(0, __run, async (__run) => {
__activation.__destructiveRan = __activation.__destructiveRan ?? false;
await callHook(__run, {
          name: "onFunctionStart",
          data: {
            functionName: "noArgumentCalls",
            args: {},
            moduleId: "tryArguments.agency"
          }
        })
      });
      await runner.step(1, __run, async (runner, __run) => {
__stack.locals.r = await __tryCall(__run.log, async () => await __call(__run, add, {
          type: "positional",
          args: [1, 2]
        }), {
          checkpoint: __run.ctx.getResultCheckpoint(),
          functionName: "noArgumentCalls",
          args: __stack.args
        });
if (hasInterrupts(__stack.locals.r)) {
          runner.halt(__stack.locals.r)
          return;
        }
if (isAborted(__stack.locals.r)) {
          runner.halt(__stack.locals.r.carryThrough(__run.log, __stack, "noArgumentCalls"))
          return;
        }
      });
      await runner.step(2, __run, async (runner, __run) => {
__functionCompleted = true;
runner.halt(__stack.locals.r)
return;
      });
    })
    if (runner.halted) {
      if (isFailure(runner.haltResult)) {
        stampFailureBoundary(runner.haltResult, __activation.__destructiveRan ?? false)
      }
      return runner.haltResult;
    }
  } catch (__error) {
    if (__error instanceof RunControlSignal) {
  throw __error;
}
// All aborts — cancellations (Esc / abort) AND guard trips — are now a single
// AgencyAbort carrying an AbortCause, and must propagate untouched. The owning
// guard's `try` converts its own guardTrip; every other abort unwinds. One
// rung replaces the old GuardExceededError + isAbortError ladder. Converting
// any abort to a Failure here would (a) hide a guard trip so the block appears
// to succeed over budget, and (b) let a cancel limp onward / surface as a
// logged ERROR the REPL can't recognize. See lib/runtime/errors.ts (§5).
if (__error instanceof AgencyAbort) {
  // An abort stopped this function. It does not throw past its own frame:
  // it RETURNS an AbortedResult — a marker plus this frame's saved draft,
  // if it saved one. The caller's post-call check spots the marker and
  // stops too, so the abort travels up the stack as a plain value, the
  // same way interrupts do. See lib/runtime/abortedResult.ts.
  return AbortedResult.fromError(__run.log, __error, __stack, "noArgumentCalls");
}
// Surface the underlying exception via logger + statelog before
// converting to a Failure. Without this, a caller that doesn't
// inspect the result (the common case for void side-effect calls)
// silently loses the error — a debugging nightmare. See the
// recordAlwaysScoped bug debugged in
// https://ampcode.com/threads/T-019e7a3a-edfa-74d6-917a-255c31bf8491.
{
  const __errMsg = __error instanceof Error ? __error.message : String(__error);
  const __errStack = __error instanceof Error && __error.stack ? __error.stack : "";
  const __log = __createLogger(__ctx.logLevel);
  __log.error("Function " + "noArgumentCalls" + " threw an exception (converted to Failure): " + __errMsg);
  if (__errStack) __log.error(__errStack);
  __run.log?.error?.({
    errorType: "runtimeError",
    message: __errMsg,
    functionName: "noArgumentCalls",
  });
}
return runtimeFailure(__error, {
  checkpoint: __run.ctx.getResultCheckpoint(),
  destructiveRan: __activation.__destructiveRan,
  functionName: "noArgumentCalls",
  args: __stack.args,
});

  } finally {
    __run.stack.release(__stack)
    if (__functionCompleted) {
      await callHook(__run, {
        name: "onFunctionEnd",
        data: {
          functionName: "noArgumentCalls",
          timeTaken: performance.now() - __funcStartTime
        }
      })
    }
  }
}
export const noArgumentCalls = __AgencyFunction.create({
  name: "noArgumentCalls",
  module: "tryArguments.agency",
  sourceFile: __sourceFile,
  fn: __noArgumentCalls_impl,
  params: [],
  toolDefinition: {
    name: "noArgumentCalls",
    description: "No description provided.",
    schema: z.object({})
  },
  exported: false
}, __toolRegistry);
async function __noArgumentCallsUnderWith_impl(__run: __Run) {
  const __setupData = setupFunction(__run);
  const __stack = __setupData.stack;
const __step = __setupData.step;
const __self = __setupData.self;
const __activation = __self;
const __ctx = __run.ctx;
let __forked;
let __functionCompleted = false;
  claimFrameForScope(__stack, "noArgumentCallsUnderWith", "tryArguments.agency", __run.log);
  if (!__run.globals.isInitialized("tryArguments.agency")) {
    await __initializeGlobals(__run)
  }
  let __funcStartTime: number = performance.now();
  __takeArgOverrides(__ctx, __stack, [])
  const runner = new Runner(__ctx, __stack, { state: __stack, moduleId: "tryArguments.agency", scopeName: "noArgumentCallsUnderWith", stack: __run.stack, threads: __setupData.threads });
  try {
    await __withChildRun(__run, {
      ctx: __ctx,
      stack: __setupData.stateStack,
      threads: __setupData.threads
    }, "its body", async (__run) => {
      await runner.hook(0, __run, async (__run) => {
__activation.__destructiveRan = __activation.__destructiveRan ?? false;
await callHook(__run, {
          name: "onFunctionStart",
          data: {
            functionName: "noArgumentCallsUnderWith",
            args: {},
            moduleId: "tryArguments.agency"
          }
        })
      });
      await runner.handle(1, __run, async (__run: __Run, __data: any) => approve(), async (runner, __run) => {
await runner.step(0, __run, async (runner, __run) => {
__stack.locals.r = await __tryCall(__run.log, async () => await __call(__run, add, {
            type: "positional",
            args: [1, 2]
          }), {
            checkpoint: __run.ctx.getResultCheckpoint(),
            functionName: "noArgumentCallsUnderWith",
            args: __stack.args
          });
if (hasInterrupts(__stack.locals.r)) {
            runner.halt(__stack.locals.r)
            return;
          }
if (isAborted(__stack.locals.r)) {
            runner.halt(__stack.locals.r.carryThrough(__run.log, __stack, "noArgumentCallsUnderWith"))
            return;
          }
        });
      });
      await runner.step(2, __run, async (runner, __run) => {
__functionCompleted = true;
runner.halt(__stack.locals.r)
return;
      });
    })
    if (runner.halted) {
      if (isFailure(runner.haltResult)) {
        stampFailureBoundary(runner.haltResult, __activation.__destructiveRan ?? false)
      }
      return runner.haltResult;
    }
  } catch (__error) {
    if (__error instanceof RunControlSignal) {
  throw __error;
}
// All aborts — cancellations (Esc / abort) AND guard trips — are now a single
// AgencyAbort carrying an AbortCause, and must propagate untouched. The owning
// guard's `try` converts its own guardTrip; every other abort unwinds. One
// rung replaces the old GuardExceededError + isAbortError ladder. Converting
// any abort to a Failure here would (a) hide a guard trip so the block appears
// to succeed over budget, and (b) let a cancel limp onward / surface as a
// logged ERROR the REPL can't recognize. See lib/runtime/errors.ts (§5).
if (__error instanceof AgencyAbort) {
  // An abort stopped this function. It does not throw past its own frame:
  // it RETURNS an AbortedResult — a marker plus this frame's saved draft,
  // if it saved one. The caller's post-call check spots the marker and
  // stops too, so the abort travels up the stack as a plain value, the
  // same way interrupts do. See lib/runtime/abortedResult.ts.
  return AbortedResult.fromError(__run.log, __error, __stack, "noArgumentCallsUnderWith");
}
// Surface the underlying exception via logger + statelog before
// converting to a Failure. Without this, a caller that doesn't
// inspect the result (the common case for void side-effect calls)
// silently loses the error — a debugging nightmare. See the
// recordAlwaysScoped bug debugged in
// https://ampcode.com/threads/T-019e7a3a-edfa-74d6-917a-255c31bf8491.
{
  const __errMsg = __error instanceof Error ? __error.message : String(__error);
  const __errStack = __error instanceof Error && __error.stack ? __error.stack : "";
  const __log = __createLogger(__ctx.logLevel);
  __log.error("Function " + "noArgumentCallsUnderWith" + " threw an exception (converted to Failure): " + __errMsg);
  if (__errStack) __log.error(__errStack);
  __run.log?.error?.({
    errorType: "runtimeError",
    message: __errMsg,
    functionName: "noArgumentCallsUnderWith",
  });
}
return runtimeFailure(__error, {
  checkpoint: __run.ctx.getResultCheckpoint(),
  destructiveRan: __activation.__destructiveRan,
  functionName: "noArgumentCallsUnderWith",
  args: __stack.args,
});

  } finally {
    __run.stack.release(__stack)
    if (__functionCompleted) {
      await callHook(__run, {
        name: "onFunctionEnd",
        data: {
          functionName: "noArgumentCallsUnderWith",
          timeTaken: performance.now() - __funcStartTime
        }
      })
    }
  }
}
export const noArgumentCallsUnderWith = __AgencyFunction.create({
  name: "noArgumentCallsUnderWith",
  module: "tryArguments.agency",
  sourceFile: __sourceFile,
  fn: __noArgumentCallsUnderWith_impl,
  params: [],
  toolDefinition: {
    name: "noArgumentCallsUnderWith",
    description: "No description provided.",
    schema: z.object({})
  },
  exported: false
}, __toolRegistry);
graph.node("main", async (__state: GraphState) => {
  const __setupData = setupNode({
    state: __state
  });
  const __run = __setupData.run;
  const __stack = __setupData.stack;
const __step = __setupData.step;
const __self = __setupData.self;
const __activation = __self;
const __ctx = __run.ctx;
let __forked;
let __functionCompleted = false;
  claimFrameForScope(__stack, "main", "tryArguments.agency", __run.log);
  const runner = new Runner(__ctx, __stack, { nodeContext: true, state: __stack, moduleId: "tryArguments.agency", scopeName: "main", stack: __run.stack, threads: __setupData.threads });
  return await __enterCallable(__run, "main", [], async (__run) => {
    try {
      await __withChildRun(__run, {
        ctx: __ctx,
        stack: __ctx.stateStack,
        threads: __setupData.threads
      }, "its body", async (__run) => {
        await runner.hook(0, __run, async (__run) => {
await callHook(__run, {
            name: "onNodeStart",
            data: {
              nodeName: "main"
            }
          })
        });
        await runner.step(1, __run, async (runner, __run) => {
__stack.locals.__hoist_0 = await __tryCall(__run.log, async () => await __call(__run, one, {
            type: "positional",
            args: []
          }), undefined, {
            earlier: [],
            isArgument: true
          });
if (hasInterrupts(__stack.locals.__hoist_0)) {
            runner.halt({
              ...__state,
              data: __stack.locals.__hoist_0
            })
            return;
          }
if (isAborted(__stack.locals.__hoist_0)) {
            throw __stack.locals.__hoist_0.toError()
          }
        });
        await runner.step(2, __run, async (runner, __run) => {
__stack.locals.__hoist_1 = await __tryCall(__run.log, async () => await __call(__run, two, {
            type: "positional",
            args: []
          }), undefined, {
            earlier: [__stack.locals.__hoist_0],
            isArgument: true
          });
if (hasInterrupts(__stack.locals.__hoist_1)) {
            runner.halt({
              ...__state,
              data: __stack.locals.__hoist_1
            })
            return;
          }
if (isAborted(__stack.locals.__hoist_1)) {
            throw __stack.locals.__hoist_1.toError()
          }
        });
        await runner.step(3, __run, async (runner, __run) => {
__stack.locals.r = await __tryCall(__run.log, async () => await __call(__run, add, {
            type: "positional",
            args: [__stack.locals.__hoist_0.value, __stack.locals.__hoist_1.value]
          }), undefined, {
            earlier: [__stack.locals.__hoist_0, __stack.locals.__hoist_1]
          });
if (hasInterrupts(__stack.locals.r)) {
            runner.halt({
              ...__state,
              data: __stack.locals.r
            })
            return;
          }
if (isAborted(__stack.locals.r)) {
            throw __stack.locals.r.toError()
          }
        });
        await runner.step(4, __run, async (runner, __run) => {
runner.halt({
            messages: __run.threads,
            data: __stack.locals.r
          })
return;
        });
      })
      if (runner.halted) return runner.haltResult;
      await runner.hook(5, __run, async (__run) => {
await callHook(__run, {
          name: "onNodeEnd",
          data: {
            nodeName: "main",
            data: undefined
          }
        })
      });
      return {
        messages: __run.threads,
        data: undefined
      };
    } catch (__error) {
      if (__error instanceof RunControlSignal) {
        throw __error
      }
      if (__error instanceof AgencyAbort) {
        throw __error
      }
      {
              const __errMsg = __error instanceof Error ? __error.message : String(__error);
              const __errStack = __error instanceof Error && __error.stack ? __error.stack : "";
              const __log = __createLogger(__ctx.logLevel, __ctx.host.settings);
              __log.error(`Node main crashed: ${__errMsg}`);
              if (__errStack) __log.error(__errStack);
              __run.log?.error?.({
                errorType: "runtimeError",
                message: __errMsg,
                functionName: "main",
              });
            }
      return {
        messages: __run.threads,
        data: runtimeFailure(__error, { functionName: "main" })
      };
    }
  }, (__run, __failure) => {
    return {
      messages: __run.threads,
      data: __failure
    };
  });
})
export async function main({ messages: __invocationMessages, callbacks: __invocationCallbacks, config: __invocationConfig, traceId: __invocationTraceId, policy: __invocationPolicy, host: __invocationHost, invocationInput: __invocationInput, abortSignal: __invocationAbortSignal, pauseSignal: __invocationPauseSignal, inputOverride: __invocationInputOverride, logFile: __invocationLogFile, hostConfig: __invocationHostConfig, onJobStarted: __invocationOnJobStarted }: ({ messages?: any; callbacks?: any; invocationInput?: unknown; abortSignal?: AbortSignal; pauseSignal?: AbortSignal } & InvocationOptions) = {}): Promise<RunNodeResult<any>> {
  return runNode({
    ctx: __globalCtx,
    nodeName: "main",
    data: {},
    messages: __invocationMessages,
    callbacks: __invocationCallbacks,
    invocation: {
      config: __invocationConfig,
      traceId: __invocationTraceId,
      policy: __invocationPolicy,
      host: __invocationHost,
      inputOverride: __invocationInputOverride,
      logFile: __invocationLogFile,
      hostConfig: __invocationHostConfig,
      onJobStarted: __invocationOnJobStarted
    },
    input: __invocationInput,
    abortSignal: __invocationAbortSignal,
    pauseSignal: __invocationPauseSignal,
    initializeGlobals: __initializeGlobals
  });
}
export const __mainNodeParams = [];
export const __publicNodes = [];
if (__host.system.isMainModule(import.meta.url)) {
  try {
    const initialState = {
      messages: new ThreadStore(),
      data: {}
    };
    const __result = await runCliEntry({
      nodeNames: ["main"],
      startNode: (nodeName: string) => runNode({
        ctx: __globalCtx,
        nodeName: nodeName,
        data: initialState.data,
        messages: initialState.messages,
        initializeGlobals: __initializeGlobals
      }),
      resume: __resumeFromCheckpoint
    });
    await resolveCliInterrupts(__result, respondToInterrupts)
  } catch (__error: any) {
    await reportBudgetExceededAndExit(__error)
    console.error(`
Agent crashed: ${__error.message}`)
    await flushPendingStatelogPosts()
    throw __error
  }
}
export default graph
export const __sourceMap = {"tryArguments.agency:titleFor":{"1":{"line":1,"col":2}},"tryArguments.agency:toolsFor":{"1":{"line":5,"col":2}},"tryArguments.agency:wrap":{"1":{"line":9,"col":2}},"tryArguments.agency:add":{"1":{"line":13,"col":2}},"tryArguments.agency:one":{"1":{"line":17,"col":2}},"tryArguments.agency:two":{"1":{"line":21,"col":2}},"tryArguments.agency:wipe":{"1":{"line":25,"col":2}},"tryArguments.agency:twoArguments":{"1":{"line":29,"col":20},"2":{"line":29,"col":27},"3":{"line":29,"col":2},"4":{"line":30,"col":2}},"tryArguments.agency:nested":{"1":{"line":34,"col":26},"2":{"line":34,"col":21},"3":{"line":34,"col":2},"4":{"line":35,"col":2}},"tryArguments.agency:withFallback":{"1":{"line":39,"col":20},"2":{"line":39,"col":27},"3":{"line":39,"col":2},"4":{"line":40,"col":2}},"tryArguments.agency:underWith":{"1":{"line":44,"col":2},"2":{"line":45,"col":2},"1.0":{"line":44,"col":20},"1.1":{"line":44,"col":27},"1.2":{"line":44,"col":2}},"tryArguments.agency:destructiveArgument":{"1":{"line":49,"col":21},"2":{"line":49,"col":2},"3":{"line":50,"col":2}},"tryArguments.agency:destructiveCallee":{"1":{"line":54,"col":21},"2":{"line":54,"col":2},"3":{"line":55,"col":2}},"tryArguments.agency:triedLlm":{"1":{"line":59,"col":39},"2":{"line":59,"col":67},"3":{"line":59,"col":2},"4":{"line":60,"col":2}},"tryArguments.agency:noArgumentCalls":{"1":{"line":64,"col":2},"2":{"line":65,"col":2}},"tryArguments.agency:noArgumentCallsUnderWith":{"1":{"line":69,"col":2},"2":{"line":70,"col":2},"1.0":{"line":69,"col":2}},"tryArguments.agency:main":{"1":{"line":74,"col":20},"2":{"line":74,"col":27},"3":{"line":74,"col":2},"4":{"line":75,"col":2}}};