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
    program: "threadsAndSubthreads.agency"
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
  if (__ctx.globals.isInitialized("threadsAndSubthreads.agency")) {
    return;
  }
  __ctx.globals.markInitialized("threadsAndSubthreads.agency")
}
__registerGlobalsInit("threadsAndSubthreads.agency", __initializeGlobals);
async function __registerTopLevelCallbacks(__run) {
  const __ctx = __run.ctx;
}
__registerCallbacksInit("threadsAndSubthreads.agency", __registerTopLevelCallbacks);
__functionRefReviver.registry = __toolRegistry;
async function __foo_impl(__run: __Run) {
  const __setupData = setupFunction(__run);
  const __stack = __setupData.stack;
const __step = __setupData.step;
const __self = __setupData.self;
const __activation = __self;
const __ctx = __run.ctx;
let __forked;
let __functionCompleted = false;
  claimFrameForScope(__stack, "foo", "threadsAndSubthreads.agency", __run.log);
  if (!__run.globals.isInitialized("threadsAndSubthreads.agency")) {
    await __initializeGlobals(__run)
  }
  let __funcStartTime: number = performance.now();
  __takeArgOverrides(__ctx, __stack, [])
  const runner = new Runner(__ctx, __stack, { state: __stack, moduleId: "threadsAndSubthreads.agency", scopeName: "foo", stack: __run.stack, threads: __setupData.threads });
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
            functionName: "foo",
            args: {},
            moduleId: "threadsAndSubthreads.agency"
          }
        })
      });
      await runner.thread(1, __run, "create", async (__run) => ({}), async (runner, __run) => {
await runner.step(0, __run, async (runner, __run) => {
__activation.__removedTools = __activation.__removedTools || [];
__stack.locals.res1 = await runPrompt(__run, {
            prompt: `What are the first 5 prime numbers?`,
            messages: __run.threads.getOrCreateActive(),
            responseFormat: z.object({
              response: z.array(z.number())
            }),
            clientConfig: {},
            maxToolCallRounds: 10,
            removedTools: __activation.__removedTools,
            destructiveSink: __activation,
            checkpointInfo: runner.getCheckpointInfo()
          });
if (__shadow.on) {
            __setTagsAt(__stack.locals, "res1", undefined)
          }
// halt if this is an interrupt
if (hasInterrupts(__stack.locals.res1)) {
            runner.halt(__stack.locals.res1)
            return;
          }
        });
await runner.thread(1, __run, "createSubthread", async (__run) => ({}), async (runner, __run) => {
await runner.step(0, __run, async (runner, __run) => {
__activation.__removedTools = __activation.__removedTools || [];
__stack.locals.res2 = await runPrompt(__run, {
              prompt: `What are the next 2 prime numbers after those?`,
              messages: __run.threads.getOrCreateActive(),
              responseFormat: z.object({
                response: z.array(z.number())
              }),
              clientConfig: {},
              maxToolCallRounds: 10,
              removedTools: __activation.__removedTools,
              destructiveSink: __activation,
              checkpointInfo: runner.getCheckpointInfo()
            });
if (__shadow.on) {
              __setTagsAt(__stack.locals, "res2", undefined)
            }
// halt if this is an interrupt
if (hasInterrupts(__stack.locals.res2)) {
              runner.halt(__stack.locals.res2)
              return;
            }
          });
await runner.thread(1, __run, "createSubthread", async (__run) => ({}), async (runner, __run) => {
await runner.step(0, __run, async (runner, __run) => {
__activation.__removedTools = __activation.__removedTools || [];
__stack.locals.res3 = await runPrompt(__run, {
                prompt: `And what is the sum of all those numbers combined?`,
                messages: __run.threads.getOrCreateActive(),
                responseFormat: z.object({
                  response: z.number()
                }),
                clientConfig: {},
                maxToolCallRounds: 10,
                removedTools: __activation.__removedTools,
                destructiveSink: __activation,
                checkpointInfo: runner.getCheckpointInfo()
              });
if (__shadow.on) {
                __setTagsAt(__stack.locals, "res3", undefined)
              }
// halt if this is an interrupt
if (hasInterrupts(__stack.locals.res3)) {
                runner.halt(__stack.locals.res3)
                return;
              }
            });
          });
await runner.thread(2, __run, "create", async (__run) => ({}), async (runner, __run) => {
await runner.step(0, __run, async (runner, __run) => {
__activation.__removedTools = __activation.__removedTools || [];
__stack.locals.res5 = await runPrompt(__run, {
                prompt: `And what is the sum of all those numbers combined?`,
                messages: __run.threads.getOrCreateActive(),
                responseFormat: z.object({
                  response: z.number()
                }),
                clientConfig: {},
                maxToolCallRounds: 10,
                removedTools: __activation.__removedTools,
                destructiveSink: __activation,
                checkpointInfo: runner.getCheckpointInfo()
              });
if (__shadow.on) {
                __setTagsAt(__stack.locals, "res5", undefined)
              }
// halt if this is an interrupt
if (hasInterrupts(__stack.locals.res5)) {
                runner.halt(__stack.locals.res5)
                return;
              }
            });
          });
        });
await runner.thread(2, __run, "createSubthread", async (__run) => ({}), async (runner, __run) => {
await runner.step(0, __run, async (runner, __run) => {
__activation.__removedTools = __activation.__removedTools || [];
__stack.locals.res4 = await runPrompt(__run, {
              prompt: `And what is the sum of all those numbers combined?`,
              messages: __run.threads.getOrCreateActive(),
              responseFormat: z.object({
                response: z.number()
              }),
              clientConfig: {},
              maxToolCallRounds: 10,
              removedTools: __activation.__removedTools,
              destructiveSink: __activation,
              checkpointInfo: runner.getCheckpointInfo()
            });
if (__shadow.on) {
              __setTagsAt(__stack.locals, "res4", undefined)
            }
// halt if this is an interrupt
if (hasInterrupts(__stack.locals.res4)) {
              runner.halt(__stack.locals.res4)
              return;
            }
          });
        });
      });
      await runner.step(2, __run, async (runner, __run) => {
const __funcResult = await __call(__run, print, {
          type: "positional",
          args: [`res1`, __stack.locals.res1],
          tags: (__shadow.on ? ({
            args: [undefined, __tagsAt(__stack.locals, "res1")]
          }) : (undefined))
        });
if (hasInterrupts(__funcResult)) {
          runner.halt(__funcResult)
          return;
        }
if (isAborted(__funcResult)) {
          runner.halt(__funcResult.carryThrough(__run.log, __stack, "foo"))
          return;
        }
      });
      await runner.step(3, __run, async (runner, __run) => {
const __funcResult = await __call(__run, print, {
          type: "positional",
          args: [`res2`, __stack.locals.res2],
          tags: (__shadow.on ? ({
            args: [undefined, __tagsAt(__stack.locals, "res2")]
          }) : (undefined))
        });
if (hasInterrupts(__funcResult)) {
          runner.halt(__funcResult)
          return;
        }
if (isAborted(__funcResult)) {
          runner.halt(__funcResult.carryThrough(__run.log, __stack, "foo"))
          return;
        }
      });
      await runner.step(4, __run, async (runner, __run) => {
const __funcResult = await __call(__run, print, {
          type: "positional",
          args: [`res3`, __stack.locals.res3],
          tags: (__shadow.on ? ({
            args: [undefined, __tagsAt(__stack.locals, "res3")]
          }) : (undefined))
        });
if (hasInterrupts(__funcResult)) {
          runner.halt(__funcResult)
          return;
        }
if (isAborted(__funcResult)) {
          runner.halt(__funcResult.carryThrough(__run.log, __stack, "foo"))
          return;
        }
      });
      await runner.step(5, __run, async (runner, __run) => {
const __funcResult = await __call(__run, print, {
          type: "positional",
          args: [`res4`, __stack.locals.res4],
          tags: (__shadow.on ? ({
            args: [undefined, __tagsAt(__stack.locals, "res4")]
          }) : (undefined))
        });
if (hasInterrupts(__funcResult)) {
          runner.halt(__funcResult)
          return;
        }
if (isAborted(__funcResult)) {
          runner.halt(__funcResult.carryThrough(__run.log, __stack, "foo"))
          return;
        }
      });
      await runner.step(6, __run, async (runner, __run) => {
const __funcResult = await __call(__run, print, {
          type: "positional",
          args: [`res5`, __stack.locals.res5],
          tags: (__shadow.on ? ({
            args: [undefined, __tagsAt(__stack.locals, "res5")]
          }) : (undefined))
        });
if (hasInterrupts(__funcResult)) {
          runner.halt(__funcResult)
          return;
        }
if (isAborted(__funcResult)) {
          runner.halt(__funcResult.carryThrough(__run.log, __stack, "foo"))
          return;
        }
      });
    })
    runner.refuseSkippedCalls(__run);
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
  return AbortedResult.fromError(__run.log, __error, __stack, "foo");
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
  __log.error("Function " + "foo" + " threw an exception (converted to Failure): " + __errMsg);
  if (__errStack) __log.error(__errStack);
  __run.log?.error?.({
    errorType: "runtimeError",
    message: __errMsg,
    functionName: "foo",
  });
}
return runtimeFailure(__error, {
  checkpoint: __run.ctx.getResultCheckpoint(),
  destructiveRan: __activation.__destructiveRan,
  functionName: "foo",
  args: __stack.args,
});

  } finally {
    __run.stack.release(__stack)
    if (__functionCompleted) {
      await callHook(__run, {
        name: "onFunctionEnd",
        data: {
          functionName: "foo",
          timeTaken: performance.now() - __funcStartTime
        }
      })
    }
  }
}
export const foo = __AgencyFunction.create({
  name: "foo",
  module: "threadsAndSubthreads.agency",
  sourceFile: __sourceFile,
  fn: __foo_impl,
  params: [],
  toolDefinition: {
    name: "foo",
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
  claimFrameForScope(__stack, "main", "threadsAndSubthreads.agency", __run.log);
  const runner = new Runner(__ctx, __stack, { nodeContext: true, state: __stack, moduleId: "threadsAndSubthreads.agency", scopeName: "main", stack: __run.stack, threads: __setupData.threads });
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
        await runner.thread(1, __run, "create", async (__run) => ({}), async (runner, __run) => {
await runner.step(0, __run, async (runner, __run) => {
__activation.__removedTools = __activation.__removedTools || [];
__stack.locals.res1 = await runPrompt(__run, {
              prompt: `What are the first 5 prime numbers?`,
              messages: __run.threads.getOrCreateActive(),
              responseFormat: z.object({
                response: z.array(z.number())
              }),
              clientConfig: {},
              maxToolCallRounds: 10,
              removedTools: __activation.__removedTools,
              destructiveSink: __activation,
              checkpointInfo: runner.getCheckpointInfo()
            });
if (__shadow.on) {
              __setTagsAt(__stack.locals, "res1", undefined)
            }
// halt if this is an interrupt
if (hasInterrupts(__stack.locals.res1)) {
              runner.halt({
                messages: __run.threads,
                data: __stack.locals.res1
              })
              return;
            }
          });
await runner.thread(1, __run, "createSubthread", async (__run) => ({}), async (runner, __run) => {
await runner.step(0, __run, async (runner, __run) => {
__activation.__removedTools = __activation.__removedTools || [];
__stack.locals.res2 = await runPrompt(__run, {
                prompt: `What are the next 2 prime numbers after those?`,
                messages: __run.threads.getOrCreateActive(),
                responseFormat: z.object({
                  response: z.array(z.number())
                }),
                clientConfig: {},
                maxToolCallRounds: 10,
                removedTools: __activation.__removedTools,
                destructiveSink: __activation,
                checkpointInfo: runner.getCheckpointInfo()
              });
if (__shadow.on) {
                __setTagsAt(__stack.locals, "res2", undefined)
              }
// halt if this is an interrupt
if (hasInterrupts(__stack.locals.res2)) {
                runner.halt({
                  messages: __run.threads,
                  data: __stack.locals.res2
                })
                return;
              }
            });
await runner.thread(1, __run, "createSubthread", async (__run) => ({}), async (runner, __run) => {
await runner.step(0, __run, async (runner, __run) => {
__activation.__removedTools = __activation.__removedTools || [];
__stack.locals.res3 = await runPrompt(__run, {
                  prompt: `And what is the sum of all those numbers combined?`,
                  messages: __run.threads.getOrCreateActive(),
                  responseFormat: z.object({
                    response: z.number()
                  }),
                  clientConfig: {},
                  maxToolCallRounds: 10,
                  removedTools: __activation.__removedTools,
                  destructiveSink: __activation,
                  checkpointInfo: runner.getCheckpointInfo()
                });
if (__shadow.on) {
                  __setTagsAt(__stack.locals, "res3", undefined)
                }
// halt if this is an interrupt
if (hasInterrupts(__stack.locals.res3)) {
                  runner.halt({
                    messages: __run.threads,
                    data: __stack.locals.res3
                  })
                  return;
                }
              });
            });
await runner.thread(2, __run, "create", async (__run) => ({}), async (runner, __run) => {
await runner.step(0, __run, async (runner, __run) => {
__activation.__removedTools = __activation.__removedTools || [];
__stack.locals.res5 = await runPrompt(__run, {
                  prompt: `And what is the sum of all those numbers combined?`,
                  messages: __run.threads.getOrCreateActive(),
                  responseFormat: z.object({
                    response: z.number()
                  }),
                  clientConfig: {},
                  maxToolCallRounds: 10,
                  removedTools: __activation.__removedTools,
                  destructiveSink: __activation,
                  checkpointInfo: runner.getCheckpointInfo()
                });
if (__shadow.on) {
                  __setTagsAt(__stack.locals, "res5", undefined)
                }
// halt if this is an interrupt
if (hasInterrupts(__stack.locals.res5)) {
                  runner.halt({
                    messages: __run.threads,
                    data: __stack.locals.res5
                  })
                  return;
                }
              });
            });
          });
await runner.thread(2, __run, "createSubthread", async (__run) => ({}), async (runner, __run) => {
await runner.step(0, __run, async (runner, __run) => {
__activation.__removedTools = __activation.__removedTools || [];
__stack.locals.res4 = await runPrompt(__run, {
                prompt: `And what is the sum of all those numbers combined?`,
                messages: __run.threads.getOrCreateActive(),
                responseFormat: z.object({
                  response: z.number()
                }),
                clientConfig: {},
                maxToolCallRounds: 10,
                removedTools: __activation.__removedTools,
                destructiveSink: __activation,
                checkpointInfo: runner.getCheckpointInfo()
              });
if (__shadow.on) {
                __setTagsAt(__stack.locals, "res4", undefined)
              }
// halt if this is an interrupt
if (hasInterrupts(__stack.locals.res4)) {
                runner.halt({
                  messages: __run.threads,
                  data: __stack.locals.res4
                })
                return;
              }
            });
          });
        });
        await runner.step(2, __run, async (runner, __run) => {
const __funcResult = await __call(__run, print, {
            type: "positional",
            args: [`res1`, __stack.locals.res1],
            tags: (__shadow.on ? ({
              args: [undefined, __tagsAt(__stack.locals, "res1")]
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
        await runner.step(3, __run, async (runner, __run) => {
const __funcResult = await __call(__run, print, {
            type: "positional",
            args: [`res2`, __stack.locals.res2],
            tags: (__shadow.on ? ({
              args: [undefined, __tagsAt(__stack.locals, "res2")]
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
        await runner.step(4, __run, async (runner, __run) => {
const __funcResult = await __call(__run, print, {
            type: "positional",
            args: [`res3`, __stack.locals.res3],
            tags: (__shadow.on ? ({
              args: [undefined, __tagsAt(__stack.locals, "res3")]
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
        await runner.step(5, __run, async (runner, __run) => {
const __funcResult = await __call(__run, print, {
            type: "positional",
            args: [`res4`, __stack.locals.res4],
            tags: (__shadow.on ? ({
              args: [undefined, __tagsAt(__stack.locals, "res4")]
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
            args: [`res5`, __stack.locals.res5],
            tags: (__shadow.on ? ({
              args: [undefined, __tagsAt(__stack.locals, "res5")]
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
export const __sourceMap = {"threadsAndSubthreads.agency:foo":{"1":{"line":1,"col":2},"2":{"line":16,"col":2},"3":{"line":17,"col":2},"4":{"line":18,"col":2},"5":{"line":19,"col":2},"6":{"line":20,"col":2},"1.0":{"line":2,"col":4},"1.1.0":{"line":4,"col":6},"1.1.1.0":{"line":6,"col":8},"1.1.1":{"line":5,"col":6},"1.1.2.0":{"line":9,"col":8},"1.1.2":{"line":8,"col":6},"1.1":{"line":3,"col":4},"1.2.0":{"line":13,"col":6},"1.2":{"line":12,"col":4}},"threadsAndSubthreads.agency:main":{"1":{"line":24,"col":2},"2":{"line":39,"col":2},"3":{"line":40,"col":2},"4":{"line":41,"col":2},"5":{"line":42,"col":2},"6":{"line":43,"col":2},"1.0":{"line":25,"col":4},"1.1.0":{"line":27,"col":6},"1.1.1.0":{"line":29,"col":8},"1.1.1":{"line":28,"col":6},"1.1.2.0":{"line":32,"col":8},"1.1.2":{"line":31,"col":6},"1.1":{"line":26,"col":4},"1.2.0":{"line":36,"col":6},"1.2":{"line":35,"col":4}}};