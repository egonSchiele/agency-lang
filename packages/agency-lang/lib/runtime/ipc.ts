/**
 * IPC-mode interrupt handling for subprocess execution.
 * When AGENCY_IPC=1 is set, interrupts are sent to the parent process
 * over Node's built-in IPC channel instead of being returned as Interrupt[].
 */

import { adoptAlwaysScope, type ScopedField } from "./alwaysScope.js";
import { CAPABILITY_LOG_SETTING } from "./capabilityLog.js";
import path from "path";
import { dirname } from "path";
import { fileURLToPath } from "url";
import { fork } from "child_process";
import { requireCapabilities, shellSandboxOf, type Host } from "../host/host.js";
import { AGENCY_CARRIER_ON, AGENCY_ONLY } from "../constants.js";
import { agencyHomeDir } from "./agencyHome.js";
import { agencyOnlyNodeFlags, isAgencyOnly } from "./agencyOnly.js";
import type { ForkOptions } from "child_process";
import { rmSync, writeFileSync, mkdirSync, lstatSync, symlinkSync, unlinkSync } from "fs";
import { nanoid } from "nanoid";
import type { AgencyConfig } from "../config/config.js";
import { effectiveTrustedModules, type TrustedModules } from "../compiler/trustedModules.js";
import { logReceivers } from "./logReceivers.js";
import { isUnderPolicy } from "./underPolicy.js";
import { providedHostFunctions } from "./hostFunctions.js";
import { argRedactions } from "./childRedactions.js";
import { abortHostCalls, answerHostMessage } from "./childHostCalls.js";
import { verifiedProgram, type CompiledProgramValue } from "./compiledProgram.js";
import { stopChild } from "./stopChild.js";
import { rootBudgetWatches, type RootBudgetWatch } from "./rootBudget.js";
import { isStrictDescendant } from "../utils.js";
import { mergeConfig } from "../config/merge.js";
import { parentConfigOverrides, withBranchDefaults } from "./parentSettings.js";
import { modelCallLimitsForChild, type ModelCallLimits } from "./childModelCalls.js";
import type { RuntimeContext } from "./state/context.js";
import { detachedRun, currentRun, withRun, type Run } from "./asyncContext.js";
import type { SpanContext } from "../statelogClient.js";
import {
  gatherChainOutcome,
  type HandlerChainOutcome,
  type Interrupt,
  type InterruptInfo,
  type InterruptSource,
} from "./interrupts.js";
import { whileAnsweringSubprocess } from "./answeringSubprocess.js";
import { replyToChild } from "./childReply.js";
import { runBatch } from "./runBatch.js";
import { AgencyAbort, AgencyCancelledError } from "./errors.js";
import type { State, StateStack } from "./state/stateStack.js";
import {
  getSubprocessRunInfo,
  setSubprocessRunInfo,
  isIpcMode,
  type SubprocessIdentity,
  type SubprocessRunInfo,
} from "./subprocessRunInfo.js";
import { truncate } from "./truncate.js";
import { type IpcInvocationUsageMessage } from "./costTelemetry.js";
import { recordNormalizedUsageDelta, markInvocationUsageIncompleteAt } from "./recordPaidUsage.js";
import { normalizeIpcUsageDelta, type NormalizedDelta } from "./invocationUsage.js";
import { type IpcCallbackMessage, NON_FORWARDABLE_CALLBACKS } from "./callbackForwarding.js";
import { invokeCallbacks } from "./hooks.js";
import { VALID_CALLBACK_NAMES, type CallbackName } from "../types/function.js";
// The child side of the channel (the senders, the message types, the
// payload limit, and the debug log) is in ipcChild.ts, which has no Node
// import so a program can reach it on any platform; re-exported here for
// the existing consumers.
export {
  ipcLog,
  ipcRole,
  sendInterruptToParent,
  sendLockAcquireToParent,
  serializeInterruptsForIpc,
  setSubprocessIpcPayloadLimit,
} from "./ipcChild.js";
export type {
  IpcDecisionMessage,
  IpcErrorMessage,
  IpcInterruptMessage,
  IpcInterruptedMessage,
  IpcLockAcquireMessage,
  IpcLockGrantedMessage,
  IpcLockReleaseMessage,
  IpcResultMessage,
  ParentToSubprocess,
  SerializedInterrupt,
  SubprocessToParent,
} from "./ipcChild.js";
import {
  ipcLog,
  ipcRole as role,
  sendLockAcquireToParent,
  serializedByteLength,
  serializeInterruptsForIpc,
  type IpcDecisionMessage,
  type IpcErrorMessage,
  type IpcInterruptMessage,
  type IpcInterruptedMessage,
  type IpcLockAcquireMessage,
  type IpcLockGrantedMessage,
  type IpcLockReleaseMessage,
  type IpcResultMessage,
  type ParentToSubprocess,
  type SerializedInterrupt,
  type SubprocessToParent,
} from "./ipcChild.js";
export { isIpcMode };

export { getSubprocessRunInfo, setSubprocessRunInfo, type SubprocessRunInfo };
import {
  acquireLocalLock,
  lockReleaserKey,
  type LockRelease,
  type WithLockOptions,
} from "./lock.js";
import { bindNodeArgs } from "./nodeArgs.js";
import { failure, type ResultFailure } from "./result.js";
import { SUBPROCESS_PAYLOAD_KEY } from "./state/runtimeRecords.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** Resolved filesystem path to the subprocess bootstrap script. */
export const subprocessBootstrapPath = path.join(__dirname, "subprocess-bootstrap.js");

/** The agency-lang package root (this file lives at <root>/dist/lib/runtime).
 * A compiled child script imports `agency-lang/...`, and each run folder
 * gets a link to this folder so those imports resolve to this install. */
const agencyPackageRoot = path.resolve(__dirname, "..", "..", "..");

/** The start of a run folder's name under the temp root. `cleanupTempDir`
 *  deletes nothing whose name does not start with it. */
const RUN_DIR_PREFIX = "run-";
/** The folder inside a run folder that holds the compiled program. The
 *  link to the package is beside it, not inside it, so no path a compiled
 *  value names can reach through the link. */
const PROGRAM_DIR = "program";
/** The link's name in a run folder's `node_modules`: the package's name. */
const PACKAGE_LINK = "agency-lang";
/** The temp root's name under the Agency home. */
const RUN_TEMP_DIR = "tmp";

/** Where `run()` writes a compiled program before it starts the child:
 *  `<agency home>/tmp`. Not the package's own folder, which an install may
 *  not be able to write: a global install owned by root, a read-only
 *  image, or a signed app that carries agency-lang inside it. The Agency
 *  home is the user's, and `AGENCY_HOME` moves it. See
 *  docs/dev/runtime/subprocess-ipc.md. */
export function runTempRoot(host: Pick<Host, "settings" | "system">): string {
  return path.join(agencyHomeDir(host), RUN_TEMP_DIR);
}

/** Makes the temp root, private to this user, or checks that an existing
 *  one is, and returns its path: the child runs code from it, so nobody
 *  else may write there. Through the host, as every folder under the
 *  Agency home is made (`heldCheckpoint.ts`, `jobs/detachedJobs.ts`). */
export async function openRunTempRoot(host: Host): Promise<string> {
  const tempRoot = runTempRoot(host);
  try {
    const home = await host.files.root(agencyHomeDir(host));
    await host.files.mkdir(home, "");
    await host.files.privateDir(home, RUN_TEMP_DIR);
    return tempRoot;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(
      `run() writes its compiled program under ${tempRoot}, and that folder cannot be used: ${reason} ` +
        "Set AGENCY_HOME to a folder this user can write.",
    );
  }
}

// ── Resource limits ──
// Hardcoded ceilings clamp any user-supplied limit value to a safe maximum.
// See docs/superpowers/specs/2026-05-09-subprocess-resource-limits-design.md.

export const LIMIT_CEILINGS = {
  wallClock: 60 * 60 * 1000, // 1h in ms
  memory: 4 * 1024 * 1024 * 1024, // 4gb in bytes
  ipcPayload: 1024 * 1024 * 1024, // 1gb in bytes
  stdout: 100 * 1024 * 1024, // 100mb in bytes
} as const;

// Depth cap on nested subprocess trees. Every run() is already gated by a
// std::run interrupt, so the cap is a backstop against handlers that
// blindly approve — it converts a runaway agent-writes-agent recursion
// into a structured failure. The DEFAULT (5) allows realistic
// tool-building pipelines (agent → generated agent → helper) with
// headroom; the CEILING (10) bounds the total process tree even when
// users raise maxDepth. (Separate from LIMIT_CEILINGS because depth is
// not a per-segment RunLimits resource — it clamps tree shape.)
export const DEFAULT_MAX_SUBPROCESS_DEPTH = 5;
export const SUBPROCESS_DEPTH_CEILING = 10;

/** The effective depth cap for a run() call: the caller's maxDepth param,
 * tightened by the tightest ancestor cap (inherited via the run/resume
 * instruction) and the hard ceiling. */
export function resolveDepthCap(paramMaxDepth: number): number {
  const inherited = getSubprocessRunInfo().maxDepth ?? SUBPROCESS_DEPTH_CEILING;
  return Math.min(paramMaxDepth, inherited, SUBPROCESS_DEPTH_CEILING);
}

export type RunLimits = {
  wallClock: number;
  memory: number;
  ipcPayload: number;
  stdout: number;
};

export function clampLimits(input: RunLimits): RunLimits {
  const out = { ...input };
  for (const key of Object.keys(LIMIT_CEILINGS) as (keyof typeof LIMIT_CEILINGS)[]) {
    if (input[key] > LIMIT_CEILINGS[key]) {
      ipcLog("send", {
        type: "limit_clamped",
        limit: key,
        requested: input[key],
        clamped: LIMIT_CEILINGS[key],
      });
      out[key] = LIMIT_CEILINGS[key];
    }
  }
  return out;
}

