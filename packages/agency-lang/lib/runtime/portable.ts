// Every export of the runtime that both platforms share. The two entry
// points, index.ts (Node) and browser.ts, re-export all of this and add the
// names that differ by platform. Nothing here imports a Node module or a
// file on NODE_ONLY in eslint.node-exceptions.mjs.
export type {
  GraphState,
  Rejected,
  Approved,
  HandlerFn,
  RunNodeResult,
  RunNodeCoreResult,
  NodeReturnValue,
} from "./types.js";
export type { Interrupt, InterruptResponse } from "./interrupts.js";

// The four names the generated header used to import from the package's main
// entry. That entry also exports the compiler, so importing it pulled the
// parser and type checker into every compiled program. Generated code imports
// these from here instead.
export { goToNode } from "../simplemachine/graph.js";
export { color } from "../utils/termcolors.js";
export { nanoid } from "nanoid";
export * as smoltalk from "smoltalk";
export type { InvocationOptions } from "./invocationOptions.js";
// The host: what a run takes from its platform. An app builds one and
// passes it through InvocationOptions. See docs/dev/runtime/host.md.
export {
  CAPABILITIES,
  FILE_WRITE_FUNCTIONS,
  PART_CAPABILITY,
  PLATFORM_CAPABILITIES,
  UnsupportedOnHostError,
  makeHost,
  requireCapabilities,
} from "../host/host.js";
export type {
  Capability,
  Entry,
  FileStat,
  Host,
  HostEnv,
  HostFiles,
  HostParts,
  HostRandom,
  HostSettings,
  HostSystem,
  HostTerminal,
  Located,
  OperatingSystem,
  Platform,
  Root,
  WritableFile,
  WriteMode,
  WriteOptions,
} from "../host/host.js";
export { memoryHost } from "../host/memoryHost.js";
export type { MemoryHost, MemoryHostOptions, MemoryHostState } from "../host/memoryHost.js";
export { defaultHost } from "#default-host";
export { RuntimeContext } from "./state/context.js";
export { agency } from "./agency.js";
export type { InterruptOpts, ResumableScope, ResumableScopeOpts } from "./agency.js";
export type { LlmOpts } from "./agencyLlm.js";
export type { CallsiteLocation } from "./asyncContext.js";
/**
 * The exports below are the codegen-internal surface that generated
 * Agency code imports directly. They are NOT recommended for TS
 * helper authors — use the `agency.*` namespace above instead. Kept
 * here because every generated `prog.ts` references them via
 * `agency-lang/runtime`.
 */
export {
  getRuntimeContext,
  currentRun,
  callPlain,
  runInTestContext,
  runWhileModuleLoads as runInBootstrapFrame,
  withRun,
  withChildRun,
  detachedRun,
  assertUsable,
  RunInUseError,
  freshState,
  type Run,
} from "./asyncContext.js";
export { StateStack, State, claimFrameForScope } from "./state/stateStack.js";
export { GlobalStore } from "./state/globalStore.js";
export { MessageThread } from "./state/messageThread.js";
export { ThreadStore } from "./state/threadStore.js";
export { TraceWriter } from "./trace/traceWriter.js";
export type { TraceSink } from "./trace/sinks.js";
export { CallbackSink } from "./trace/sinks.js";
export { FileSink } from "./trace/fileSink.js";
export type { TraceLine, TraceEvent } from "./trace/types.js";

export {
  deepClone,
  deepFreeze,
  extractResponse,
  createReturnObject,
  updateTokenStats,
} from "./utils.js";

export { __UNINIT_STATIC, __readStatic } from "./staticInit.js";
export {
  __registerStaticInit,
  __registerGlobalsInit,
  __registerCallbacksInit,
  __registerSecretsRestore,
  __awaitStaticInit,
  __awaitGlobalsInit,
} from "./crossModuleInitRegistry.js";
export {
  __registerAlwaysScope,
  adoptAlwaysScope,
  alwaysScopeFor,
  allAlwaysScopes,
  sameScopedFields,
} from "./alwaysScope.js";
export type { ScopedField } from "./alwaysScope.js";
export { enterCallable as __enterCallable } from "./capabilities.js";

