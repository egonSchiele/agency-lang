import path from "#path";
import { nanoid } from "nanoid";
import { expandPath } from "../../stdlib/expandPath.js";
import { SmolConfig } from "smoltalk";
import type { DebuggerState } from "../../debugger/debuggerState.js";
import type { LogLevel } from "../../logger.js";
import type { TrustedModules } from "../../compiler/trustedModules.js";
import { SimpleMachine } from "../../simplemachine/index.js";
import { StatelogClient, StatelogConfig, type RootLog } from "../../statelogClient.js";
import {
  newKeptLogWriters,
  writerForRun,
  type KeptLogWriters,
} from "../../statelog/threadMessages/writers.js";
import { nativeTypeReplacer, nativeTypeReviver } from "../revivers/index.js";
import type { CoverageCollector } from "../coverageCollector.js";
import { newCoverageCollector } from "#platform";
import { AgencyCancelledError, makeAbortCause } from "../errors.js";
import type { AbortCause } from "../errors.js";
import type { Clock } from "../clock.js";
import { defaultHost } from "#default-host";
import { requireCapabilities, withClock, type Host, type ParentChannel } from "../../host/host.js";
import { resolvePolicyDirs } from "../policyDirs.js";
import type { Policy, PolicyDirs } from "../policy.js";
import { DEFAULT_MAX_CALL_DEPTH } from "../callDepth.js";
import { InvocationUsageMeter } from "../invocationUsage.js";
import { getSubprocessRunInfo } from "../subprocessRunInfo.js";
import type { AgencyCallbacks } from "../hooks.js";
import { logReceivers } from "../logReceivers.js";
import type { InterruptResponse } from "../interrupts.js";
import { LLMClient, SmoltalkClient } from "../llmClient.js";
import { DeterministicClient } from "../deterministicClient.js";
import { mergeLlmConfig, type CallConfig } from "../llmConfig.js";
import { MemoryManager } from "../memory/manager.js";
import { MemoryFrame } from "../memory/frame.js";
import { getOrCreateStore } from "../memory/registry.js";
import type { MemoryConfig } from "../memory/types.js";
import { GlobalStore } from "../state/globalStore.js";
import { StateStack } from "../state/stateStack.js";
import { TraceWriter } from "../trace/traceWriter.js";
import { mergeHeldJobs, type HeldJob } from "../jobs/heldJobs.js";
import { mergeHeldConnections, type HeldConnection } from "../connections/heldConnections.js";
import type { TraceConfig } from "../trace/types.js";
import type { HandlerEntry, HandlerFn, RunHandlerFn } from "../types.js";
import { callPlain } from "../asyncContext.js";
import {
  applyRuntimeConfigOverridesToContextArgs,
  getRuntimeConfigOverrides,
  type RuntimeContextConstructorArgs,
} from "../configOverrides.js";
import type { ResolvedInvocation } from "../invocationOptions.js";
import {
  DEFAULT_UNANSWERED_CHILD_INTERRUPTS,
  readConfigOverrides,
  TRACE_ID_ENV,
  type UnansweredChildInterrupts,
} from "../../config/config.js";
import type { Checkpoint } from "./checkpointStore.js";
import { CheckpointStore, RESULT_ENTRY_LABEL } from "./checkpointStore.js";
import { reportWaits, type OpenWait } from "../waits.js";

/** See `RuntimeContext.debugSlot`. `waits` is what the module's runs are
 *  waiting on right now, kept with or without a debugger (`waits.ts`). */
export type DebugSlot = { state: DebuggerState | null; waits: OpenWait[] };

/** The log file an invocation named, as one absolute path: a leading `~`
 *  is the host's home directory, and any other relative path is under the
 *  host's working directory, which is where the run's own file reads
 *  resolve it. */
function absoluteLogFile(logFile: string, host: Host): string {
  return path.resolve(host.system.cwd(), expandPath(logFile, host.system.homeDir()));
}

/**
 * Process-wide singleton CoverageCollector used when AGENCY_COVERAGE is set.
 * One collector per process — multiple RuntimeContext instances created within
 * the same process all share it, and a single exit listener on the host
 * writes the merged data once. AGENCY_COVERAGE_OUTDIR is set by the CLI from
 * agency.json's coverage.outDir; defaults to ".coverage" otherwise.
 */
let _processCoverageCollector: CoverageCollector | null = null;
function getProcessCoverageCollector(host: Host): CoverageCollector | null {
  if (_processCoverageCollector) return _processCoverageCollector;
  const collector = newCoverageCollector();
  if (collector === null) {
    return null;
  }
  _processCoverageCollector = collector;
  const outDir = host.settings.read("AGENCY_COVERAGE_OUTDIR") ?? ".coverage";
  host.system.onExit(() => {
    // Exit handlers are sync-only and any throw is unhelpful at shutdown —
    // log a warning and move on so coverage failures never make test runs
    // flaky or noisy.
    try {
      collector.write(outDir);
    } catch (err) {
      console.warn(`[coverage] failed to write to ${outDir}: ${(err as Error).message}`);
    }
  });
  return collector;
}

/**
 * Round-trip `data` through JSON using the native-type replacer/reviver pair
 * so Sets/Maps/Dates/etc. inside a checkpoint payload come back as their
 * real classes instead of plain `{}` / `[]`.
 */
function reviveNative<T>(data: T): T {
  return JSON.parse(JSON.stringify(data, nativeTypeReplacer), nativeTypeReviver);
}

export type PendingArgOverrides = {
  moduleId: string | null;
  scopeName: string | null;
  values: Record<string, unknown>;
};