/**
 * Build a structured limit-exceeded Result.failure that the Agency-side
 * `try _run(...)` will pass through (without converting to an Error string).
 * `limit` is the canonical name (e.g. "wall_clock", "memory", "ipc_payload",
 * "stdout"). `threshold` is the configured cap; `value` is what was observed
 * when the violation was detected. `extras` carries optional fields like
 * `samplePrefix` for IPC payload violations.
 */
export function makeLimitFailure(
  limit: string,
  threshold: number,
  value: number,
  extras: Record<string, any> = {},
): ResultFailure {
  const message = `Subprocess exceeded ${limit} limit of ${threshold} (used ${value})`;
  // Always emit an ipcLog line on violation, regardless of AGENCY_IPC_DEBUG.
  // Per spec: the failure value AND the log line are both observability
  // channels for limit violations.
  const line = `[ipc:${role}] ${new Date().toISOString().slice(11, 23)} send limit_violation limit=${limit} value=${value} threshold=${threshold}\n`;
  process.stderr.write(line);
  return failure(message, {
    reason: "limit_exceeded",
    limit,
    threshold,
    value,
    ...extras,
  });
}

const sessionLockOwners: Record<string, string[]> = {};

export function registerSessionLock(
  ctx: { lockReleasers: Record<string, LockRelease> },
  sessionId: string,
  releaserKey: string,
  release: LockRelease,
): void {
  ctx.lockReleasers[releaserKey] = release;
  const releaserKeys = sessionLockOwners[sessionId] ?? [];
  if (!releaserKeys.includes(releaserKey)) {
    sessionLockOwners[sessionId] = [...releaserKeys, releaserKey];
  }
}

function releaseSessionOwner(
  ctx: { lockReleasers: Record<string, LockRelease> },
  sessionId: string,
  releaserKey: string,
): void {
  const release = ctx.lockReleasers[releaserKey];
  if (release) {
    release();
  }
  delete ctx.lockReleasers[releaserKey];
  const releaserKeys = sessionLockOwners[sessionId] ?? [];
  const next = releaserKeys.filter((key) => key !== releaserKey);
  if (next.length === 0) {
    delete sessionLockOwners[sessionId];
  } else {
    sessionLockOwners[sessionId] = next;
  }
}

export function cleanupSessionLocks(
  ctx: { lockReleasers: Record<string, LockRelease> },
  sessionId: string,
): void {
  const releaserKeys = [...(sessionLockOwners[sessionId] ?? [])];
  for (const releaserKey of releaserKeys) {
    releaseSessionOwner(ctx, sessionId, releaserKey);
  }
}

/**
 * One child of this run, as the code that acts on the child's messages
 * sees it: the run that started the child, and the two things it may do to
 * the child. Nothing here says what the child is. A `run()` child is a
 * process (`RunSession`, through `childSessionOf`); a caller with another
 * transport builds one of these itself and hands each message to
 * `handleChildSessionMessage`. See "A run's parent" in
 * docs/dev/runtime/subprocess-ipc.md.
 */
export type ChildSession = {
  ctx: RuntimeContext<any>;
  /** The stack the child was started on: the call-site slice. The handler
   *  chain for the child's interrupts records its handlers here, and the
   *  child's spend is billed here. */
  stateStack: StateStack;
  /** The run of the code that started the child. Forwarded callbacks
   * (handleChildCallback) fire from the transport's message handler; they
   * run under a child of this run, so an AgencyFunction callback body sees
   * the parent's real globals and threads, exactly as an in-process callback
   * would. */
  parentStore: Run;
  /** The run of the branch the child was started in. The listener for
   *  the child's interrupts runs the parent's handler chain under it, so
   *  the chain sees the handlers that were executing, the globals, and the
   *  logger of the code that started the child. */
  branchRun: Run;
  /** True once the child's call has ended, however it ended. Set by the
   *  transport. Events that arrive later are dropped or only counted. */
  settled: boolean;
  /** Sends the child this run's chain outcome for one of its interrupts. */
  sendDecision: (interruptId: string, outcome: HandlerChainOutcome) => void;
  /** Stops the child and ends its call with this error: a guard tripped,
   *  or one of this run's callbacks cancelled it. */
  abort: (error: unknown) => void;
  /** Who the child is, when it is not a process this run started: another
   *  agent, reached over a connection. It becomes the `from` of every
   *  interrupt the child sends. A child process has none. */
  source?: InterruptSource;
};

/**
 * Mutable per-call state shared by all the subprocess event handlers.
 * Bundled into one object so helpers can be extracted to module scope
 * without each one needing 8 closure parameters. It holds what a
 * `ChildSession` holds, apart from the two functions: `childSessionOf`
 * builds those from the process.
 */
export type RunSession = Omit<ChildSession, "sendDecision" | "abort" | "source"> & {
  sessionId: string;
  child: ReturnType<typeof fork>;
  limits: RunLimits;
  resolvePromise: (v: SessionOutcome) => void;
  rejectPromise: (v: any) => void;
  startedAt: number;
  wallClockTimer: NodeJS.Timeout | null;
  stdoutBytes: number;
  stoppedForwarding: boolean;
  /** Detaches the abort listener from the (possibly long-lived) parent
   * signal. Run at settle: a composed AbortSignal pins its unremoved
   * listeners — and everything they close over (session, ctx, child) —
   * for the lifetime of the parent signal, leaking once per execution
   * segment under fork/race or a TimeGuard. */
  detachAbortListener: (() => void) | null;
  /** The host functions this child is waiting on, by request id. Each is
   *  aborted when the child cancels the call or the session settles. */
  hostCalls: Record<string, AbortController>;
};

/** How one subprocess execution segment ended: a value (including limit
 * failures, which are ordinary Result failures), or a self-checkpointed
 * pause. Session errors reject instead. */
type SessionOutcome =
  { type: "result"; value: any } | { type: "interrupted"; msg: IpcInterruptedMessage };

/** Everything `_run` persists across a pause so the replayed call can
 * re-fork and resume: the child's checkpoint (OPAQUE — its frames belong
 * to another process and must never be spliced into the parent's replay),
 * the surfaced interrupts in order (their ids key the user's responses),
 * and the node to resume. */
export type SubprocessResumePayload = {
  childCheckpoint: any;
  interrupts: SerializedInterrupt[];
  node: string;
  subprocessSessionId: string;
};

// The payload lives in a frame local under this private constant key. A
// constant is collision-safe: run() is an Agency function, so every
// concurrent call has its own frame on its own branch stack. Callers go
// through the accessors so frame internals stay encapsulated.

function saveSubprocessPayload(frame: State, payload: SubprocessResumePayload): void {
  frame.locals[SUBPROCESS_PAYLOAD_KEY] = payload;
}

export function loadSubprocessPayload(frame: State): SubprocessResumePayload | undefined {
  return frame.locals[SUBPROCESS_PAYLOAD_KEY] as SubprocessResumePayload | undefined;
}

function clearSubprocessPayload(frame: State): void {
  delete frame.locals[SUBPROCESS_PAYLOAD_KEY];
}

export type RunInstruction = SubprocessIdentity & {
  type: "run";
  scriptPath: string;
  node: string;
  args: Record<string, any>;
  /** Present on every eval run; absent on all other runs. Delivered as the
   *  node's single positional argument (eval entry nodes take exactly one
   *  parameter, whatever it is named — the sender does not know the agent's
   *  parameter names, by design). Mutually exclusive with a non-empty
   *  `args`. */
  input?: string | Record<string, any>;
  ipcPayload?: number;
  configOverrides?: Partial<AgencyConfig>;
};

/**
 * Decide a run instruction's positional call arguments, given the node's
 * parameter names (the compiled module's `__<node>NodeParams`). Two modes:
 *
 * Eval runs (`input` present) deliver the test's input positionally — the
 * sender does not know the agent's parameter names, by design (tests
 * describe the task, not the agent). Exactly one parameter, checked loudly
 * before the node runs; a mismatch must never become a silent undefined.
 *
 * Everything else maps the named `args` record through the parameter list,
 * and refuses a name the node does not have.
 * Lives here (not in the bootstrap, which has import-time side effects) so
 * tests can exercise it; the bootstrap turns an error into an IPC reply.
 */
export function resolveNodeCallArgs(
  msg: { node: string; args: Record<string, any>; input?: string | Record<string, any> },
  paramNames: string[],
): { args: unknown[] } | { error: string } {
  if (msg.input === undefined) {
    return bindNodeArgs(msg.node, paramNames, msg.args);
  }
  if (Object.keys(msg.args ?? {}).length > 0) {
    return {
      error:
        "Malformed run instruction: both input and args were provided; they are mutually exclusive",
    };
  }
  if (paramNames.length !== 1) {
    const detail =
      paramNames.length === 0
        ? `eval delivers the test's input as the node's parameter, but node "${msg.node}" takes none`
        : `eval entry nodes take exactly one parameter; node "${msg.node}" takes ${paramNames.length} (${paramNames.join(", ")})`;
    return {
      error: `${detail}. Agents with a different shape should add a one-parameter adapter node.`,
    };
  }
  return { args: [msg.input] };
}

export function buildRunInstruction(args: {
  scriptPath: string;
  node: string;
  args?: Record<string, any>;
  input?: string | Record<string, any>;
  limits: RunLimits;
  configOverrides?: Partial<AgencyConfig>;
  identity?: SubprocessIdentity;
}): RunInstruction {
  return {
    type: "run",
    scriptPath: args.scriptPath,
    node: args.node,
    args: args.args ?? {},
    ...(args.input !== undefined ? { input: args.input } : {}),
    ipcPayload: args.limits.ipcPayload,
    ...(args.configOverrides ? { configOverrides: args.configOverrides } : {}),
    ...(args.identity ?? {}),
  };
}

