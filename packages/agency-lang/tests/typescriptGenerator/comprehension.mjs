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
  __registerStaticInit, __registerGlobalsInit, __registerCallbacksInit, __registerSecretsRestore, __declareSecret, __restoreSecret, __awaitStaticInit, __awaitGlobalsInit, __registerAlwaysScope, __enterCallable,
  registerModuleFingerprint as __registerModuleFingerprint,
  head, tail, empty,
  success, failure, runtimeFailure, isSuccess, isFailure, stampFailureBoundary, markDestructiveWork, __pipeBind, __tryCall, __tryCallWithTags, __catchResult, __catchResultWithTags, __eq, __nn, __requireLength, __asyncDone, __asyncFinished,
  Schema, __validateType, __invalidArgument, __validateChain, __validateChainRecursive, __withUseSiteValidators, __coarseTypeTest, __checkParams, __schemaCheck, __descriptorCheck, __paramSchema, __storeArguments, __shadow, __tagsAt, __setTagsAt, __copyFieldTags, __literalTags, __returnTags, __clearTagsOnAssign, __copyTagsOnAssign, __takeArgOverrides, __rebindParameters, __releaseRebind,
  AgencyFunction as __AgencyFunction, UNSET as __UNSET,
  __call, __callMethod, __callWithTags, __callMethodWithTags, withRun as __withRun, withChildRun as __withChildRun, detachedRun as __detachedRun, runInBootstrapFrame as __runInBootstrapFrame,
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
    program: "comprehension.agency"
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
  if (__ctx.globals.isInitialized("comprehension.agency")) {
    return;
  }
  __ctx.globals.markInitialized("comprehension.agency")
}
__registerGlobalsInit("comprehension.agency", __initializeGlobals);
async function __registerTopLevelCallbacks(__run) {
  const __ctx = __run.ctx;
}
__registerCallbacksInit("comprehension.agency", __registerTopLevelCallbacks);
__functionRefReviver.registry = __toolRegistry;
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
  claimFrameForScope(__stack, "main", "comprehension.agency", __run.log);
  const runner = new Runner(__ctx, __stack, { nodeContext: true, state: __stack, moduleId: "comprehension.agency", scopeName: "main", stack: __run.stack, threads: __setupData.threads });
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
__stack.locals.nums = [1, 2, 3, 4];
if (__shadow.on) {
            __setTagsAt(__stack.locals, "nums", undefined)
          }
        });
        await runner.step(2, __run, async (runner, __run) => {
const [__value, __valueTags] = await __callWithTags(__run, map, {
            type: "named",
            positionalArgs: [__stack.locals.nums],
            namedArgs: {},
            blockArg: __AgencyFunction.create({ name: "__block_0", module: "comprehension.agency", fn: async (__run: __Run, n: any) => {
              const __bsetup = setupFunction(__run);
const __bstack = __bsetup.stack;
const __self = __bstack.locals;
const __bframe___block_0 = __bstack;
// Claim site: this block just pulled its frame via setupFunction. A
// mismatched claim on resume replay is a frame desync and throws.
claimFrameForScope(__bstack, "__block_0", "comprehension.agency", __run.log);
__storeArguments(__bstack, { "n": n,  }, [], __run.callRecord?.argTags);
const runner = new Runner(__ctx, __bstack, { state: __bstack, moduleId: "comprehension.agency", scopeName: "__block_0", stack: __run.stack, threads: __run.threads });
try {
await runner.step(0, __run, async (runner, __run) => {
runner.halt(__bstack.args.n * 2)
return;
  });
runner.refuseSkippedCalls(__run);
return runner.halted ? runner.haltResult : undefined;
} catch (__blockError) {
// An abort stopped this block. Like a function, the block returns an
// AbortedResult instead of throwing on: the marker plus the block's own
// saved draft. This is how a saveDraft placed directly inside a guard
// block reaches the guard. Other errors keep throwing as before.
if (__blockError instanceof AgencyAbort) {
  return AbortedResult.fromError(__run.log, __blockError, __bstack, "__block_0");
}
throw __blockError;
} finally {
// Release this block's own frame from the SAME stack `setupFunction`
// pushed onto (`__bsetup.stateStack`), NOT `__ctx.stateStack`. When this
// block runs inside a parallel/fork/race branch (e.g. as a callback
// fired from `onToolCallEnd` during runPrompt's tool dispatch), the
// run's stack is the branch stack — distinct from `__ctx.stateStack`.
// Popping `__ctx.stateStack` would corrupt the parent's frame chain
// (the parent's runPrompt frame disappears, the next iteration's
// `pr.parallel` reads `lastFrame()` as undefined, and crashes with
// "Cannot read properties of undefined (reading 'getOrCreateBranch')").
// By identity, not a top-of-stack pop: another scope may be running on
// this stack at the same time (StateStack.release).
__bsetup.stateStack.release(__bstack);
}
            }, params: [{ name: "n", hasDefault: false, defaultValue: undefined, variadic: false }], toolDefinition: null }, __toolRegistry),
            tags: (__shadow.on ? ({
              args: [__tagsAt(__stack.locals, "nums")]
            }) : (undefined))
          });
__stack.locals.doubled = __value;
if (__shadow.on) {
            __setTagsAt(__stack.locals, "doubled", __valueTags)
          }
if (hasInterrupts(__stack.locals.doubled)) {
            runner.halt({
              ...__state,
              data: __stack.locals.doubled
            })
            return;
          }
if (isAborted(__stack.locals.doubled)) {
            throw __stack.locals.doubled.toError()
          }
        });
        await runner.step(3, __run, async (runner, __run) => {
const [__value, __valueTags] = await __callWithTags(__run, filter, {
            type: "named",
            positionalArgs: [__stack.locals.nums],
            namedArgs: {},
            blockArg: __AgencyFunction.create({ name: "__block_1", module: "comprehension.agency", fn: async (__run: __Run, n: any) => {
              const __bsetup = setupFunction(__run);
const __bstack = __bsetup.stack;
const __self = __bstack.locals;
const __bframe___block_1 = __bstack;
// Claim site: this block just pulled its frame via setupFunction. A
// mismatched claim on resume replay is a frame desync and throws.
claimFrameForScope(__bstack, "__block_1", "comprehension.agency", __run.log);
__storeArguments(__bstack, { "n": n,  }, [], __run.callRecord?.argTags);
const runner = new Runner(__ctx, __bstack, { state: __bstack, moduleId: "comprehension.agency", scopeName: "__block_1", stack: __run.stack, threads: __run.threads });
try {
await runner.step(0, __run, async (runner, __run) => {
runner.halt(__eq(__bstack.args.n % 2, 0))
return;
  });
runner.refuseSkippedCalls(__run);
return runner.halted ? runner.haltResult : undefined;
} catch (__blockError) {
// An abort stopped this block. Like a function, the block returns an
// AbortedResult instead of throwing on: the marker plus the block's own
// saved draft. This is how a saveDraft placed directly inside a guard
// block reaches the guard. Other errors keep throwing as before.
if (__blockError instanceof AgencyAbort) {
  return AbortedResult.fromError(__run.log, __blockError, __bstack, "__block_1");
}
throw __blockError;
} finally {
// Release this block's own frame from the SAME stack `setupFunction`
// pushed onto (`__bsetup.stateStack`), NOT `__ctx.stateStack`. When this
// block runs inside a parallel/fork/race branch (e.g. as a callback
// fired from `onToolCallEnd` during runPrompt's tool dispatch), the
// run's stack is the branch stack — distinct from `__ctx.stateStack`.
// Popping `__ctx.stateStack` would corrupt the parent's frame chain
// (the parent's runPrompt frame disappears, the next iteration's
// `pr.parallel` reads `lastFrame()` as undefined, and crashes with
// "Cannot read properties of undefined (reading 'getOrCreateBranch')").
// By identity, not a top-of-stack pop: another scope may be running on
// this stack at the same time (StateStack.release).
__bsetup.stateStack.release(__bstack);
}
            }, params: [{ name: "n", hasDefault: false, defaultValue: undefined, variadic: false }], toolDefinition: null }, __toolRegistry),
            tags: (__shadow.on ? ({
              args: [__tagsAt(__stack.locals, "nums")]
            }) : (undefined))
          });
__stack.locals.__hoist_0 = __value;
if (__shadow.on) {
            __setTagsAt(__stack.locals, "__hoist_0", __valueTags)
          }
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
        await runner.step(4, __run, async (runner, __run) => {
const [__value, __valueTags] = await __callWithTags(__run, map, {
            type: "named",
            positionalArgs: [__stack.locals.__hoist_0],
            namedArgs: {},
            blockArg: __AgencyFunction.create({ name: "__block_2", module: "comprehension.agency", fn: async (__run: __Run, n: any) => {
              const __bsetup = setupFunction(__run);
const __bstack = __bsetup.stack;
const __self = __bstack.locals;
const __bframe___block_2 = __bstack;
// Claim site: this block just pulled its frame via setupFunction. A
// mismatched claim on resume replay is a frame desync and throws.
claimFrameForScope(__bstack, "__block_2", "comprehension.agency", __run.log);
__storeArguments(__bstack, { "n": n,  }, [], __run.callRecord?.argTags);
const runner = new Runner(__ctx, __bstack, { state: __bstack, moduleId: "comprehension.agency", scopeName: "__block_2", stack: __run.stack, threads: __run.threads });
try {
await runner.step(0, __run, async (runner, __run) => {
if (__shadow.on) {
      __returnTags(__run.callRecord, __tagsAt(__bstack.args, "n"))
    }
runner.halt(__bstack.args.n)
return;
  });
runner.refuseSkippedCalls(__run);
return runner.halted ? runner.haltResult : undefined;
} catch (__blockError) {
// An abort stopped this block. Like a function, the block returns an
// AbortedResult instead of throwing on: the marker plus the block's own
// saved draft. This is how a saveDraft placed directly inside a guard
// block reaches the guard. Other errors keep throwing as before.
if (__blockError instanceof AgencyAbort) {
  return AbortedResult.fromError(__run.log, __blockError, __bstack, "__block_2");
}
throw __blockError;
} finally {
// Release this block's own frame from the SAME stack `setupFunction`
// pushed onto (`__bsetup.stateStack`), NOT `__ctx.stateStack`. When this
// block runs inside a parallel/fork/race branch (e.g. as a callback
// fired from `onToolCallEnd` during runPrompt's tool dispatch), the
// run's stack is the branch stack — distinct from `__ctx.stateStack`.
// Popping `__ctx.stateStack` would corrupt the parent's frame chain
// (the parent's runPrompt frame disappears, the next iteration's
// `pr.parallel` reads `lastFrame()` as undefined, and crashes with
// "Cannot read properties of undefined (reading 'getOrCreateBranch')").
// By identity, not a top-of-stack pop: another scope may be running on
// this stack at the same time (StateStack.release).
__bsetup.stateStack.release(__bstack);
}
            }, params: [{ name: "n", hasDefault: false, defaultValue: undefined, variadic: false }], toolDefinition: null }, __toolRegistry),
            tags: (__shadow.on ? ({
              args: [__tagsAt(__stack.locals, "__hoist_0")]
            }) : (undefined))
          });
__stack.locals.evens = __value;
if (__shadow.on) {
            __setTagsAt(__stack.locals, "evens", __valueTags)
          }
if (hasInterrupts(__stack.locals.evens)) {
            runner.halt({
              ...__state,
              data: __stack.locals.evens
            })
            return;
          }
if (isAborted(__stack.locals.evens)) {
            throw __stack.locals.evens.toError()
          }
        });
        await runner.step(5, __run, async (runner, __run) => {
const __funcResult = await __call(__run, print, {
            type: "positional",
            args: [__stack.locals.doubled],
            tags: (__shadow.on ? ({
              args: [__tagsAt(__stack.locals, "doubled")]
            }) : (undefined))
          });
if (hasInterrupts(__funcResult)) {
            runner.halt({
              ...__state,
              data: __funcResult
            })
            return;
          }
if (isAborted(__funcResult)) {
            throw __funcResult.toError()
          }
        });
        await runner.step(6, __run, async (runner, __run) => {
const __funcResult = await __call(__run, print, {
            type: "positional",
            args: [__stack.locals.evens],
            tags: (__shadow.on ? ({
              args: [__tagsAt(__stack.locals, "evens")]
            }) : (undefined))
          });
if (hasInterrupts(__funcResult)) {
            runner.halt({
              ...__state,
              data: __funcResult
            })
            return;
          }
if (isAborted(__funcResult)) {
            throw __funcResult.toError()
          }
        });
      })
      runner.refuseSkippedCalls(__run);
      if (runner.halted) return runner.haltResult;
      await runner.hook(7, __run, async (__run) => {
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
export const __sourceMap = {"comprehension.agency:main":{"1":{"line":1,"col":2},"2":{"line":2,"col":2},"3":{"line":3,"col":16},"4":{"line":3,"col":2},"5":{"line":4,"col":2},"6":{"line":5,"col":2}},"comprehension.agency:__block_0":{"0":{"line":2,"col":18}},"comprehension.agency:__block_1":{"0":{"line":3,"col":16}},"comprehension.agency:__block_2":{"0":{"line":3,"col":16}}};