/* bunch of stuff that every node/function in the runtime needs access to,
that we don't want to pass as individual arguments everywhere */
export class RuntimeContext<T> {
  // this is the part of the runtime context that gets
  // serialized/deserialized to support durable execution
  stateStack: StateStack;
  globals: GlobalStore;
  checkpoints: CheckpointStore;
  callbacks: AgencyCallbacks;
  handlers: HandlerEntry[];
  /** The platform this run is on: files, the terminal, environment
   *  variables, the clock, and the rest. See docs/dev/runtime/host.md. The
   *  default host of the platform when the caller passed none; a run can
   *  carry its own through `InvocationOptions.host`. NOT serialized —
   *  reconstructed per run, like handlers.
   *
   *  DRIFT WARNING: this and the other non-serialized runtime fields
   *  (handlers, callbacks, checkpoints, locks, …) are set by the constructor
   *  AND, separately, by `createExecutionContext`, which builds the execution
   *  context via `Object.create` and copies fields by hand. A field added
   *  here but forgotten there is silently `undefined` at run time with no
   *  compile error — that is the bug the `clock` copy fixed. If you add a
   *  non-serialized field, copy it in `createExecutionContext` too. */
  host: Host;
  /** The directories a policy's `dir` patterns stand for, resolved once
   *  here so the matcher reads no file while an interrupt is answered.
   *  NOT serialized; copied in `createExecutionContext` like `host`. */
  policyDirs: PolicyDirs;
  /** The policy the run's root handler answers with, set by
   *  `installRunPolicyHandler` on a fresh run and again on every resume,
   *  or null when the run has none. Read by `runPolicy()` in std::policy,
   *  so a stdlib function can ask whether a rule decides a question before
   *  raising it. NOT serialized; set in `createExecutionContext` like
   *  `policyDirs`. */
  runPolicy: Policy | null;
  /** The time source for guards: the host's clock. Real by default; a
   *  FakeClock only when a test opts in. */
  get clock(): Clock {
    return this.host.clock;
  }
  locks: Record<string, Promise<void>>;
  lockOwners: Record<string, string>;
  lockWaiters: Record<string, string[]>;
  lockReleasers: Record<string, () => void>;
  /** How many programs this run has started with `spawn`. Saved in every
   *  checkpoint, and shared by every branch of the run. See
   *  docs/dev/runtime/spawn.md. */
  spawnCount: number;
  /** True for a function run from outside any node: a served function
   *  call, or a host's call to a module's `__invokeFunction`. It runs one
   *  time, with no node to pause at, so an interrupt nobody answered is
   *  rejected instead of surfaced. Not saved: such a run takes no
   *  checkpoint. See `renderVerdict` in `interrupts.ts`. */
  cannotPause: boolean;
  /** The detached jobs this run holds, with what it has read of each.
   *  Saved in every checkpoint, and shared by every branch of the run: a
   *  module global is copied per branch, so a job started in a parallel
   *  tool call would be forgotten when the branch ended. See
   *  docs/dev/stdlib/jobs.md. */
  heldJobs: HeldJob[];
  /** The connections this run holds to other agents, each with its
   *  secret. Saved in every checkpoint and shared by every branch, for the
   *  reasons `heldJobs` is. See docs/dev/hosting/agent-connections.md. */
  heldConnections: HeldConnection[];
  /** Job starts that passed the limit check and have not finished, so two
   *  parallel starts cannot both pass it. Not saved: a start in progress
   *  does not survive a pause. */
  startingJobs: number;
  graph: SimpleMachine<T>;
  _skipNextCheckpoint: boolean;
  /** Called before any checkpoint is built, from whichever stack. An
   *  `llm()` call in progress registers one that copies its live thread
   *  into its frame, so a checkpoint built while its tools run (the
   *  debugger's rolling checkpoint inside a tool) carries the replies of
   *  the tools that have already finished. */
  beforeCheckpoint: Array<() => void>;
  /** Set by an external pause signal. The runner honours it at the next
   *  step boundary by stamping a checkpoint and throwing PauseSignal. */
  pauseRequested: boolean;
  _pendingArgOverrides?: PendingArgOverrides;
  _restoreCount: number;
  /** The next `restore` is not counted against `maxRestores`. The cap is
   *  there to stop a restore loop, which nothing paces. A host sets this for
   *  a restore that a person's answer paces, as `agency agent` does for each
   *  approval it asks about (lib/stdlib/agentReplSession.ts). It holds for
   *  one restore. */
  _nextRestoreUncounted: boolean;

  /* Here is why this is needed: When you're stepping through the code,
  every step emits a checkpoint and halts execution. When you execute an
  LLM call that then calls a tool, that tool will also emit a checkpoint
  and halt execution. At that point, that interrupt is going to bubble up
  to run prompt, and it's going to look like the tool call threw an
  interrupt, and then everything's going to get messed up from there.
  Longer term, it would be great for the debugger to show what's happening
  as the tool call is getting executed, but for now, we just use this flag
  so that if we're inside a tool call, we don't halt execution and we don't
  emit a checkpoint.*/
  _toolCallDepth: number;
  /** The debugger, held in an object every execution context of this
   *  module shares by reference: `createExecutionContext` copies the
   *  holder, not its contents, so a debugger installed while a run is
   *  going, or between two legs of a resume, is seen by every live and
   *  future leg at its next step. Read and written through
   *  `debuggerState`. */
  debugSlot: DebugSlot;
  /** When set, `input()` calls this instead of opening its own readline on
   *  stdin. Installed by hosts that own the terminal for this execution:
   *  the REPL routes questions through its readline, and the
   *  `_installSlowInput` test seam simulates a slow human. Per-execution on
   *  purpose (never a process global): two runs in one process must not see
   *  each other's override. Never serialized — checkpoints capture the
   *  StateStack and GlobalStore, not the context. The TUI debugger sets
   *  it through `InvocationOptions.inputOverride` on the node call and on
   *  every resume and rewind it makes. */
  inputOverride?: (prompt: string) => Promise<string>;
  /** Told of each job this execution starts (`_launchJob`). Set from
   *  `InvocationOptions.onJobStarted`, per execution, and never saved. */
  onJobStarted?: (job: HeldJob) => void;
  /** What this execution reports its interrupts, callbacks and spend to,
   *  when its invocation named one (`InvocationOptions.parent`). Read
   *  through `parentOf` (runParent.ts), which falls back to the parent
   *  process. Per execution, and never saved. */
  parent?: ParentChannel;
  private traceWriter: TraceWriter | null;
  /** The log writers of recent runs, so a resume in this process logs its
   *  threads as changes from before the interrupt. Made by the base
   *  context and shared with every execution context it creates. Never
   *  serialized. See "Messages: full copies and changes" in
   *  docs/dev/hosting/statelog.md. */
  private logWriters: KeptLogWriters;

  // we need a single statelog client instance that can be used across the entire execution of the graph,
  // so that all the logs share the same traceId, so they all show up in the same trace in the Statelog dashboard.
  //
  // Its type has no `startSpan` or `endSpan`. A span opened on the client
  // itself goes on the root span stack, which every branch shares, so two
  // fork branches doing it would pop each other's spans. Code inside a run
  // opens spans through `run.log`, which has the branch's own stack.
  statelogClient: RootLog;

  /**
   * The logger for posts made outside any run: the run's start and end
   * events and errors reported after the run's frame has ended. It is the
   * client itself, so it nests under the root span stack and redacts with
   * the top-level globals. Code inside a run logs through `run.log`.
   */
  get rootLog(): RootLog {
    return this.statelogClient;
  }