/** Startup instruction for resuming a previously-paused subprocess: the
 * child restores the checkpoint, pairs `interrupts` with `responses`
 * positionally (via the compiled module's own respondToInterrupts export),
 * and continues from exactly where it left off. */
export type ResumeInstruction = SubprocessIdentity & {
  type: "resume";
  scriptPath: string;
  node: string;
  checkpoint: any;
  interrupts: SerializedInterrupt[];
  responses: any[];
  ipcPayload?: number;
  configOverrides?: Partial<AgencyConfig>;
};

export function buildResumeInstruction(args: {
  scriptPath: string;
  saved: SubprocessResumePayload;
  responses: any[];
  limits: RunLimits;
  configOverrides?: Partial<AgencyConfig>;
  identity?: SubprocessIdentity;
}): ResumeInstruction {
  return {
    type: "resume",
    scriptPath: args.scriptPath,
    node: args.saved.node,
    checkpoint: args.saved.childCheckpoint,
    interrupts: args.saved.interrupts,
    responses: args.responses,
    ipcPayload: args.limits.ipcPayload,
    ...(args.configOverrides ? { configOverrides: args.configOverrides } : {}),
    ...(args.identity ?? {}),
  };
}

/** Pull the user's responses for this subprocess's pending interrupts, in
 * the exact order of the saved interrupts array (the child pairs them
 * positionally). Note: `ctx.getInterruptResponse` returns the response
 * ALREADY UNWRAPPED (context.ts does `?.response` internally). */
export function collectSubprocessResponses(
  ctx: any,
  // Only the ids and the effects are read, so a caller that holds a paused
  // child of another kind, such as a connected agent's run, passes its own.
  saved: { interrupts: Pick<SerializedInterrupt, "interruptId" | "effect">[] },
): any[] {
  return saved.interrupts.map((intr) => {
    const response = ctx.getInterruptResponse(intr.interruptId);
    if (response === undefined) {
      throw new Error(
        `Missing user response for subprocess interrupt ${intr.interruptId} (${intr.effect}). ` +
          `All surfaced interrupts must be answered via respondToInterrupts before the subprocess can resume.`,
      );
    }
    return response;
  });
}

export function buildForkOptions(args: { limits: RunLimits; cwd?: string }): ForkOptions {
  const memoryMb = Math.max(1, Math.floor(args.limits.memory / (1024 * 1024)));
  // The child gets the parent's environment minus the capability log: a
  // child writing into the parent's log would have every host use covered
  // by the parent's `run` frame, whatever the child's own tags say.
  const { [CAPABILITY_LOG_SETTING]: _capabilityLog, ...inherited } = process.env;
  const env: NodeJS.ProcessEnv = { ...inherited, AGENCY_IPC: "1" };
  // Set from this process's own setting, since the program may have changed
  // the variable with `setEnv`.
  if (isAgencyOnly()) {
    env[AGENCY_ONLY] = AGENCY_CARRIER_ON;
  }
  return {
    stdio: ["pipe", "pipe", "pipe", "ipc"],
    env,
    execArgv: [`--max-old-space-size=${memoryMb}`, ...agencyOnlyNodeFlags(isAgencyOnly())],
    ...(args.cwd ? { cwd: args.cwd } : {}),
  };
}

/** What of a compiled program is written to disk or checked to be there. */
type ProgramFiles = Pick<CompiledProgramValue, "moduleId" | "code"> &
  Partial<Pick<CompiledProgramValue, "modules" | "entryPath" | "trustedModules">>;

/** Where a compiled program is written, and the package it links to. */
export type RunPlace = {
  /** An existing folder, private to the user: `openRunTempRoot`'s. */
  tempRoot: string;
  /** The agency-lang package the program's imports resolve to. A test
   *  passes a throwaway folder, so nothing it does can reach the real one. */
  packageRoot: string;
};

/** Write the compiled JS to a fresh run folder under `where.tempRoot` and
 * return the script path. The layout is
 *
 *   <tempRoot>/run-<id>/package.json               { "type": "module" }
 *   <tempRoot>/run-<id>/node_modules/agency-lang   a link to `where.packageRoot`
 *   <tempRoot>/run-<id>/program/<entry>            the compiled program
 *
 * so Node, looking up from the program for `agency-lang`, finds the link,
 * and looking up for a `package.json`, finds this one. Called at every
 * fork — initial run and resume alike — and paired with cleanupTempDir
 * when the session settles. */
export function materializeCompiledScript(compiled: ProgramFiles, where: RunPlace): string {
  const { tempRoot, packageRoot } = where;
  // The user-facing CompiledProgram type only declares moduleId, so a
  // hand-built `{ moduleId: "x" }` (or an old `{ moduleId, path }` value
  // persisted before code-in-value) typechecks and reaches here. Fail with
  // a pointed message instead of an opaque fs "data argument" error.
  if (typeof compiled?.code !== "string" || compiled.code.length === 0) {
    throw new Error(
      "CompiledProgram has no code; obtain it from compile() (or compileFile()). " +
        "Values from older Agency versions carried a file path instead and must be recompiled.",
    );
  }
  // moduleId names the script file; a hand-built value could smuggle a
  // path into it.
  if (!/^[A-Za-z0-9_-]+$/.test(compiled.moduleId)) {
    throw new Error(`CompiledProgram moduleId '${compiled.moduleId}' is not a plain identifier`);
  }
  // A program that loads a trusted module imports the host's compiled file
  // by absolute path. A checkpoint resumed on a machine without that build,
  // or after the build moved, fails here with the path, not with a Node
  // resolution error from inside the child.
  for (const file of compiled.trustedModules ?? []) {
    if (!isRegularFile(file)) {
      throw new Error(
        `CompiledProgram loads the trusted module '${file}', which is not a file here; build the host project, or resume where it was built`,
      );
    }
  }
  const runDir = path.join(tempRoot, `${RUN_DIR_PREFIX}${nanoid()}`);
  const tempDir = path.join(runDir, PROGRAM_DIR);
  // Every path below is re-checked for containment before writing: the
  // values were derived from validated relative paths, but compiled
  // values can be hand-built.
  const contained = (rel: string, what: string): string => {
    const target = path.resolve(tempDir, rel);
    if (!target.startsWith(tempDir + path.sep)) {
      throw new Error(`CompiledProgram ${what} '${rel}' escapes its script directory`);
    }
    return target;
  };
  // A multi-file program's entry keeps its place in the layout so its
  // relative imports resolve; a single-file program sits at the root.
  const scriptPath = contained(compiled.entryPath ?? `${compiled.moduleId}.js`, "entry");
  const moduleTargets = Object.entries(compiled.modules ?? {}).map(
    ([rel, code]) => [contained(rel, "module"), code] as const,
  );
  mkdirSync(dirname(scriptPath), { recursive: true });
  writeFileSync(scriptPath, compiled.code, "utf-8");
  for (const [target, code] of moduleTargets) {
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, code, "utf-8");
  }
  // The program is an ES module. It used to sit under agency-lang's own
  // package.json, which says so. Here Node would take the nearest
  // package.json above the Agency home: with none it guesses from the
  // syntax, with one that has no "type" it warns on every start, and with
  // `"type": "commonjs"` the program fails to load.
  writeFileSync(path.join(runDir, "package.json"), '{ "type": "module" }\n', "utf-8");
  // A junction on Windows, which needs no special right; elsewhere the
  // type is ignored. Node follows the link to the real package, so the
  // child loads the same runtime files its bootstrap did.
  const packages = path.join(runDir, "node_modules");
  mkdirSync(packages);
  symlinkSync(packageRoot, path.join(packages, PACKAGE_LINK), "junction");
  return scriptPath;
}

function isRegularFile(file: string): boolean {
  try {
    return lstatSync(file).isFile();
  } catch {
    return false;
  }
}

/**
 * Best-effort delete of the per-run compile output directory.
 *
 * SAFETY: we only delete a run folder: a direct child of `tempRoot` whose
 * name starts with `run-`. The `path.resolve` collapses any `..` segments,
 * so a malicious `compiledPath` like `/anything/../../../etc/passwd` ends
 * up outside `tempRoot` and the rmSync is skipped. The name check keeps
 * the delete off `tempRoot` itself, off `..`, and off anything else that
 * shares the Agency home's temp folder. Even if a malicious caller
 * bypassed everything else, the worst they can do is remove another run's
 * folder, never `~`, `/`, or anything outside `tempRoot`.
 *
 * The run folder holds a link to the whole install. The link is removed
 * by itself first, so the recursive delete never meets it, whatever a
 * platform's `rmSync` does with a link or a junction. If the link cannot
 * be removed, nothing else is deleted.
 */
export function cleanupTempDir(compiledPath: string, tempRoot: string): void {
  try {
    const allowedPrefix = path.resolve(tempRoot);
    // The run folder is the first segment under the temp root; the script
    // itself sits deeper. Anything not inside a run folder is left alone.
    const rel = path.relative(allowedPrefix, path.resolve(compiledPath));
    const first = rel.split(path.sep)[0];
    if (path.isAbsolute(rel) || !first.startsWith(RUN_DIR_PREFIX)) return;
    const tempDir = path.join(allowedPrefix, first);
    if (tempDir.startsWith(allowedPrefix + path.sep)) {
      const link = path.join(tempDir, "node_modules", PACKAGE_LINK);
      if (lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink()) {
        unlinkSync(link);
      }
      rmSync(tempDir, { recursive: true, force: true });
    }
  } catch (_) {
    // Ignore cleanup failures
  }
}