export { functionRefReviver } from "./revivers/index.js";
// For a host that reads a value out of a stored checkpoint, or edits a copy.
export { storedWithoutIds } from "./revivers/index.js";
export { AgencyFunction, UNSET } from "./agencyFunction.js";
export type { FuncParam, CallType, ToolDefinition, AgencyFunctionOpts } from "./agencyFunction.js";
export { mcpToolToAgencyFunction } from "./mcpTool.js";
export type { McpTool, McpCallTool } from "./mcpTool.js";
export { createTool } from "./createdTool.js";
export type { CreatedTool, CreatedToolDefinition } from "./createdTool.js";
export { invokeLearnedFunction } from "./learnedFunction.js";
export { __call, __callMethod, __callWithTags, __callMethodWithTags } from "./call.js";

export { callHook, registerGlobalHook } from "./hooks.js";
export type { AgencyCallbacks, CallbackMap, CallbackReturn } from "./hooks.js";

export { head, tail, empty, builtinSleep } from "./builtins.js";

export {
  interrupt,
  isInterrupt,
  hasInterrupts,
  reportUnhandledInterrupts,
  isDebugger,
  isRejected,
  isApproved,
  approve,
  reject,
  pass,
  interruptWithHandlers,
  respondToInterrupts,
  respondToInterruptsForServe,
  resumeCliFromCheckpoint,
  resumeFromCheckpoint,
} from "./interrupts.js";
export type { ResumeCliFromCheckpointArgs, ResumeFromCheckpointArgs } from "./interrupts.js";

export { checkPolicy, checkPolicyExplicit, validatePolicy, escapeGlob } from "./policy.js";
export { SANDBOX_RULE, withSandboxRule } from "./sandboxRule.js";

// For a program that shows an interrupt to a person on its own screen:
// what to show, and what a pick means. These do not respond to an
// interrupt; `approve`, `reject` and `respondToInterrupts` do.
export { promptOptions, resolvePromptOption } from "./interruptPromptOptions.js";
export type {
  KnownPicks,
  PromptContext,
  PromptOption,
  PromptScope,
  PromptStep,
  ResolvedPromptOption,
  RulePicks,
} from "./interruptPromptOptions.js";
export { promptContext } from "./interruptPromptContext.js";
export type { PromptDecision } from "./interruptPromptTable.js";

export { isGenerator, handleStreamingResponse } from "./streaming.js";

export { runPrompt } from "./prompt.js";

export { SmoltalkClient } from "./llmClient.js";
export { SimpleOpenAIClient } from "./simpleOpenAIClient.js";
export type { LLMClient, PromptConfig, ToolCall } from "./llmClient.js";
export { DeterministicClient } from "./deterministicClient.js";
export type { LLMMock, ReturnMock, ToolCallMock } from "./deterministicClient.js";
export { fetchMock } from "./fetchMock.js";
export type { FetchMock } from "./fetchMock.js";

export {
  CheckpointError,
  CheckpointCodeChangedError,
  CheckpointFormatError,
  RestoreSignal,
  PauseSignal,
  RunControlSignal,
  AgencyAbort,
  AgencyCancelledError,
  CallDepthExceededError,
  isAbortError,
} from "./errors.js";
export { isPaused, pausedResult } from "./pause.js";
export type { PausedCheckpoint } from "./pause.js";
export { GuardExceededError, isGuardExceededError } from "./guard.js";
export { AbortedResult, isAborted, previewForLog } from "./abortedResult.js";
export type { Guard, GuardJSON } from "./guard.js";
export { CostGuard, TimeGuard, guardFromJSON } from "./guard.js";
export type { RestoreOptions } from "./errors.js";

export {
  checkpoint,
  checkpointFor,
  getCheckpoint,
  getCheckpointFor,
  restore,
  restoreFor,
} from "./checkpoint.js";