  /**
   * The client itself with its span methods, for the code that owns the
   * root span stack: the `agentRun` span around a whole run, the graph
   * engine's span around each node, the node boundary that closes an
   * `abortUnwind` span after the run's own logger is gone, and the code
   * that makes a run's logger out of the client. All of it runs at the root
   * of a run, outside every fork branch.
   */
  get rootLogWithSpans(): StatelogClient {
    return this.statelogClient as StatelogClient;
  }
  smoltalkDefaults: Partial<SmolConfig>;
  /** Max characters of a single tool result fed back to the LLM (the
   *  full result is still returned to Agency code). `undefined` falls
   *  back to the runtime default in `runPrompt`. Baked in from
   *  `agency.json` `client.maxToolResultChars` at compile time. */
  maxToolResultChars?: number;
  /** Warn when one tool's JSON schema exceeds this many characters.
   *  `undefined` falls back to the runtime default in `runPrompt`; `0`
   *  disables the check. Baked in from `agency.json`
   *  `client.maxToolSchemaChars` at compile time. */
  maxToolSchemaChars?: number;
  /** Tool names already reported by the oversized-schema check, so the
   *  warning fires once per run instead of once per LLM call. */
  warnedToolSchemas?: Record<string, true>;
  /** Paths to provider modules to load at startup, baked in from
   *  `agency.json` `client.providerModules` at compile time and merged
   *  with `AGENCY_PROVIDER_MODULES` at runtime by `loadProviderModules`.
   *  Defaults to `[]`. */
  providerModules: string[];
  /** The `sandbox.trustedModules` entries from `agency.json`, baked in at
   *  compile time as written (paths may be relative). Only the root reads
   *  them; a subprocess takes its list from `SubprocessRunInfo`. See
   *  `effectiveTrustedModules` in `lib/compiler/trustedModules.ts`. Defaults to `[]`. */
  trustedModules: TrustedModules[];
  /** What this program tells a child process about an interrupt the child
   *  raised, when this program's own chain has no answer
   *  (`sandbox.unansweredChildInterrupts`). Baked in from `agency.json`,
   *  and a run's `hostConfig` can set it for that run. Read by
   *  `replyToChild` in `lib/runtime/childReply.ts`. */
  unansweredChildInterrupts: UnansweredChildInterrupts;
  private _llmClient: LLMClient;
  private _interruptResponses: Record<string, { response: InterruptResponse }> = {};

  get llmClient(): LLMClient {
    return this._llmClient;
  }
  setLLMClient(client: LLMClient): void {
    this._llmClient = client;
  }

  setInterruptResponses(responses: Record<string, { response: InterruptResponse }>): void {
    this._interruptResponses = responses;
  }

  getInterruptResponse(interruptId: string): InterruptResponse | undefined {
    return this._interruptResponses[interruptId]?.response;
  }

  // this is the directory that the runtime is running in. We need this to be able to read files relative to the runtime.
  dirname: string;

  /** Callbacks registered at module top-level (via `_callback` during
   *  `__initializeGlobals`, when no real caller frame exists yet). Persist for
   *  the whole run. */
  topLevelCallbacks: Array<{ name: string; fn: any }> = [];

  abortController: AbortController;

  traceConfig: TraceConfig;
  runId: string | null;

  /** Subprocess nesting depth of THIS process: 0 in the root, seeded from
   * the run/resume instruction in subprocesses. Surfaced to Agency via the
   * std::run gate interrupt's `depth` payload and to TS helpers via
   * `agency.ctx().subprocessDepth`. */
  subprocessDepth: number = getSubprocessRunInfo().depth;
  verbose: boolean;
  /**
   * Log threshold used by ad-hoc subsystem loggers (memory, etc.).
   * Plumbed in from `AgencyConfig.logLevel` so users can crank it up to
   * `"debug"` when investigating issues without recompiling. The logger
   * itself is stateless — consumers call `createLogger(execCtx.logLevel)`
   * on demand rather than carrying a long-lived Logger instance, which
   * lets each subsystem add its own prefix without coordinating an
   * instance pool.
   */
  logLevel: LogLevel;
  getStaticVars?: () => Record<string, unknown>;
  coverageCollector: CoverageCollector | null = null;

  // stored so createExecutionContext can create new StatelogClients
  private statelogConfig: StatelogConfig;
  /** The `log.logFile` this process's host named, in `AGENCY_CONFIG_OVERRIDES`
   *  or in the overrides a parent run sent. It beats the file a run names. */
  private hostLogFile: string | undefined;
  maxRestores: number;
  /** Ceiling on logical function-call nesting depth before the runaway-
   *  recursion guard trips. See lib/runtime/callDepth.ts. */
  maxCallDepth: number;
  failurePropagation: "off" | "warn" | "on";
  /** Resolved root budget (dollars of LLM spend / wall-clock ms) sourced from
   *  the `budget` config field — baked for local runs, override-supplied for
   *  served agents. Read by installRootBudget, where a CLI flag (env var) wins.
   *  Undefined means "no config budget"; the guard installer then relies on the
   *  env vars alone. */
  budget?: { maxCost?: number; maxTimeMs?: number };
  /** The budget in this run's `hostConfig`: the starting program's own, such
   *  as its `--max-cost` flag. installRootBudget takes it over an inherited
   *  AGENCY_MAX_* variable, which `budget` never beats. Not serialized, so
   *  the caller passes `hostConfig` again on a resume. */
  hostBudget?: { maxCost?: number; maxTimeMs?: number };

  /** Fresh per-invocation usage meter for the serve cost seam. One per
   *  execution context, so each `/node` / `/function` / `/resume` leg meters
   *  only its own newly-incurred spend. Deliberately NOT serialized and NOT
   *  restored from a checkpoint — a resume leg must start at zero, never
   *  inherit the checkpoint-carried cumulative cost. Set both here (for a
   *  directly-`new`'d context) and explicitly in `createExecutionContext`
   *  (which bypasses the constructor via Object.create). */
  invocationUsage: InvocationUsageMeter = new InvocationUsageMeter();