function clearTimer(s: RunSession): void {
  if (s.wallClockTimer) {
    clearTimeout(s.wallClockTimer);
    s.wallClockTimer = null;
  }
}

function settle(s: RunSession, fn: (v: any) => void, value: any): void {
  if (s.settled) return;
  // A reject settle is an abnormal termination (error, unexpected close,
  // guard-trip kill, cancellation): the child did not complete normally, so
  // unsent usage telemetry cannot be ruled out — mark this invocation's usage a
  // trusted lower bound. Normal result/interrupted resolves keep it complete
  // (IPC FIFO guarantees all telemetry preceded the terminal message).
  if (fn === s.rejectPromise) markSessionUsageIncomplete(s);
  s.settled = true;
  clearTimer(s);
  if (s.detachAbortListener) {
    s.detachAbortListener();
    s.detachAbortListener = null;
  }
  cleanupSessionLocks(s.ctx, s.sessionId);
  abortHostCalls(s.hostCalls);
  fn(value);
}

/**
 * The path for a limit violation: stop the child (stopChild.ts), then
 * settle by resolving with the structured limit failure. Skips the kill if
 * we've already settled so we don't signal a process the parent has lost
 * track of.
 */
function settleWithLimitFailure(
  s: RunSession,
  limit: string,
  threshold: number,
  value: number,
  extras: Record<string, any> = {},
): void {
  if (s.settled) return;
  stopChild(s.child);
  // A limit kill resolves with a structured failure (not a reject), so mark the
  // usage incomplete here explicitly — the killed child may not have flushed all
  // of its telemetry.
  markSessionUsageIncomplete(s);
  settle(s, s.resolvePromise, {
    type: "result",
    value: makeLimitFailure(limit, threshold, value, extras),
  } satisfies SessionOutcome);
}

function trySendDecision(s: RunSession, msg: any): void {
  try {
    if (s.child.connected) {
      ipcLog("send", msg);
      s.child.send(msg);
    }
  } catch (_) {
    // IPC channel closed — subprocess is gone
    settle(
      s,
      s.rejectPromise,
      new Error("IPC channel closed while sending decision to subprocess"),
    );
  }
}

/** A subprocess session as the shared handlers see it: a decision goes to
 *  the child over IPC, and an abort kills the child and rejects the
 *  session. `settled` is read from the session each time, because `settle`
 *  sets it there. */
function childSessionOf(s: RunSession): ChildSession {
  return {
    ctx: s.ctx,
    stateStack: s.stateStack,
    parentStore: s.parentStore,
    branchRun: s.branchRun,
    get settled() {
      return s.settled;
    },
    sendDecision: (interruptId, outcome) =>
      trySendDecision(s, { type: "decision", interruptId, outcome } satisfies IpcDecisionMessage),
    abort: (error) => {
      stopChild(s.child);
      settle(s, s.rejectPromise, error);
    },
  };
}

/**
 * Attach a byte-counting forwarder to one of the child's pipe streams. Bytes
 * pass through to `dst` until the cumulative `stdout` limit is hit, at which
 * point we write a truncation marker, stop forwarding, kill the child, and
 * settle with a stdout limit failure.
 */
function attachStdoutForwarder(
  s: RunSession,
  src: NodeJS.ReadableStream | null,
  dst: NodeJS.WriteStream,
): void {
  if (!src) return;
  src.on("data", (chunk: Buffer) => {
    if (s.stoppedForwarding) return;
    const remaining = s.limits.stdout - s.stdoutBytes;
    if (chunk.length <= remaining) {
      s.stdoutBytes += chunk.length;
      dst.write(chunk);
      return;
    }
    if (remaining > 0) dst.write(chunk.subarray(0, remaining));
    const overflow = chunk.length - remaining;
    s.stdoutBytes = s.limits.stdout + overflow;
    dst.write(`\n... [output truncated: stdout limit of ${s.limits.stdout} bytes exceeded]\n`);
    s.stoppedForwarding = true;
    settleWithLimitFailure(s, "stdout", s.limits.stdout, s.stdoutBytes);
  });
}

/** The run one child interrupt's handler chain runs under: the stored
 *  branch run with its own state, its own span stack, and the same threads
 *  seen through the logger for that stack. */
function chainRun(stored: Run, spans: SpanContext[]): Run {
  const log = stored.log.forBranch(stored.globals, spans);
  return detachedRun(stored, { log, threads: stored.threads.sharedView(log) });
}

/** What a child's `from` claims, kept for display: the name of the agent
 *  it says raised the interrupt. */
function claimedName(wireFrom: unknown): string | null {
  const name = (wireFrom as { name?: unknown } | null | undefined)?.name;
  return typeof name === "string" ? name : null;
}

/** The names a child's `from` says are further along the chain. */
function claimedVia(wireFrom: unknown): string[] {
  const via = (wireFrom as { via?: unknown } | null | undefined)?.via;
  return Array.isArray(via) ? via.filter((name): name is string => typeof name === "string") : [];
}

/**
 * The `from` of an interrupt a child sent, given who the child is
 * (`source`, a session's own) and what the child's message claims
 * (`wireFrom`, untrusted). Only this function decides it:
 *
 * - A child with a source, another agent: the source, with the names the
 *   message claims added to `via`. Nothing else in the message is kept, so
 *   an agent cannot say it is at another address or in another group.
 * - A child process whose message has a `from`: the interrupt came from an
 *   agent the child's code called. The names are kept for display, and the
 *   address, the groups and the connection are emptied, because a child
 *   process is trusted less than this one and could claim any of them. A
 *   malformed `from` still counts as one, so such an interrupt is never
 *   taken for the program's own.
 * - A child process whose message has none: none, as for any interrupt of
 *   the program's own code.
 */
export function sourceOfChildInterrupt(
  source: InterruptSource | undefined,
  wireFrom: unknown,
): InterruptSource | undefined {
  const claimsOne = wireFrom !== undefined && wireFrom !== null;
  if (source !== undefined) {
    const claimed = claimsOne ? [claimedName(wireFrom), ...claimedVia(wireFrom)] : [];
    const names = claimed.filter((name): name is string => name !== null);
    return { ...source, via: [...source.via, ...names] };
  }
  if (!claimsOne) {
    return undefined;
  }
  return {
    address: null,
    groups: [],
    connection: null,
    name: claimedName(wireFrom) ?? "",
    via: claimedVia(wireFrom),
  };
}

/** An interrupt a paused child process handed back, as this run surfaces
 *  it: a copy, whose `from` is what `sourceOfChildInterrupt` allows a child
 *  process to say. One with no `from` gets none.
 *
 *  Every copy is marked `fromChildProcess`. The mark is written last, so
 *  nothing the child sent can change it. */
export function surfacedFromChildProcess(sent: SerializedInterrupt): Interrupt {
  const from = sourceOfChildInterrupt(undefined, sent.from);
  const copy: Interrupt = from === undefined ? { ...sent } : { ...sent, from };
  return { ...copy, fromChildProcess: true };
}

/** A child's interrupt as this run's handler chain is handed it. */
function interruptInfoFrom(
  session: ChildSession,
  sent: IpcInterruptMessage["interrupt"],
): InterruptInfo {
  const { effect, message, data, origin, expectsValue, unanswered } = sent;
  const from = sourceOfChildInterrupt(session.source, sent.from);
  const own = { effect, message, data, origin, expectsValue, unanswered };
  // A child process's own scope is adopted into the registry instead.
  return from === undefined ? own : { ...own, from, alwaysScope: sent.alwaysScope };
}

/** Run this run's handler chain for an interrupt its child sent, and send
 *  the child the chain's outcome. */
export async function handleChildInterrupt(session: ChildSession, msg: any): Promise<void> {
  const { effect } = msg.interrupt;
  try {
    // The child carries the scope its effect declaration gave it; this
    // process may never have imported that module. Adoption fills a gap
    // only: a scope this process already holds wins, and a malformed one
    // is ignored, so an untrusted child cannot widen a rule. The registry
    // is one for the whole process, so only a child process's own raise
    // fills it: another agent, called from here or from the child, must
    // not choose the fields a rule pins for an effect this program, or a
    // third agent, also raises. That scope stays on the interrupt.
    const interruptObj = interruptInfoFrom(session, msg.interrupt);
    if (interruptObj.from === undefined) {
      adoptAlwaysScope(effect, msg.interrupt.alwaysScope);
    }
    // Report this process's chain OUTCOME; the child merges and decides.
    // The child's interruptId is relayed into the chain walk so this
    // process's statelog events correlate with the originating interrupt.
    // (gatherChainOutcome itself recurses to OUR parent when this process
    // is also a subprocess — that is what makes nesting compose.)
    //
    // Span isolation: concurrent child interrupts each run their own
    // handler chain here; without a branch-local span stack their
    // handlerChain span pushes/pops would interleave on the shared stack
    // (same discipline runBatch applies to its children).
    // The chain runs under the stored branch run: the run of the call that
    // started the subprocess. Its spans start from that branch's stack.
    const stored = session.branchRun;
    const { outcome } = await session.ctx.statelogClient.runInBranchContext(
      stored.log.snapshotStack(),
      (spans: SpanContext[]) =>
        // A copy with its own state: several interrupts from one child can be
        // answered at once, and none of them is counted against the stored run.
        withRun(chainRun(stored, spans), (run) =>
          whileAnsweringSubprocess(() =>
            gatherChainOutcome(run, interruptObj, session.stateStack, msg.interruptId),
          ),
        ),
    );
    session.sendDecision(msg.interruptId, replyToChild({ session, effect, outcome }));
  } catch (err) {
    session.sendDecision(msg.interruptId, {
      kind: "rejected",
      value: `Parent handler error: ${err instanceof Error ? err.message : String(err)}`,
    });
  }
}