export { registerModuleFingerprint, getModuleFingerprint } from "./moduleFingerprintRegistry.js";
export { CheckpointStore, RESULT_ENTRY_LABEL } from "./state/checkpointStore.js";
export { Checkpoint } from "./state/checkpointStore.js";
export { verifyCheckpointChecksum } from "./checkpointChecksum.js";
export { CheckpointKeyTooShortError } from "./signing.js";

export {
  setupNode,
  setupFunction,
  runNode,
  runExportedFunction,
  runNodeForServe,
  runExportedFunctionForServe,
} from "./node.js";
export type { RunUsage, ServedInvocationOutcome, UsageEntry } from "./invocationUsage.js";
export { reportBudgetExceededAndExit, formatBudgetExceeded } from "./budgetExit.js";
export { flushPendingStatelogPosts } from "../statelogSender.js";
export { exitProcess } from "./exitProcess.js";
export { Runner } from "./runner.js";

export { rewindFrom, applyOverrides } from "./rewind.js";
export {
  applyLocalOverrides,
  applyResumeEdits,
  applyRestoreOverrides,
  restoreForResume,
} from "./resumeSetup.js";
export type { ResumeOverrides, ResumeMetadata, ResumeRequest, ResumeEdits } from "./resumeSetup.js";
export {
  patchCheckpoint,
  checkpointEditSchema,
  checkpointEditsSchema,
} from "./state/checkpointPatch/index.js";
export type { CheckpointEdit, StopAt, PatchResult } from "./state/checkpointPatch/index.js";
// Generated modules name these types on the values they export, so a
// project that writes declaration files can refer to them through
// `agency-lang/runtime` instead of a path into `dist/` (TS2883).
export type { SimpleMachine } from "../simplemachine/index.js";
export { CheckpointEditError } from "./errors.js";

export { debugStep } from "./debugger.js";

export {
  success,
  failure,
  runtimeFailure,
  isSuccess,
  isFailure,
  stampFailureBoundary,
  markDestructiveWork,
  __pipeBind,
  __tryCall,
  __tryCallWithTags,
  __catchResult,
  __catchResultWithTags,
} from "./result.js";
export type { ResultValue, ResultSuccess, ResultFailure, SkippedFunction } from "./result.js";
export { acceptsFailures } from "./failurePropagation.js";
export { Schema, __validateType } from "./schema.js";
export { __invalidArgument } from "./invalidArgument.js";
export { __coarseTypeTest } from "./typeTest.js";
export { __checkParams, __descriptorCheck, __schemaCheck } from "./paramChecks.js";
export { __paramSchema } from "./paramSchema.js";
export { __takeArgOverrides } from "./argOverrides.js";
export { __storeArguments } from "./storeArguments.js";
export {
  shadow as __shadow,
  tagsAt as __tagsAt,
  setTagsAt as __setTagsAt,
  copyFieldTags as __copyFieldTags,
  literalTags as __literalTags,
  returnTags as __returnTags,
  clearTagsOnAssign as __clearTagsOnAssign,
  copyTagsOnAssign as __copyTagsOnAssign,
} from "./state/shadowMetadata.js";
export { declareSecret as __declareSecret, restoreSecret as __restoreSecret } from "./secrets.js";
export { __rebindParameters, __releaseRebind } from "./rebind.js";
export type { RebindSpec } from "./rebind.js";
export type { CheckOutcome, ParamCheck, ParamChecks } from "./paramChecks.js";
export { __eq } from "./eq.js";
export { __requireLength } from "./requireLength.js";
export { __nn } from "./nn.js";
export { __asyncDone, __asyncFinished } from "./asyncJoin.js";
export {
  __validateChain,
  __validateChainRecursive,
  __withUseSiteValidators,
} from "./validateChain.js";
export type {
  AgencyValidator,
  TypeValidationDescriptor,
  RecursiveValidationOpts,
} from "./validateChain.js";
export { createLogger } from "../logger.js";
export type { LogLevel, Logger } from "../logger.js";