  // Memory layer (resolved decisions in
  // docs/superpowers/plans/2026-05-12-memory-layer.md and
  // docs/superpowers/plans/2026-05-29-memory-config-in-code.md).
  //
  // `jsonMemoryConfig` is the immutable seed from `agency.json`'s
  // `memory:` block. Each execCtx pushes it as the bottom frame on
  // its stateStack at construction so the active config is always
  // "top of stack or nothing." Code calls to `enableMemory(...)`
  // push additional frames on top. The "code wins over JSON" rule
  // is structural, not coded.
  //
  // Per-execCtx managers are cached by `configKey` so we don't
  // rebuild a heavy MemoryManager every time stdlib code looks up
  // the active manager. Cache lives on each execCtx (not on this
  // parent context) because manager construction takes the
  // execCtx's own statelog client / log level / llm client.
  jsonMemoryConfig?: MemoryConfig;
  private memoryManagerCache: Record<string, MemoryManager> = {};

  constructor(args: {
    statelogConfig: StatelogConfig;
    smoltalkDefaults: Partial<SmolConfig>;
    maxToolResultChars?: number;
    maxToolSchemaChars?: number;
    providerModules?: string[];
    trustedModules?: TrustedModules[];
    unansweredChildInterrupts?: UnansweredChildInterrupts;
    dirname: string;
    maxRestores?: number;
    maxCallDepth?: number;
    failurePropagation?: "off" | "warn" | "on";
    budget?: { maxCost?: number; maxTimeMs?: number };
    traceConfig?: TraceConfig;
    verbose?: boolean;
    memory?: MemoryConfig;
    /** Threshold for ad-hoc subsystem loggers. Optional so existing
     *  test/runtime constructors keep working; defaults to "info" to
     *  match the established no-debug-by-default behavior. */
    logLevel?: LogLevel;
    /** The host to run on. Omitted in production, where the platform's
     *  default host applies. */
    host?: Host;
    /** Test-only override of the host's clock. Omitted in production,
     *  where the default host decides (the AGENCY_FAKE_CLOCK env var or the
     *  real clock). */
    clock?: Clock;
  }) {
    // One runtime merge, applied for BOTH transports so a subprocess launched
    // with explicit IPC overrides still inherits the env override (e.g. a
    // tree-wide --log). Env first, then IPC on top: IPC (explicit,
    // per-child) wins per field, env fills the rest. Sequential application
    // also layers nested `log`/`trace` objects rather than clobbering them.
    const envOverrides = readConfigOverrides();
    const ipcOverrides = getRuntimeConfigOverrides();
    args = applyRuntimeConfigOverridesToContextArgs(args, envOverrides);
    args = applyRuntimeConfigOverridesToContextArgs(args, ipcOverrides);
    this.hostLogFile = ipcOverrides?.log?.logFile ?? envOverrides.log?.logFile;
    const host = args.host ?? defaultHost();
    this.host = args.clock ? withClock(host, args.clock) : host;
    this.policyDirs = resolvePolicyDirs(this.host);
    this.runPolicy = null;
    const statelogConfig = {
      ...args.statelogConfig,
      // Explicit > env > minted. The env var lets a harness give an entire
      // process tree one trace id, including descendants started without
      // IPC (a bash `agency run ...`), so a shared statelog stays
      // single-trace for the eval extractor.
      traceId: args.statelogConfig.traceId || this.host.settings.read(TRACE_ID_ENV) || nanoid(),
    };

    this.statelogConfig = statelogConfig;
    this.maxRestores = args.maxRestores ?? 100;
    this.maxCallDepth = args.maxCallDepth ?? DEFAULT_MAX_CALL_DEPTH;
    // Strict by default since the Stage 2 flip (the Stage 1 "warn" default
    // shipped one release as the rollout measurement). The frameless "on"
    // fallback in failurePropagation.ts is a SEPARATE default serving unit
    // tests — this literal is the one that governs compiled programs.
    this.failurePropagation = args.failurePropagation ?? "on";
    this.budget = args.budget;
    this.statelogClient = new StatelogClient(statelogConfig);
    this.logWriters = newKeptLogWriters();
    this.stateStack = new StateStack();
    this.globals = GlobalStore.withTokenStats();
    // Out-of-frame posts (e.g. agentEnd) redact against the CURRENT top-level
    // store — a getter because restore reassigns this.globals.
    this.statelogClient.setFallbackGlobals(() => this.globals);
    this.checkpoints = new CheckpointStore(this.maxRestores);
    this.handlers = [];
    this.callbacks = {};
    this.locks = {};
    this.lockOwners = {};
    this.lockWaiters = {};
    this.lockReleasers = {};
    this.cannotPause = false;
    this.spawnCount = 0;
    this.heldJobs = [];
    this.heldConnections = [];
    this.startingJobs = 0;
    // After a debugger rewind, the first debug step would write a duplicate
    // checkpoint to the trace (the user already saw the rewound checkpoint).
    // rewindFrom sets this flag so the first debugStep trace-write is skipped.
    this._skipNextCheckpoint = false;
    this.beforeCheckpoint = [];
    this.pauseRequested = false;
    this._restoreCount = 0;
    this._nextRestoreUncounted = false;
    this._toolCallDepth = 0;
    this.debugSlot = { state: null, waits: [] };
    this.traceWriter = null;
    this.traceConfig = args.traceConfig || {};
    this.runId = null;
    this.verbose = args.verbose ?? false;
    this.logLevel = args.logLevel ?? "info";
    this.dirname = args.dirname;

    const graphConfig = {
      debug: {
        log: false,
        logData: false,
      },
      statelog: statelogConfig,
    };
    this.graph = new SimpleMachine<T>(graphConfig);

    this.smoltalkDefaults = args.smoltalkDefaults;
    this.maxToolResultChars = args.maxToolResultChars;
    this.maxToolSchemaChars = args.maxToolSchemaChars;
    this.providerModules = args.providerModules ?? [];
    this.trustedModules = args.trustedModules ?? [];
    this.unansweredChildInterrupts =
      args.unansweredChildInterrupts ?? DEFAULT_UNANSWERED_CHILD_INTERRUPTS;
    this._llmClient = new SmoltalkClient();
    // The deterministic client when AGENCY_LLM_MOCKS is set. The test runner
    // (lib/cli/util.ts) sets the variable to a JSON string when
    // AGENCY_USE_TEST_LLM_PROVIDER=1. Read here, through the host, so every
    // compiled module gets it without a block in its generated header.
    const llmMocks = this.host.settings.read("AGENCY_LLM_MOCKS");
    if (llmMocks) {
      this._llmClient = new DeterministicClient(JSON.parse(llmMocks));
    }
    this.abortController = new AbortController();

    if (this.host.settings.read("AGENCY_COVERAGE")) {
      this.coverageCollector = getProcessCoverageCollector(this.host);
    }

    // JSON-derived memory config is kept as an immutable seed; the
    // actual store + manager are looked up lazily through
    // `getActiveMemoryManager()` on each execCtx so there's a single
    // source of truth (the active stateStack's frame stack).
    if (args.memory) {
      requireCapabilities(this.host, ["fileRead", "fileWrite"], "memory");
      this.jsonMemoryConfig = args.memory;
    }
  }