async function handleLockAcquireMessage(s: RunSession, msg: IpcLockAcquireMessage): Promise<void> {
  const ownerId = `ipc:${s.sessionId}:${msg.ownerId ?? msg.requestId}`;
  try {
    // Mid-tree processes RELAY lock requests upward instead of acquiring
    // locally, so the whole nested subprocess tree shares the ROOT's lock
    // domain — a grandchild contends with a lock the root holds.
    const lockOpts = {
      ownerId,
      ...(msg.timeoutMs !== undefined ? { timeoutMs: msg.timeoutMs } : {}),
      ...(msg.warnAfterMs !== undefined ? { warnAfterMs: msg.warnAfterMs } : {}),
    };
    const release = isIpcMode()
      ? await sendLockAcquireToParent(msg.name, lockOpts)
      : await acquireLocalLock(s.ctx, msg.name, lockOpts);
    if (s.settled) {
      // The session died while this acquire was parked (kill paths: guard
      // trip, wall-clock, abort...). Registering now would mint a lock on a
      // dead session that nothing ever releases — settle-time
      // cleanupSessionLocks already ran, and if the dying child held the
      // contended lock, that cleanup is exactly what resolved this acquire.
      release();
      return;
    }
    registerSessionLock(s.ctx, s.sessionId, lockReleaserKey(msg.name, ownerId), release);
    trySendDecision(s, {
      type: "lockGranted",
      requestId: msg.requestId,
    } satisfies IpcLockGrantedMessage);
  } catch (err) {
    trySendDecision(s, {
      type: "lockGranted",
      requestId: msg.requestId,
      error: err instanceof Error ? err.message : String(err),
    } satisfies IpcLockGrantedMessage);
  }
}

function handleLockReleaseMessage(s: RunSession, msg: IpcLockReleaseMessage): void {
  const ownerId = `ipc:${s.sessionId}:${msg.ownerId ?? msg.requestId}`;
  releaseSessionOwner(s.ctx, s.sessionId, lockReleaserKey(msg.name, ownerId));
}

/**
 * Subprocess sent a structured `error` message; if it parses as a
 * limit_exceeded payload, surface it as the same Result.failure shape that
 * the parent-detected limits produce. Otherwise propagate as a plain error.
 */
function handleErrorMessage(s: RunSession, msg: any): void {
  let parsed: any = null;
  try {
    parsed = JSON.parse(msg.error);
  } catch (_) {
    /* not JSON */
  }
  if (parsed?.reason === "limit_exceeded") {
    // A child that refused its own oversized interrupt goes on running.
    stopChild(s.child);
    settle(s, s.resolvePromise, {
      type: "result",
      value: makeLimitFailure(
        parsed.limit,
        parsed.threshold,
        parsed.value,
        parsed.samplePrefix !== undefined ? { samplePrefix: parsed.samplePrefix } : {},
      ),
    } satisfies SessionOutcome);
  } else {
    settle(s, s.rejectPromise, new Error(msg.error));
  }
}

/** Child (or descendant, via relay) reported a paid call. Bill it to the
 * run() call-site stack via the same billCharge every in-process paid
 * site uses: localCost (parent getCost() reflects child spend live) plus
 * the guards — and billCharge re-emits upward when THIS process is
 * itself a subprocess, which is what relays grandchild spend to the root
 * with no explicit plumbing. Billing is unconditional (the spend already
 * happened, even post-settle); enforcement only runs on a live session:
 * a trip kills the child and REJECTS the session with the guard-trip
 * abort, which propagates through invokeSubprocess → runBatch (errors
 * win over interrupts) → the stdlib run() plain `try` re-throws trips →
 * the user's owning guard(cost:) boundary converts it to the standard
 * cost-limit Failure.
 *
 * MUST STAY SYNCHRONOUS: handleChildMessage void-invokes its async
 * dispatch, so arrival-order processing (all telemetry before the
 * child's own terminal message, per IPC FIFO) holds only while this
 * path contains no awaits — an await before enforcement would let a
 * fast child's result settle the session before the trip fires.
 *
 * Known getCost() edge: post-settle billing (possible only on kill
 * paths — FIFO rules it out on normal completion) charges the shared
 * guard REFERENCES correctly, but the localCost increment can land
 * after a fork branch's cost delta has already propagated at join, so
 * getCost() may slightly undercount on abnormal termination. Budgets
 * never undercount; do not "fix" this by skipping post-settle billing. */
/** Account a child's usage delta against THIS session's parent target (out of
 * any ALS frame — we pass `s.ctx`/`s.stateStack` explicitly): bill the parent's
 * cost guards, merge the parent's invocation meter, and re-relay the delta once
 * if this run has a parent of its own (grandchild propagation). Billing is
 * unconditional (the spend already happened, even post-settle); enforcement only
 * runs on a live session, and a trip aborts the session: for a subprocess, that
 * kills the child and rejects the session. */
function accountChildUsage(session: ChildSession, delta: NormalizedDelta): void {
  recordNormalizedUsageDelta(session.ctx, session.stateStack, delta);
  if (session.settled) return;
  try {
    session.stateStack.enforceGuards();
  } catch (err) {
    session.abort(err);
  }
}

/** Full per-invocation usage delta from a child. Recovered field-by-field from
 *  untrusted input by `normalizeIpcUsageDelta`: independently-valid money and
 *  tokens survive a malformed sibling, an unusable attribution entry is omitted
 *  and degrades `complete`, and only a wholly non-object message is
 *  dropped. The recovered delta (including its `attributionLost`) then flows
 *  through the same accounting sink as an in-process charge. */
export function handleChildUsage(session: ChildSession, msg: IpcInvocationUsageMessage): void {
  const delta = normalizeIpcUsageDelta(msg);
  if (!delta) return;
  accountChildUsage(session, delta);
}

/** `handleChildUsage` for a subprocess session. `handleChildMessage` reaches
 *  the shared handler through `handleChildSessionMessage`; this is for a
 *  caller that holds the session and one message. */
export function handleInvocationUsageMessage(s: RunSession, msg: IpcInvocationUsageMessage): void {
  handleChildUsage(childSessionOf(s), msg);
}

/** A child reported that its (or a descendant's) usage telemetry may be
 *  incomplete. Mark this invocation's usage a lower bound and relay once. */
export function handleChildUsageIncomplete(session: Pick<ChildSession, "ctx">): void {
  markSessionUsageIncomplete(session);
}

/** `handleChildUsageIncomplete` for a subprocess session. */
export function handleInvocationUsageIncompleteMessage(s: RunSession): void {
  handleChildUsageIncomplete(s);
}

/** Mark the owning invocation's usage as no longer guaranteed complete, guarding
 *  a minimal test ctx. Used on every abnormal termination so a killed child's
 *  unsent telemetry is never presented as an authoritative total. */
function markSessionUsageIncomplete(s: Pick<ChildSession, "ctx">): void {
  if (s.ctx && s.ctx.invocationUsage) markInvocationUsageIncompleteAt(s.ctx);
}

function isForwardableCallbackName(name: unknown): name is CallbackName {
  return (
    typeof name === "string" &&
    (VALID_CALLBACK_NAMES as readonly string[]).includes(name) &&
    // Reject the same names the child-side sender denylists. The child never
    // forwards these, but a version-skewed or future-refactored child might; a
    // JSON-stripped onOAuthRequired/onStream would fire a broken (function-less)
    // parent callback, so the guard must match its name and exclude them.
    !(NON_FORWARDABLE_CALLBACKS as readonly string[]).includes(name)
  );
}

/** Every callback a child's event can fire in this run: the names
 *  `handleChildCallback` acts on. A transport that can tell its child
 *  which events to send starts from this list. */
export function forwardableCallbackNames(): CallbackName[] {
  return VALID_CALLBACK_NAMES.filter(isForwardableCallbackName);
}

/**
 * Give a forwarded onAgentStart payload a REAL parent-owned cancel().
 *
 * The child's own cancel function was stripped by JSON. The parent owns the
 * child session, so a parent onAgentStart callback that calls cancel() aborts
 * it: for a subprocess, that stops the child (stopChild.ts) and settles run() as
 * cancelled.
 *
 * BEST-EFFORT and ASYNC — NOT the in-process semantic. In-process, cancel()
 * throws synchronously and PREVENTS the agent from running. Here the child fires
 * onAgentStart and proceeds without back-pressure (fire-and-forget), so the
 * parent's cancel arrives later and kills a child that may already be mid-run or
 * finished. If the child's terminal result wins the race, settle()'s `s.settled`
 * guard makes the cancel a silent no-op. Killing the child is the closest
 * approximation this one-way channel allows.
 *
 * The `typeof data === object` guard is defensive: the child is the less-trusted
 * party, so we do not spread a malformed non-object payload.
 */
function withParentCancel(session: ChildSession, data: unknown): unknown {
  if (typeof data !== "object" || data === null) return data;
  return {
    ...(data as Record<string, unknown>),
    cancel: (reason?: string) => session.abort(new AgencyCancelledError(reason)),
  };
}

/**
 * Fire the PARENT's registered callbacks for an event forwarded from a child.
 *
 * MUST STAY SYNCHRONOUS (like handleTelemetryMessage): handleChildMessage
 * void-invokes its async dispatch, so FIFO arrival-order processing holds only
 * while this path has no awaits. Parent callbacks fire fire-and-forget (void
 * invokeCallbacks) so a slow or throwing parent callback cannot wedge the pump.
 *
 * invokeCallbacks re-emits upward when THIS process is itself a subprocess, so a
 * grandchild's event relays to the root with no explicit relay code.
 *
 * Fires on the parent's FULL stack (ctx.stateStack), NOT the run() call-site
 * slice s.stateStack: a parent callback registered on an ancestor frame (e.g. a
 * node-level `callback("onNodeStart")` above the run() call) is only reachable by
 * walking the full stack, exactly as an in-process event does via callHook (which
 * omits stateStack and defaults to ctx.stateStack). Passing s.stateStack here
 * would silently miss those ancestor-frame callbacks.
 */
export function handleChildCallback(session: ChildSession, msg: IpcCallbackMessage): void {
  if (session.settled) return; // drop post-settle events
  if (!isForwardableCallbackName(msg.name)) return; // child is less-trusted

  const data = msg.name === "onAgentStart" ? withParentCancel(session, msg.data) : msg.data;
  // Fire under a copy of the stored parent run, so an AgencyFunction callback
  // body sees the parent's real globals and threads.
  // Firing is fire-and-forget, but NOT bare `void`: fireWithGuard re-throws
  // AgencyAbort (a cost-guard trip or cancellation raised inside a parent
  // callback), so invokeCallbacks can reject. A bare void would orphan that as
  // an unhandledRejection (Node may terminate) AND lose the trip. Route an
  // AgencyAbort to the session exactly as handleTelemetryMessage routes a
  // guard trip (abort it: kill the child, settle the run); log anything else.
  // Attaching the handler is synchronous, so FIFO arrival-order processing
  // still holds.
  const fire = (run: Run) =>
    invokeCallbacks(run, { name: msg.name, data }).catch((err) => {
      if (err instanceof AgencyAbort) {
        session.abort(err);
        return;
      }
      ipcLog("recv", {
        type: "callback_fire_error",
        name: msg.name,
        detail: err instanceof Error ? err.message : String(err),
      });
    });
  withRun(detachedRun(session.parentStore, {}), fire);
}

/** `handleChildCallback` for a subprocess session. `handleChildMessage`
 *  reaches the shared handler through `handleChildSessionMessage`; this is
 *  for a caller that holds the session and one message. */
export function handleCallbackMessage(s: RunSession, msg: IpcCallbackMessage): void {
  handleChildCallback(childSessionOf(s), msg);
}

/** The messages `handleChildSessionMessage` acts on: the ones a child of
 *  any kind sends while it runs. How a child's call ends (`result`,
 *  `interrupted`, `error`) and its locks are the transport's. */
const CHILD_SESSION_MESSAGE_TYPES: readonly string[] = [
  "interrupt",
  "invocationUsage",
  "invocationUsageIncomplete",
  "callback",
];

function isChildSessionMessage(message: unknown): boolean {
  // Null-safe, as isObservationalMessage is: a child can send anything.
  const type = (message as { type?: unknown } | null | undefined)?.type;
  return typeof type === "string" && CHILD_SESSION_MESSAGE_TYPES.includes(type);
}

/**
 * Act on one message from a child: answer an interrupt with this run's
 * chain outcome, fire this run's callbacks for an event, or count spend.
 * Returns false for a message it does not know, which the transport
 * handles itself, and it has done nothing with that message.
 *
 * The usage and callback messages are acted on before this returns its
 * promise, with no await in front of them, so a transport that calls this
 * for each message as it arrives keeps arrival order (see
 * `accountChildUsage`).
 */
export async function handleChildSessionMessage(
  session: ChildSession,
  message: unknown,
): Promise<boolean> {
  if (!isChildSessionMessage(message)) {
    return false;
  }
  const msg = message as SubprocessToParent;
  if (msg.type === "interrupt") {
    await handleChildInterrupt(session, msg);
  } else if (msg.type === "invocationUsage") {
    handleChildUsage(session, msg);
  } else if (msg.type === "invocationUsageIncomplete") {
    handleChildUsageIncomplete(session);
  } else if (msg.type === "callback") {
    handleChildCallback(session, msg);
  }
  return true;
}

/** Message types whose delivery is observational — an oversize or
 * unserializable one is DROPPED, never fatal, because it cannot affect the run
 * outcome (unlike result/interrupt/error/lock messages, which must settle or
 * kill the run). Extend this list when adding another fire-and-forget message. */
const OBSERVATIONAL_MESSAGE_TYPES: readonly string[] = ["callback"];

function isObservationalMessage(msg: unknown): boolean {
  // Null-safe: handleChildMessage runs on arbitrary values from an untrusted
  // child. A child sending `undefined`/`null` makes serializedByteLength !ok and
  // reaches here; reading `.type` off a non-object must not throw (that would
  // leave the session unsettled — the exact failure the serialize guard avoids).
  const type = (msg as { type?: unknown } | null | undefined)?.type;
  return typeof type === "string" && OBSERVATIONAL_MESSAGE_TYPES.includes(type);
}

export async function handleChildMessage(s: RunSession, msg: any): Promise<void> {
  ipcLog("recv", msg);
  // Defensively serialize once: a non-serializable value (circular refs,
  // BigInt) would otherwise throw inside the event handler and leave the
  // session unsettled, hanging _run's Promise.
  const serialized = serializedByteLength(msg);
  if (!serialized.ok) {
    // An observational message is never worth killing the run over.
    if (isObservationalMessage(msg)) {
      ipcLog("recv", {
        type: "observational_dropped",
        messageType: msg.type,
        reason: "unserializable",
      });
      return;
    }
    settle(
      s,
      s.rejectPromise,
      new Error(`Failed to serialize subprocess message: ${serialized.error}`),
    );
    return;
  }
  if (serialized.byteLength > s.limits.ipcPayload) {
    // Drop an oversize observational message rather than settleWithLimitFailure
    // (which kills the run) — preserves the pure-observation invariant.
    if (isObservationalMessage(msg)) {
      ipcLog("recv", { type: "observational_dropped", messageType: msg.type, reason: "oversize" });
      return;
    }
    settleWithLimitFailure(s, "ipc_payload", s.limits.ipcPayload, serialized.byteLength, {
      samplePrefix: serialized.serialized.slice(0, 1024),
    });
    return;
  }
  // Checked here, and not by awaiting the call for every message: a
  // `result` must settle the session in the same turn it arrives in.
  if (isChildSessionMessage(msg)) {
    await handleChildSessionMessage(childSessionOf(s), msg);
  } else if (msg.type === "result") {
    settle(s, s.resolvePromise, { type: "result", value: msg.value } satisfies SessionOutcome);
  } else if (msg.type === "interrupted") {
    settle(s, s.resolvePromise, { type: "interrupted", msg } satisfies SessionOutcome);
  } else if (msg.type === "error") {
    handleErrorMessage(s, msg);
  } else if (msg.type === "hostCall" || msg.type === "hostCancel") {
    // Only a child process is answered: a connected agent's messages go
    // through the shared child session code, which has no such case.
    await answerHostMessage(s, msg, (reply) => trySendDecision(s, reply));
  } else if (msg.type === "lockAcquire") {
    await handleLockAcquireMessage(s, msg);
  } else if (msg.type === "lockRelease") {
    handleLockReleaseMessage(s, msg);
  }
}

function handleChildClose(s: RunSession, code: number | null, signal: NodeJS.Signals | null): void {
  if (s.settled) return;
  // V8 OOM signatures: SIGABRT (V8 abort on OOM), or exit code 134
  // (SIGABRT translated to 128+6 by Node on Unix). Conservative: only those
  // signatures count as memory limit; other crashes are generic failures.
  const isLikelyOom = signal === "SIGABRT" || code === 134;
  if (isLikelyOom) {
    settleWithLimitFailure(s, "memory", s.limits.memory, s.limits.memory);
  } else {
    settle(
      s,
      s.rejectPromise,
      new Error(
        `Subprocess exited unexpectedly with code ${code}${signal ? ` signal ${signal}` : ""}`,
      ),
    );
  }
}

/**
 * Wire up all event handlers on the child process and kick off execution by
 * sending the (prebuilt) startup instruction over IPC.
 * Exported for unit tests: the per-segment wall-clock property (timer armed
 * per session, cleared at settle, never firing across a pause) is pinned
 * with fake timers here rather than by a timing-arithmetic execution test.
 */
export function attachSessionHandlers(
  s: RunSession,
  instruction: RunInstruction | ResumeInstruction,
): void {
  attachStdoutForwarder(s, s.child.stdout, process.stdout);
  attachStdoutForwarder(s, s.child.stderr, process.stderr);

  s.wallClockTimer = setTimeout(() => {
    s.wallClockTimer = null;
    const elapsed = Date.now() - s.startedAt;
    settleWithLimitFailure(s, "wall_clock", s.limits.wallClock, elapsed);
  }, s.limits.wallClock);

  s.child.on("message", (msg: any) => {
    void handleChildMessage(s, msg);
  });
  s.child.on("close", (code, signal) => handleChildClose(s, code, signal));
  s.child.on("error", (err: Error) =>
    settle(s, s.rejectPromise, new Error(`Subprocess error: ${err.message}`)),
  );

  ipcLog("send", instruction);
  s.child.send(instruction);
}

/** Stop the child when `cancel` fires or a root budget's time is up. A
 *  cancel settles the session with a bare cancel. A budget settles it with
 *  the budget's overrun, which carries the trip, so the run ends as an
 *  overrun of the budget. True when one had already fired. */