  getRunId(): string {
    if (!this.runId) {
      throw new Error("runId not set on RuntimeContext");
    }
    return this.runId;
  }

  /** The statelog sink identity a subprocess should inherit — see
   * `withParentStatelog` in ipc.ts. Narrow accessor so the full (private)
   * statelog config stays encapsulated. */
  /** The effective remote telemetry sink a spawned subprocess should inherit, so
   *  a child traces to the SAME destination/credential as this context —
   *  including a per-invocation override. Only the allow-listed telemetry fields
   *  are exposed (never client/provider config). */
  getStatelogSink(): {
    observability: boolean;
    host?: string;
    apiKey?: string;
    projectId?: string;
    requestTimeoutMs?: number;
    maxValueChars?: number;
    metadata?: StatelogConfig["metadata"];
    logFile?: string;
  } {
    const config = this.statelogConfig;
    // Use `!== undefined`, not truthiness: an explicit empty string is a
    // meaningful override. `apiKey: ""` intentionally disables the remote POST
    // (host with no key keeps local sinks only); dropping it here would let a
    // child fall back to its baked non-empty credential and emit telemetry the
    // caller meant to suppress.
    return {
      observability: config?.observability ?? false,
      ...(config?.host !== undefined ? { host: config.host } : {}),
      ...(config?.apiKey !== undefined ? { apiKey: config.apiKey } : {}),
      ...(config?.projectId !== undefined ? { projectId: config.projectId } : {}),
      ...(config?.requestTimeoutMs !== undefined
        ? { requestTimeoutMs: config.requestTimeoutMs }
        : {}),
      ...(config?.maxValueChars !== undefined ? { maxValueChars: config.maxValueChars } : {}),
      ...(config?.metadata !== undefined ? { metadata: config.metadata } : {}),
      ...(config?.logFile !== undefined ? { logFile: config.logFile } : {}),
    };
  }

  async createExecutionContext(invocation: ResolvedInvocation): Promise<RuntimeContext<T>> {
    const { runId, contextOverride } = invocation;
    // Layer this invocation's config on top of this frozen parent's, through
    // the ONE runtime merge: first `hostConfig`, from the program that starts
    // the run, then the already-narrowed `contextOverride`. Both are undefined
    // for a plain run, in which case `effective` is just the parent's values.
    // The resolver has already projected the allow-list, so this method never
    // re-derives it.
    const fromParent: RuntimeContextConstructorArgs = {
      statelogConfig: this.statelogConfig,
      smoltalkDefaults: this.smoltalkDefaults,
      dirname: this.dirname,
      budget: this.budget,
      maxCallDepth: this.maxCallDepth,
      failurePropagation: this.failurePropagation,
      maxToolResultChars: this.maxToolResultChars,
      maxToolSchemaChars: this.maxToolSchemaChars,
      providerModules: this.providerModules,
      maxRestores: this.maxRestores,
      unansweredChildInterrupts: this.unansweredChildInterrupts,
    };
    const effective = [invocation.hostConfig, contextOverride].reduce(
      // The merge reads the process's active overrides when it is handed
      // none, and those are already in the parent's values.
      (args, overrides) =>
        overrides === undefined ? args : applyRuntimeConfigOverridesToContextArgs(args, overrides),
      fromParent,
    );
    const maxRestores = effective.maxRestores ?? this.maxRestores;

    const execCtx = Object.create(RuntimeContext.prototype) as RuntimeContext<T>;
    execCtx.graph = this.graph;
    execCtx.smoltalkDefaults = effective.smoltalkDefaults;
    execCtx.maxToolResultChars = effective.maxToolResultChars;
    execCtx.maxToolSchemaChars = effective.maxToolSchemaChars;
    execCtx.providerModules = effective.providerModules ?? this.providerModules;
    execCtx.trustedModules = this.trustedModules;
    execCtx.unansweredChildInterrupts =
      effective.unansweredChildInterrupts ?? this.unansweredChildInterrupts;
    execCtx._llmClient = this._llmClient;
    execCtx.dirname = this.dirname;
    // A log file the program named for this invocation, in `logFile` or else
    // in its `hostConfig`, replaces the one in the config, unless this
    // process's host named one: the host's wins. The program's is made
    // absolute against the run's host, so the writer, `logTraces()` and a
    // subprocess (`getStatelogSink`) all open one file.
    execCtx.hostLogFile = this.hostLogFile;
    const programLogFile = invocation.logFile ?? invocation.hostConfig?.log?.logFile;
    const namedLogFile =
      programLogFile === undefined
        ? undefined
        : absoluteLogFile(programLogFile, invocation.host ?? this.host);
    const logFile = this.hostLogFile ?? namedLogFile;
    execCtx.statelogConfig =
      logFile === undefined ? effective.statelogConfig : { ...effective.statelogConfig, logFile };
    execCtx.stateStack = new StateStack();
    execCtx.globals = GlobalStore.withTokenStats();
    execCtx.maxRestores = maxRestores;
    execCtx.maxCallDepth = effective.maxCallDepth ?? this.maxCallDepth;
    execCtx.failurePropagation = effective.failurePropagation ?? this.failurePropagation;
    // Non-serialized field — must be copied here (see the class comment) so
    // installRootBudget, which reads execCtx.budget, actually sees the resolved
    // config/override budget. Without this the root budget is a silent no-op.
    execCtx.budget = effective.budget;
    // The starting program's own budget, resolved by the same merge so a
    // malformed `maxTime` fails the same way.
    const programBudget = invocation.hostConfig?.budget;
    execCtx.hostBudget =
      programBudget === undefined
        ? undefined
        : applyRuntimeConfigOverridesToContextArgs(
            { ...fromParent, budget: undefined },
            { budget: programBudget },
          ).budget;
    // Fresh meter per execution context (Object.create bypasses the field
    // initializer). Never carried from the parent context. `restoreState`
    // sets it from the checkpoint it restores.
    execCtx.invocationUsage = new InvocationUsageMeter();
    execCtx.checkpoints = new CheckpointStore(maxRestores);
    // The execution context is built via Object.create, bypassing the
    // constructor, so carry the host over from the global context. Without
    // this the run would meter against `undefined` and the fake-clock seam
    // (_advanceTime) would never see the FakeClock the constructor installed.
    // A host given for this one invocation wins over the global one.
    execCtx.host = invocation.host ?? this.host;
    if (invocation.inputOverride) execCtx.inputOverride = invocation.inputOverride;
    if (invocation.onJobStarted) execCtx.onJobStarted = invocation.onJobStarted;
    if (invocation.parent) execCtx.parent = invocation.parent;
    // Resolved again for this run: the agent home may have been created, or
    // the variable that names it changed, since the global context was built.
    execCtx.policyDirs = resolvePolicyDirs(execCtx.host);
    // Set by installRunPolicyHandler when the run has a policy.
    execCtx.runPolicy = null;
    execCtx.handlers = [];
    execCtx.callbacks = {};
    execCtx.topLevelCallbacks = [];
    execCtx.locks = {};
    execCtx.lockOwners = {};
    execCtx.lockWaiters = {};
    execCtx.lockReleasers = {};
    execCtx.cannotPause = false;
    execCtx.spawnCount = 0;
    execCtx.heldJobs = [];
    execCtx.heldConnections = [];
    execCtx.startingJobs = 0;
    execCtx._skipNextCheckpoint = false;
    execCtx.beforeCheckpoint = [];
    execCtx.pauseRequested = false;
    execCtx._restoreCount = 0;
    execCtx._nextRestoreUncounted = false;
    execCtx._toolCallDepth = 0;
    execCtx._interruptResponses = {};
    execCtx.debugSlot = this.debugSlot;
    execCtx.traceWriter = await TraceWriter.create({
      runId,
      traceConfig: this.traceConfig,
      files: execCtx.host.files,
    });
    execCtx.traceConfig = this.traceConfig;
    execCtx.runId = runId;
    execCtx.subprocessDepth = getSubprocessRunInfo().depth;
    execCtx.verbose = this.verbose;
    execCtx.logLevel = this.logLevel;
    execCtx.abortController = new AbortController();
    // Shared, so a context made from this one finds the same writers.
    execCtx.logWriters = this.logWriters;
    execCtx.statelogClient = new StatelogClient({
      ...execCtx.statelogConfig,
      traceId: runId,
      writer: writerForRun(this.logWriters, runId),
      receivers: () => logReceivers(execCtx),
    });
    // Out-of-frame posts (e.g. agentEnd) redact against the CURRENT top-level
    // store — a getter because restore reassigns execCtx.globals.
    execCtx.statelogClient.setFallbackGlobals(() => execCtx.globals);
    // Subprocess: nest this process's spans under the parent's
    // `subprocessRun` span (seeded by the bootstrap from the run/resume
    // instruction). The runId itself was already inherited by the caller
    // (runNode / respondToInterrupts via interrupt.runId).
    const parentSpanId = getSubprocessRunInfo().parentSpanId;
    if (parentSpanId) {
      execCtx.statelogClient.adoptExternalParentSpan(parentSpanId);
    }
    execCtx.coverageCollector = this.coverageCollector;

    // Memory layer: per-execCtx state.
    //   - jsonMemoryConfig is forwarded so `getActiveMemoryManager()`
    //     can re-seed the bottom frame on resumes from old
    //     checkpoints that pre-date frames-on-stateStack.
    //   - memoryManagerCache is per-execCtx (statelog client, llm
    //     client, log level are all per-execCtx).
    //   - JSON config seeds the BOTTOM frame on the new stateStack;
    //     after this point the active stack is the only source of
    //     truth. Code-level `enableMemory(...)` pushes on top.
    execCtx.jsonMemoryConfig = this.jsonMemoryConfig;
    execCtx.memoryManagerCache = {};
    if (this.jsonMemoryConfig) {
      execCtx.stateStack.pushMemoryFrame(new MemoryFrame(this.jsonMemoryConfig, execCtx.host));
    }

    return execCtx;
  }