export function stopOnAbort(
  session: RunSession,
  cancel: AbortSignal | undefined,
  budgets: RootBudgetWatch[],
): boolean {
  const signals = budgets.map((budget) => budget.signal);
  const sources = cancel ? [cancel, ...signals] : signals;
  if (sources.length === 0) {
    return false;
  }
  const signal = AbortSignal.any(sources);
  const onAbort = () => {
    const spent = budgets.find((budget) => budget.signal.aborted);
    stopChild(session.child);
    settle(session, session.rejectPromise, spent ? spent.overrun() : new AgencyCancelledError());
  };
  if (signal.aborted) {
    onAbort();
    return true;
  }
  signal.addEventListener("abort", onAbort, { once: true });
  session.detachAbortListener = () => signal.removeEventListener("abort", onAbort);
  return false;
}

/** Fork the bootstrap and run one subprocess execution segment to its
 * terminal message. Owns the whole session lifecycle the old `_run`
 * promise owned: limits, stdout forwarding, lock brokering, the
 * per-interrupt chain bridge, and teardown. An aborted `abortSignal`
 * (parent cancellation, race loss) or root time budget stops the child. */
async function runSubprocessSession(opts: {
  ctx: any;
  stateStack: any;
  parentStore: Run;
  branchRun: Run;
  instruction: RunInstruction | ResumeInstruction;
  limits: RunLimits;
  cwd?: string;
  abortSignal?: AbortSignal;
  budgets: RootBudgetWatch[];
}): Promise<SessionOutcome> {
  // stdio fds 1/2 piped (not inherit) so we can byte-count and truncate
  // when the stdout limit is exceeded; bytes still forward through to the
  // parent's own stdout/stderr until the limit hits.
  const child = fork(
    subprocessBootstrapPath,
    [],
    buildForkOptions({ limits: opts.limits, cwd: opts.cwd }),
  );

  return new Promise((resolvePromise, rejectPromise) => {
    const session: RunSession = {
      sessionId: nanoid(),
      child,
      limits: opts.limits,
      ctx: opts.ctx,
      stateStack: opts.stateStack,
      parentStore: opts.parentStore,
      branchRun: opts.branchRun,
      resolvePromise,
      rejectPromise,
      settled: false,
      startedAt: Date.now(),
      wallClockTimer: null,
      stdoutBytes: 0,
      stoppedForwarding: false,
      detachAbortListener: null,
      hostCalls: {},
    };
    if (stopOnAbort(session, opts.abortSignal, opts.budgets)) {
      return;
    }
    attachSessionHandlers(session, opts.instruction);
  });
}

/** Pick run-vs-resume declaratively from the presence of a saved pause
 * payload. */
function resolveInstruction(args: {
  ctx: any;
  saved: SubprocessResumePayload | undefined;
  scriptPath: string;
  node: string;
  nodeArgs: Record<string, any>;
  limits: RunLimits;
  configOverrides?: Partial<AgencyConfig>;
  identity?: SubprocessIdentity;
}): RunInstruction | ResumeInstruction {
  if (args.saved) {
    return buildResumeInstruction({
      scriptPath: args.scriptPath,
      saved: args.saved,
      responses: collectSubprocessResponses(args.ctx, args.saved),
      limits: args.limits,
      configOverrides: args.configOverrides,
      identity: args.identity,
    });
  }
  return buildRunInstruction({
    scriptPath: args.scriptPath,
    node: args.node,
    args: args.nodeArgs,
    limits: args.limits,
    configOverrides: args.configOverrides,
    identity: args.identity,
  });
}

/** One subprocess execution segment: materialize code, pick run-vs-resume
 * from the saved payload, run the session, and translate the outcome —
 * `interrupted` saves the payload and returns rehydrated interrupts (which
 * runBatch stamps with the parent-side shared checkpoint); `result` clears
 * the payload and returns the value. */
async function invokeSubprocess(args: {
  ctx: any;
  stateStack: any;
  parentStore: Run;
  branchRun: Run;
  parentFrame: State;
  compiled: CompiledProgramValue;
  node: string;
  nodeArgs: Record<string, any>;
  limits: RunLimits;
  configOverrides?: Partial<AgencyConfig>;
  cwd?: string;
  abortSignal?: AbortSignal;
  spanId?: string;
  childDepth?: number;
  cappedMaxDepth?: number;
  trustedModules: TrustedModules[];
  budgets: RootBudgetWatch[];
  modelCalls: ModelCallLimits | undefined;
}): Promise<any> {
  const tempRoot = await openRunTempRoot(args.ctx.host);
  const scriptPath = materializeCompiledScript(args.compiled, {
    tempRoot,
    packageRoot: agencyPackageRoot,
  });
  const startedAt = performance.now();
  let subprocessSessionId = "";
  try {
    const saved = loadSubprocessPayload(args.parentFrame);
    // One stable session id per logical child run: minted at first fork,
    // reused from the payload on every resume segment.
    subprocessSessionId = saved?.subprocessSessionId || nanoid();
    // Emitted (and awaited) BEFORE the fork so this line lands in the log
    // ahead of any child events — it is what introduces the subprocessRun
    // span to the log viewer, and the child's span parentage resolves
    // against it.
    await args.branchRun.log.subprocessStarted({
      moduleId: args.compiled.moduleId,
      node: args.node,
      subprocessSessionId,
      mode: saved ? "resume" : "run",
      depth: args.childDepth ?? 1,
    });
    const instruction = resolveInstruction({
      ctx: args.ctx,
      saved,
      scriptPath,
      node: args.node,
      nodeArgs: args.nodeArgs,
      limits: args.limits,
      configOverrides: args.configOverrides,
      identity: {
        runId: args.ctx.getRunId(),
        subprocessSessionId,
        ...(args.spanId ? { spanContext: args.spanId } : {}),
        ...(args.childDepth !== undefined ? { depth: args.childDepth } : {}),
        ...(args.cappedMaxDepth !== undefined ? { maxDepth: args.cappedMaxDepth } : {}),
        trustedModules: args.trustedModules,
        underPolicy: isUnderPolicy(args.branchRun),
        inToolCall: args.ctx.hasToolContext(args.branchRun),
        sendLog: logReceivers(args.ctx).length > 0,
        hostFunctions: providedHostFunctions(args.ctx),
        capabilities: args.ctx.host.capabilities,
        sandbox: shellSandboxOf(args.ctx.host),
        redactions: argRedactions(args.nodeArgs, args.branchRun.globals),
        modelCalls: args.modelCalls,
      },
    });
    const outcome = await runSubprocessSession({
      ctx: args.ctx,
      stateStack: args.stateStack,
      parentStore: args.parentStore,
      branchRun: args.branchRun,
      instruction,
      limits: args.limits,
      cwd: args.cwd,
      abortSignal: args.abortSignal,
      budgets: args.budgets,
    });
    const endEvent = (outcomeLabel: "success" | "interrupted" | "failure") =>
      args.branchRun.log.subprocessEnd({
        moduleId: args.compiled.moduleId,
        node: args.node,
        subprocessSessionId,
        outcome: outcomeLabel,
        timeTaken: performance.now() - startedAt,
      });
    if (outcome.type === "interrupted") {
      await endEvent("interrupted");
      // Opaque payload: serialized with the parent frame; NEVER walked by
      // State.toJSON — the child checkpoint belongs to another process and
      // must not be spliced into the parent replay.
      saveSubprocessPayload(args.parentFrame, {
        childCheckpoint: outcome.msg.checkpoint,
        interrupts: outcome.msg.interrupts,
        node: args.node,
        subprocessSessionId: outcome.msg.subprocessSessionId,
      });
      // Rehydrate WITHOUT checkpoints; runBatch stamps the parent-side
      // shared checkpoint and overwrites intr.checkpoint on each.
      return outcome.msg.interrupts.map(surfacedFromChildProcess);
    }
    await endEvent("success");
    clearSubprocessPayload(args.parentFrame);
    return outcome.value;
  } catch (err) {
    await args.branchRun.log.subprocessEnd({
      moduleId: args.compiled.moduleId,
      node: args.node,
      subprocessSessionId,
      outcome: "failure",
      timeTaken: performance.now() - startedAt,
    });
    throw err;
  } finally {
    cleanupTempDir(scriptPath, tempRoot);
  }
}

/**
 * Fork a compiled Agency program as a subprocess and manage the IPC protocol.
 * A runBatch adopter with a single child: relays subprocess interrupts
 * through the parent's handler chain, and — when the child pauses itself —
 * surfaces the child's interrupts to this process's caller with a
 * parent-side shared checkpoint stamped by runBatch.
 */
export async function _run(
  compiled: CompiledProgramValue,
  node: string,
  args: Record<string, any>,
  wallClock: number,
  memory: number,
  ipcPayload: number,
  stdout: number,
  configOverrides?: Partial<AgencyConfig>,
  cwd?: string,
  maxDepth: number = DEFAULT_MAX_SUBPROCESS_DEPTH,
): Promise<any> {
  return _runFor(
    currentRun(),
    compiled,
    node,
    args,
    wallClock,
    memory,
    ipcPayload,
    stdout,
    configOverrides,
    cwd,
    maxDepth,
  );
}

/** `_run` for a run the caller already holds. Generated code wraps this one
 *  as an AgencyFunction, whose body is handed the run first. */
/** The list a child may compile against: this process's whole list when
 *  every file the child's program is marked as loading sits under a trusted
 *  compiled directory, and none otherwise. A program that loads host code is
 *  a host program, and a trusted tool inside it may run a nested workflow
 *  over tools from any entry. A program compiled without the list, such as
 *  one a model wrote and ran with `runCode`, carries an empty mark, so
 *  neither it nor any program it runs can reach a trusted directory. The
 *  mark is part of what `compile` signs, so the calling program cannot
 *  change it. A mark naming a file outside every entry passes down nothing,
 *  as when the config changed since the program was compiled. Throws when a
 *  config entry does not resolve. */