  /**
   * Resolve the active `MemoryManager` for the current stateStack.
   *
   * Single rule: top of `stateStack.other.memoryFrames` (accessed via
   * `activeMemoryFrame()`) wins. No fallback to a "default" manager —
   * the JSON config gets seeded as the bottom frame at execCtx
   * creation, so if JSON was set there will always be a frame and
   * this never returns `undefined` for JSON-only setups.
   *
   * The one back-compat seam: a checkpoint written before
   * `memoryFrames` existed (or one taken right after a user called
   * `disableMemory()` on the JSON-seeded bottom frame) has no frames.
   * If `jsonMemoryConfig` is set we re-seed it as a courtesy so old
   * traces resume as before. If the user explicitly popped, they
   * call `enableMemory(...)` again to turn it back on.
   *
   * Managers are cached per execCtx keyed by `configKey` so
   * push/pop/push of the same dir reuses one instance — important
   * for the "pop back to A returns A's manager" semantics.
   */
  getActiveMemoryManager(branchStack: StateStack): MemoryManager | undefined {
    // Resolve memory against the ACTIVE branch stack, not the top-level
    // `this.stateStack`. Inside a fork/race/tool branch the active stack
    // is that branch's own slice (seeded from the parent at fork time via
    // `inheritMemoryFrom`), so `enableMemory`/`setMemoryId` inside a branch
    // are visible to that branch and don't leak to siblings/parent.
    //
    // The caller passes its run's stack.
    const stack = branchStack;
    let frame = stack.activeMemoryFrame();
    if (
      !frame &&
      // TOP-LEVEL ONLY. `stack === this.stateStack` is true at the top
      // level and in bootstrap frames, false inside any fork/race/tool
      // branch (a branch's ALS stack is its own slice — see node.ts).
      // This back-compat re-seed must never run on a branch: branches
      // receive memory via `inheritMemoryFrom` at fork time, so a branch
      // with `jsonMemoryConfig` set already has a frame array
      // (`hasMemoryFrameStack()` true) and never reaches here anyway —
      // the guard just makes that impossible by construction.
      stack === this.stateStack &&
      this.jsonMemoryConfig &&
      !stack.hasMemoryFrameStack()
    ) {
      // Triggers only when resuming a TOP-LEVEL stack from a checkpoint
      // written before memory frames existed: `StateStack.fromJSON` has
      // no `other.memoryFrames` key, and `restoreState` does not re-seed.
      // Re-seed the JSON bottom frame so resume behaves like a fresh run.
      // An empty-array stack (user explicitly called `disableMemory()`)
      // has `hasMemoryFrameStack()` true and is NOT re-seeded — that
      // would resurrect what the user asked to turn off.
      stack.pushMemoryFrame(new MemoryFrame(this.jsonMemoryConfig, this.host));
      frame = stack.activeMemoryFrame();
    }
    if (!frame) return undefined;

    const cached = this.memoryManagerCache[frame.configKey];
    if (cached) return cached;

    const manager = new MemoryManager({
      store: getOrCreateStore(this.host.files, frame.configKey, this.logLevel),
      config: frame.config,
      llmClient: this._llmClient,
      smoltalkDefaults: this.smoltalkDefaults,
      source: this.traceConfig?.program ?? "agent",
      // Threshold for memory's internal logger; promoting this to
      // "debug" in agency.json surfaces every tier/extract/compact
      // step on stderr.
      logLevel: this.logLevel,
      logSink: this.host.settings,
      memoryIdRef: {
        // memoryId is orthogonal to which frame is active — it lives
        // on `<stack>.other.memoryId` and persists across frame
        // pushes/pops. Each access takes the run of the call it serves
        // (not a captured one): this manager is cached per configKey and
        // shared across concurrent branches, so each branch's get/set
        // must resolve to ITS own stack.
        get: (run) => {
          const id = run.stack.other.memoryId;
          return typeof id === "string" ? id : "default";
        },
        set: (run, id: string) => {
          run.stack.other.memoryId = id;
        },
      },
    });
    this.memoryManagerCache[frame.configKey] = manager;
    return manager;
  }

  /** Iterate every cached memory manager. Used at shutdown so a
   *  branch that opened a side store doesn't lose its writes. */
  getAllCachedMemoryManagers(): MemoryManager[] {
    return Object.values(this.memoryManagerCache);
  }

  /** Register a handler. `liveGuardIds` is REQUIRED and each caller
   *  must decide it explicitly (an empty array is NOT neutral — it
   *  means "hide every guard from this handler", which is correct only
   *  for handlers registered before any guard can exist, like the
   *  --policy handler and top-level init wrappers). Agency handle
   *  blocks capture it in Runner.handle; TS callers capture at call
   *  time in withPushedHandler. See HandlerEntry.
   *
   *  `stack` is REQUIRED for the same reason: it is the stack the handler
   *  is registered on, and it decides which raises the handler hears (that
   *  stack and the branches started from it). `null` means everywhere and
   *  is right only for registrations with no runner stack, the --policy
   *  handler and the global-init wrapper. */
  pushHandler(fn: HandlerFn, liveGuardIds: string[], stack: StateStack | null): HandlerEntry {
    // A handler from TypeScript takes only the interrupt. The chain calls
    // every handler with the run first, so wrap it once here. `callPlain`
    // makes the run readable on the handler's first line.
    return this.pushRunHandler(
      (run, interrupt) => callPlain(run, fn, [interrupt]),
      liveGuardIds,
      stack,
    );
  }
  /** Register a handler function in the shape the chain calls: the run it
   *  runs under, then the interrupt. Handler functions the compiler wrote
   *  already have this shape. Returns the entry, which the caller hands
   *  back to `removeHandler` when its scope ends. */
  pushRunHandler(fn: RunHandlerFn, liveGuardIds: string[], stack: StateStack | null): HandlerEntry {
    const entry: HandlerEntry = { fn, liveGuardIds, stack };
    this.handlers.push(entry);
    return entry;
  }
  /** Remove the entry `pushHandler` or `pushRunHandler` returned. By
   *  identity, not by position: concurrent branches share this one list and
   *  leave their `handle` blocks in any order, so the newest entry is not
   *  necessarily the caller's. An entry that is already gone is left
   *  alone. */
  removeHandler(entry: HandlerEntry): void {
    const index = this.handlers.lastIndexOf(entry);
    if (index !== -1) {
      this.handlers.splice(index, 1);
    }
  }
  /** Remove the newest entry. Only for the global-init wrapper
   *  (`withHandlerWrapper.mustache`), which runs before any branch exists,
   *  so its entry is always the newest. Everything else uses
   *  `removeHandler`. */
  popHandler(): void {
    this.handlers.pop();
  }

  enterToolCall(): void {
    this._toolCallDepth++;
  }

  exitToolCall(): void {
    if (this._toolCallDepth > 0) this._toolCallDepth--;
  }

  isInsideToolCall(): boolean {
    return this._toolCallDepth > 0;
  }

  get aborted(): boolean {
    return this.abortController.signal.aborted;
  }

  /**
   * Branch-aware cancellation check. Returns true if either:
   *   - the global ctx is aborted (e.g., user pressed Ctrl-C), OR
   *   - the given branch stack's per-branch abort signal has fired (e.g.,
   *     this branch is a race loser).
   *
   * Pass the local stateStack at any call site that lives inside a fork/race
   * branch so the check sees that branch's signal. Without a stack arg, this
   * is equivalent to `ctx.aborted`.
   */
  isCancelled(stack?: StateStack): boolean {
    if (this.abortController.signal.aborted) return true;
    return !!stack?.abortSignal?.aborted;
  }

  /**
   * Branch-aware AbortSignal for HTTP/fetch/streaming calls. Returns a
   * composite signal that fires on either global ctx abort OR the given
   * branch stack's abort. Pass to smoltalk's `abortSignal` so per-branch
   * cancellation actually tears down in-flight network requests.
   *
   * If no stack is given (or the stack has no branch signal), returns the
   * global ctx signal — same behavior as before.
   */
  getAbortSignal(stack?: StateStack): AbortSignal {
    if (!stack?.abortSignal) return this.abortController.signal;
    return AbortSignal.any([this.abortController.signal, stack.abortSignal]);
  }

  /**
   * Cancel the whole execution. `cause` records WHY: a terminal
   * `userKill` (TS `cancel()` / an external abort — the default) vs a
   * recoverable `userInterrupt` (the REPL's Esc, which hands control back
   * but keeps the session). The cause rides on the AgencyCancelledError
   * so downstream boundaries can read it via `readCause`. Leaving the
   * error itself as the abort reason keeps `signal.reason` an Error.
   */
  cancel(reason?: string, cause?: AbortCause): void {
    if (!this.abortController.signal.aborted) {
      const resolvedCause = cause ?? makeAbortCause({ kind: "userKill", reason });
      this.abortController.abort(new AgencyCancelledError(reason, resolvedCause));
    }
  }

  /** Throw the cancel reason `cancel()` recorded, if the run is cancelled.
   *  The runner calls this at a step boundary so cancel wins over a pause. */
  throwIfCancelled(): void {
    if (this.abortController.signal.aborted) {
      throw this.abortController.signal.reason;
    }
  }