export function trustedModulesForChild(
  ctx: RuntimeContext<any>,
  compiled: { trustedModules?: string[] },
): TrustedModules[] {
  const marked = compiled.trustedModules ?? [];
  if (marked.length === 0) return [];
  const list = effectiveTrustedModules(ctx);
  const underTrusted = (file: string): boolean =>
    list.some((entry) => isStrictDescendant(entry.compiled, file));
  return marked.every(underTrusted) ? list : [];
}

export async function _runFor(
  store: Run,
  compiled: CompiledProgramValue,
  node: string,
  args: Record<string, any>,
  wallClock: number,
  memory: number,
  ipcPayload: number,
  stdout: number,
  configOverrides?: Partial<AgencyConfig>,
  cwd?: string,
  maxDepth: number = DEFAULT_MAX_SUBPROCESS_DEPTH,
): Promise<any> {
  const { ctx, stack: stateStack } = store;
  requireCapabilities(ctx.host, ["subprocess"], "run");

  // Nested subprocesses are allowed: every run() is gated by a std::run
  // interrupt flowing through the distributed handler chain, and this depth
  // cap backstops handlers that blindly approve.
  const childDepth = (ctx.subprocessDepth ?? 0) + 1;
  const cappedMaxDepth = resolveDepthCap(maxDepth);
  if (childDepth > cappedMaxDepth) {
    return makeLimitFailure("depth", cappedMaxDepth, childDepth);
  }

  const limits = clampLimits({ wallClock, memory, ipcPayload, stdout });

  // A program that is not as `compile` made it, or a config entry that does
  // not resolve, is the run's failure, not a throw. `run` checked the program
  // before it asked, but the program may have paused since, and a paused
  // program can be resumed from a checkpoint it wrote itself.
  let program: CompiledProgramValue;
  let trustedModules: TrustedModules[];
  try {
    program = verifiedProgram(compiled, ctx.host);
    trustedModules = trustedModulesForChild(ctx, program);
  } catch (error) {
    return failure(error instanceof Error ? error.message : String(error));
  }

  // The child runs a program compiled in the sandbox, which baked the
  // built-in model and provider and none of the parent's `agency.json`. So the
  // parent sends its own settings (model, keys, base URLs, tool caps, limits),
  // its provider modules with absolute paths, so they resolve under any
  // `run(cwd:)`, and its effective statelog sink. The caller's explicit
  // overrides win over all of them; `run(logFile:)` is one. (The
  // `AGENCY_PROVIDER_MODULES` env var reaches the child through
  // buildForkOptions, with the rest of the parent's environment.)
  const parentSettings = withBranchDefaults(ctx, stateStack.other.llmDefaults ?? {});
  const inherited = withParentConfig(configOverrides, parentConfigOverrides(parentSettings));
  const modelCalls = modelCallLimitsForChild(
    ctx.restrictChildModelCalls,
    parentSettings.smoltalkDefaults,
  );
  const withModules = withParentProviderModules(inherited, ctx.providerModules);
  const mergedConfigOverrides = withParentStatelog(withModules, ctx.getStatelogSink());

  const parentFrame = stateStack.lastFrame();

  // The parent-side umbrella span for this subprocess segment. Its id is
  // handed to the child (spanContext), whose statelog client adopts it as
  // an external root — child spans nest under this one in the shared trace.
  const spanId = store.log.startSpan("subprocessRun");
  try {
    const batchResult = await runBatch<any>({
      run: store,
      ctx,
      parentStack: stateStack, // the local slice from ALS — slice rule
      parentFrame,
      // `store.callsite` is set by Runner.runInScope for every generated
      // step; it is undefined only in bootstrap-frame contexts, where the
      // fallback keeps checkpoint metadata attributable.
      checkpointLocation: store.callsite ?? {
        moduleId: "",
        scopeName: "_run",
        stepPath: "subprocess",
      },
      mode: "all",
      children: [
        {
          key: "subprocess_0",
          invoke: (branchRun: Run, childStack: StateStack, abortSignal: AbortSignal) =>
            invokeSubprocess({
              ctx,
              stateStack,
              parentStore: store,
              branchRun,
              parentFrame,
              compiled: program,
              node,
              nodeArgs: args,
              limits,
              configOverrides: mergedConfigOverrides,
              // The child builds a default host of its own, held to this
              // host's capabilities and sandbox (`limitDefaultHost`). Its folder is
              // the one its process starts in. So it is started in this
              // run's folder, or in the folder the caller named, measured
              // from this run's folder. That keeps `cwd()` and a policy's
              // `.` the same on both sides when this run's host was given
              // a folder. No folder arrives as "" or as nothing.
              cwd: path.resolve(ctx.host.system.cwd(), cwd ?? ""),
              // A cancel of the run aborts only the run's own signal, and a
              // lost race aborts only the branch's, so the child is given
              // both. `ctx.getAbortSignal(childStack)` is not used here: it
              // also fires when an ordinary time guard's limit passes. That
              // guard may be granted more time, and a stopped child cannot
              // carry on.
              abortSignal: AbortSignal.any([abortSignal, ctx.getAbortSignal()]),
              // The branch's copies of the run's root time budgets, which
              // runBatch armed before this call.
              budgets: rootBudgetWatches(childStack, ctx.stateStack),
              spanId,
              childDepth,
              cappedMaxDepth,
              trustedModules,
              modelCalls,
            }),
        },
      ],
    });
    if (batchResult.kind === "interrupts") return batchResult.interrupts;
    return batchResult.values[0];
  } finally {
    store.log.endSpan(spanId);
  }
}

/**
 * Forward the parent's statelog sink to a subprocess so child events land in
 * the SAME log the parent writes — nested under the parent's subprocessRun
 * span via the inherited runId + adopted span root. Without this, a child
 * compiled at runtime has observability baked OFF and its execution is
 * invisible in the parent's logs.
 *
 * Precedence: an explicit child logFile from the caller (run(logFile:))
 * always wins; a parent with observability disabled forwards nothing. The
 * parent's logFile is absolutized against the parent's cwd so a child
 * launched with a different `cwd` still appends to the same file.
 */
export function withParentStatelog(
  overrides: Partial<AgencyConfig> | undefined,
  parentConfig: {
    observability?: boolean;
    host?: string;
    apiKey?: string;
    projectId?: string;
    requestTimeoutMs?: number;
    maxValueChars?: number;
    metadata?: NonNullable<AgencyConfig["log"]>["metadata"];
    logFile?: string;
  },
): Partial<AgencyConfig> | undefined {
  if (overrides?.log?.logFile) return overrides;
  if (!parentConfig.observability) return overrides;
  const logFile = parentConfig.logFile
    ? path.isAbsolute(parentConfig.logFile)
      ? parentConfig.logFile
      : path.resolve(process.cwd(), parentConfig.logFile)
    : undefined;
  // Forward the parent's EFFECTIVE remote sink (host/apiKey/projectId/…) so the
  // child traces to the same destination and credential — this is what carries a
  // per-invocation observability override into a subprocess. Parent values win
  // over the child's own `log` (the child inherits the parent's trace).
  const inheritedLog: NonNullable<AgencyConfig["log"]> = {
    ...(parentConfig.host !== undefined ? { host: parentConfig.host } : {}),
    ...(parentConfig.apiKey !== undefined ? { apiKey: parentConfig.apiKey } : {}),
    ...(parentConfig.projectId !== undefined ? { projectId: parentConfig.projectId } : {}),
    ...(parentConfig.requestTimeoutMs !== undefined
      ? { requestTimeoutMs: parentConfig.requestTimeoutMs }
      : {}),
    ...(parentConfig.maxValueChars !== undefined
      ? { maxValueChars: parentConfig.maxValueChars }
      : {}),
    ...(parentConfig.metadata !== undefined ? { metadata: parentConfig.metadata } : {}),
    ...(logFile ? { logFile } : {}),
  };
  const mergedLog = { ...overrides?.log, ...inheritedLog };
  return {
    ...overrides,
    observability: true,
    ...(Object.keys(mergedLog).length > 0 ? { log: mergedLog } : {}),
  };
}

/** The parent's config under the caller's explicit overrides, key by key,
 *  except that a model and its provider go together: an override that names
 *  `client.defaultModel` without `client.defaultProvider` drops the parent's
 *  provider, so smoltalk picks one from the model name. This is the rule
 *  `applyCliFlags` applies to a bare `--model`. */
export function withParentConfig(
  overrides: Partial<AgencyConfig> | undefined,
  parentConfig: Partial<AgencyConfig>,
): Partial<AgencyConfig> {
  const explicit = overrides ?? {};
  const bareModel =
    explicit.client?.defaultModel !== undefined && explicit.client.defaultProvider === undefined;
  let base = parentConfig;
  if (bareModel && parentConfig.client !== undefined) {
    const { defaultProvider: _dropped, ...client } = parentConfig.client;
    base = { ...parentConfig, client };
  }
  return mergeConfig(base, explicit) as Partial<AgencyConfig>;
}

/**
 * Merge the parent's provider-module paths into the config overrides sent to a
 * subprocess, resolving relative paths to absolute against the parent's cwd so
 * they still resolve in a child launched with a different `cwd`. Returns the
 * overrides unchanged when the parent has no configured provider modules.
 */
export function withParentProviderModules(
  overrides: Partial<AgencyConfig> | undefined,
  parentModules: string[],
): Partial<AgencyConfig> | undefined {
  if (!parentModules || parentModules.length === 0) return overrides;
  const absolute = parentModules.map((p) =>
    path.isAbsolute(p) ? p : path.resolve(process.cwd(), p),
  );
  return {
    ...overrides,
    client: { ...overrides?.client, providerModules: absolute },
  };
}