  /**
   * Swap in a fresh AbortController after a user-initiated cancel so the
   * NEXT unit of work isn't immediately aborted. The REPL calls this once
   * it has caught the AgencyCancelledError from a cancelled turn and is
   * about to accept the next prompt. Safe only when nothing is in flight
   * (the cancelled turn has fully unwound) — otherwise an in-flight call
   * would keep a reference to the old, now-orphaned signal.
   */
  resetCancel(): void {
    this.abortController = new AbortController();
  }

  /** Sever references held by an execution context so GC can reclaim them.
   *  `callbacks` is kept: work the run left behind, such as the loser of a
   *  race, can still log or be paid for, and `onLog` and `onUsage` are told
   *  of that. */
  cleanup(): void {
    // A background job is a process of its own and outlives the run, so
    // nothing here stops one (docs/dev/stdlib/jobs.md).
    if (!this.abortController.signal.aborted) {
      this.abortController.abort(
        new AgencyCancelledError("cleanup", makeAbortCause({ kind: "cleanup" })),
      );
    }
    // Pop every guard still on the stack. Nothing else pops a root budget
    // (`--max-time`, `budget.maxTime`, a served host's limit), and an armed
    // time guard's timer keeps the process alive until it fires.
    while (this.stateStack?.guards.length) {
      this.stateStack.popGuard();
    }
    this.stateStack = null as any;
    this.globals = null as any;
    this.checkpoints = null as any;
    this.statelogClient = null as any;
    this.handlers = null as any;
    this.traceWriter = null;
    this.memoryManagerCache = {};
  }

  /** Get the most recent result-entry checkpoint for the current function. */
  getResultCheckpoint(): Checkpoint | undefined {
    const sorted = this.checkpoints.getSorted();
    for (let i = sorted.length - 1; i >= 0; i--) {
      if (sorted[i].pinned && sorted[i].label === RESULT_ENTRY_LABEL) {
        return sorted[i];
      }
    }
    return undefined;
  }

  restoreState(checkpoint: Checkpoint): void {
    const currentTokenStats = this.globals.getTokenStats();

    const stack = reviveNative(checkpoint.stack);
    const globals = reviveNative(checkpoint.globals);

    this.stateStack = StateStack.fromJSON(stack, this.clock);
    this.stateStack.deserializeMode();

    this.globals = GlobalStore.fromJSON(globals);
    this.globals.restoreTokenStats(currentTokenStats);
    // Cost is state: it goes wherever the stack goes, so the meter, getCost()
    // and getTokens() agree after a restore as well as before one.
    this.invocationUsage.resumeFrom(checkpoint.usage);
    this.adoptSpawnCount(checkpoint.spawnCount);
    this.adoptSendsOnChildInterrupts(checkpoint.sendsOnChildInterrupts);
    this.adoptHeldJobs(checkpoint.heldJobs);
    // As for held jobs: the run keeps every connection it holds and adds
    // the checkpoint's.
    this.heldConnections = mergeHeldConnections(this.heldConnections, checkpoint.heldConnections);
  }

  /** Take the held jobs a checkpoint saved. Like the spawn count, this is
   *  never lowered: the run keeps every job it holds and adds the
   *  checkpoint's, because a restore does not stop a job. */
  adoptHeldJobs(saved: HeldJob[] | undefined): void {
    this.heldJobs = mergeHeldJobs(this.heldJobs, saved);
  }

  /** Keep sending on what child processes ask when the checkpoint's run
   *  did. A resume does not remember its caller's `hostConfig`, and a
   *  caller that forgot to pass the setting again would turn it off with
   *  no error: a child's own approvals would count again. So a resume can
   *  turn the setting on and never off. A checkpoint is not a place to
   *  loosen it either: one that lacks the mark changes nothing. */
  adoptSendsOnChildInterrupts(saved: true | undefined): void {
    if (saved === true) {
      this.unansweredChildInterrupts = "propagate";
    }
  }

  /** Take the count of started programs a checkpoint saved. The count is
   *  of processes that were really started, and applying a checkpoint does
   *  not un-start one, so the larger of the two is kept: a resume in a new
   *  process takes the saved count, and a `restore()` in a run that has
   *  started more since keeps its own. Spend is set back on a restore;
   *  this is not. */
  adoptSpawnCount(saved: number | undefined): void {
    this.spawnCount = Math.max(this.spawnCount, saved ?? 0);
  }

  /** @deprecated Use checkpoints.create() instead */
  stateToJSON() {
    return {
      stack: this.stateStack.toJSON(),
      globals: this.globals.toJSON(),
    };
  }

  toJSON() {
    return {
      stateStack: this.stateStack.toJSON(),
      callbacks: Object.keys(this.callbacks),
      graph: this.graph.toJSON(),
      statelogClient: "redacted",
      smoltalkDefaults: "redacted",
      dirname: this.dirname,
    };
  }
  /* Get smoltalk config with missing keys populated with defaults */
  getSmoltalkConfig(...configs: CallConfig[]): CallConfig {
    return configs.reduce(mergeLlmConfig, { ...this.smoltalkDefaults });
  }

  async pauseTraceWriter(): Promise<void> {
    if (!this.traceWriter) {
      //throw new Error("No trace writer to pause");
    }
    await this.traceWriter?.pause();
    this.traceWriter = null;
  }

  async closeTraceWriter(): Promise<void> {
    if (!this.traceWriter) {
      //throw new Error("No trace writer to close");
    }
    await this.traceWriter?.close();
    this.traceWriter = null;
  }

  async writeCheckpointToTraceWriter(checkpoint: Checkpoint): Promise<void> {
    if (!this.traceWriter) {
      return;
    }
    await this.traceWriter.writeCheckpoint(checkpoint);
  }

  async writeStaticStateToTrace(values: Record<string, unknown>): Promise<void> {
    if (!this.traceWriter) {
      return;
    }
    await this.traceWriter.writeStaticState(values);
  }

  get debuggerState(): DebuggerState | null {
    return this.debugSlot.state;
  }

  set debuggerState(state: DebuggerState | null) {
    this.debugSlot.state = state;
    // A debugger installed in the middle of a long model call is told
    // about it at once, not at the next call.
    reportWaits(this.debugSlot);
  }

  hasDebugger(): boolean {
    return this.debugSlot.state !== null;
  }

  hasTraceWriter(): boolean {
    return this.traceWriter !== null;
  }
}
