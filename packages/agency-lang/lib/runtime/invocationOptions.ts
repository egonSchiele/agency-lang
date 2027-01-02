import { nanoid } from "nanoid";
import type { MessageJSON } from "smoltalk";
import type { AgencyConfig } from "../config/config.js";
import type { Host, ParentChannel } from "../host/host.js";
import type { HeldJob } from "./jobs/heldJobs.js";
import { validatePolicy } from "./policy.js";
import type { Policy } from "./policy.js";

/**
 * Per-invocation overrides a caller may attach to a single node, served
 * function, or serve-resume invocation. This is the ONE public, declarative
 * request shape; a host (e.g. statelog) constructs it as trusted input.
 *
 * `config` is applied override-wins for that call only — agency performs no
 * clamping, bounds-checking, or trust filtering (that is host policy; see the
 * spec §2). `traceId` becomes the run's root trace id on a fresh invocation.
 */
export type InvocationOptions = {
  config?: Partial<AgencyConfig>;
  traceId?: string;
  /** Root interrupt policy for this invocation, installed as the outermost
   *  handler on the fresh run and re-installed on every resume leg. A
   *  `reject` here beats any approval from the program's own handlers
   *  (chain precedence: reject > propagate > approve). Replaces — does not
   *  merge with — an `AGENCY_RUN_POLICY` environment policy for this run.
   *  That makes an explicit empty policy `{}` a no-op that still disables
   *  the environment policy: it has no rules, so the installed handler
   *  abstains on every effect. To restrict everything, say so:
   *  `{ "*": [{ action: "reject" }] }`. */
  policy?: Policy;
  /** The host this run uses in place of the platform's default: a
   *  `memoryHost` in a test, or a `browserHost` whose terminal is the
   *  app's. A resume does not remember the host of the run it resumes, so
   *  the caller passes it again. See docs/dev/runtime/host.md. */
  host?: Host;
  /** What `input()` calls instead of reading the terminal, for a caller
   *  that owns the terminal, such as the debugger, whose text field takes
   *  the answer. Per execution: a resume does not remember it, so the
   *  caller passes it again. */
  inputOverride?: (prompt: string) => Promise<string>;
  /** The file this run's log events are appended to, in place of
   *  `log.logFile` in `agency.json`. For a program that knows where its
   *  logs belong only once it is running, such as in a folder the user
   *  chose. It takes effect when `observability` is on, and a resume does
   *  not remember it, so the caller passes it again. A host's override of
   *  `log.logFile` (`AGENCY_CONFIG_OVERRIDES`, or a parent run's overrides)
   *  beats this one.
   *
   *  This is not `config.log.logFile`, which stays inert: `config` may be
   *  built from a request, and a path a caller chose is a way to write any
   *  file. Only the program that starts the run sets this option. A host
   *  that serves requests must never copy a request's field into it. */
  logFile?: string;
  /** Runtime config from the program that starts the run, such as a file
   *  named on its command line. It is merged over the compiled config and
   *  the environment's overrides, and under `config`. It applies the fields
   *  in `HOST_CONFIG_PATHS` and ignores every other one, `traceFile` and
   *  `traceDir` included. A resume does not remember it, so the caller
   *  passes it again.
   *
   *  A host that sets `sandbox.unansweredChildInterrupts` here passes it on
   *  every resume, merged into any `hostConfig` it already passes. A
   *  resume that leaves it out still has "propagate" when the run it
   *  resumes had it: the checkpoint carries it
   *  (`adoptSendsOnChildInterrupts`).
   *
   *  Its `sandbox.trustedModules` names code that programs in this run may
   *  import, as absolute paths. It needs `sandbox.containChildren`.
   *
   *  Its `budget` is the starting program's own limit, such as a
   *  `--max-cost` flag. Unlike `config.budget`, it beats an `AGENCY_MAX_COST`
   *  or `AGENCY_MAX_TIME` the process inherited. Its `log.logFile` is made
   *  absolute against the run's host, as `logFile` is.
   *
   *  Trusted, like `logFile`: nothing is filtered out for safety. A host
   *  that serves requests must never copy a request's field into it. */
  hostConfig?: Partial<AgencyConfig>;
  /** Called with each background job the run starts, right after the run
   *  adds it to its held jobs. For a caller that runs a program one leg at
   *  a time and must know of a job before the leg pauses, such as a
   *  front-end that runs each turn of a session as its own run, whose
   *  dropped turns would otherwise forget the jobs they started. The job
   *  carries its token, so this is a TypeScript function and never an
   *  Agency callback. Per execution: a resume does not remember it, so
   *  the caller passes it again. */
  onJobStarted?: (job: HeldJob) => void;
  /** The messages a fresh node run starts its first thread with, as
   *  `agency run --messages` gives a program. When set, the process's own
   *  `--messages` seed is not read for this run. A resume ignores it: a
   *  resumed program's threads come from its checkpoint.
   *
   *  Trusted, like `logFile`: these become the conversation the model
   *  sees. Only the program that starts the run sets this option. A host
   *  that serves requests must never copy a request's field into it. The
   *  agent server passes the conversation from its own store. */
  messages?: MessageJSON[];
  /** What this run reports to, as a `run()` child reports to its parent
   *  process: the run sends it each interrupt its own handlers did not
   *  reject, each callback and each paid call, and waits on it for the
   *  parent's answer to an interrupt. The run keeps its own policy, budget
   *  and locks. A resume does not remember it, so the caller passes it
   *  again. See "A run's parent" in docs/dev/runtime/subprocess-ipc.md.
   *
   *  Trusted, like `logFile`: the parent can approve what the run's own
   *  handlers and policy do not reject. Only the program that starts the
   *  run sets this option. */
  parent?: ParentChannel;
  /** The run's abort signal, for a caller that reaches the run only
   *  through its invocation, as a served node run is reached. Aborting it
   *  cancels the run, as the `abortSignal` of a node call does. A resume
   *  does not remember it, so the caller passes it again.
   *
   *  Every entry that takes these options reads it: a node run, a call of
   *  an exported function, a resume (`respondToInterrupts`,
   *  `resumeFromCheckpoint`), and a replay (`rewindFrom`). Where the entry
   *  also takes an `abortSignal` of its own, either one cancels the run.
   *  A signal that has already aborted fails the entry with
   *  `AgencyCancelledError`, and the node or function is not entered. */
  signal?: AbortSignal;
};

/**
 * A fresh run or a resume, described declaratively for {@link resolveInvocation}.
 * A fresh run may carry an inherited subprocess run id (which wins over any
 * supplied trace id) and a harness-given trace id from the environment
 * (`AGENCY_TRACE_ID`, the fallback below a supplied one); a resume carries
 * the run id read from the interrupt.
 */
export type InvocationRequest =
  | {
      kind: "fresh";
      options?: InvocationOptions;
      inheritedRunId?: string;
      /** `AGENCY_TRACE_ID`, when a harness set it for the whole process tree. */
      environmentTraceId?: string;
      /** The trace the paused run was logging to, from the checkpoint a CLI
       *  resume starts from. Used only when nothing else names a trace. */
      checkpointTraceId?: string;
    }
  | { kind: "resume"; options?: InvocationOptions; runId: string };

/**
 * The subset of {@link PerInvocationContextOverride}.log that is honored
 * per-invocation. Deliberately narrower than `AgencyConfig.log`: `logFile` and
 * `debugMode` are excluded (local-only sinks, not part of this channel).
 */
export type PerInvocationLogConfig = {
  host?: string;
  apiKey?: string;
  projectId?: string;
  requestTimeoutMs?: number;
  maxValueChars?: number;
  metadata?: NonNullable<AgencyConfig["log"]>["metadata"];
};

/**
 * The positively allow-listed context override the runtime will apply. Every
 * field here is safe to override per-call. Fields absent from this type — all
 * `client.*`, `traceFile`/`traceDir`, `log.logFile`, and everything else — are
 * inert in this channel by construction: they are simply never copied across.
 */
export type PerInvocationContextOverride = {
  observability?: boolean;
  log?: PerInvocationLogConfig;
  budget?: AgencyConfig["budget"];
  maxCallDepth?: number;
  failurePropagation?: AgencyConfig["failurePropagation"];
};

/**
 * The runtime-internal result of resolving an {@link InvocationRequest}: one
 * effective run id plus an already-narrowed context override. Execution-context
 * construction consumes this directly and never re-derives the allow-list.
 */
export type ResolvedInvocation = {
  runId: string;
  contextOverride?: PerInvocationContextOverride;
  /** The validated root policy for this invocation, when the caller sent one. */
  policy?: Policy;
  /** The host for this invocation, when the caller sent one. */
  host?: Host;
  /** The log file for this invocation, when the caller named one. */
  logFile?: string;
  /** The starting program's runtime config, when the caller sent one. */
  hostConfig?: Partial<AgencyConfig>;
  /** The `input()` override for this invocation, when the caller sent one. */
  inputOverride?: (prompt: string) => Promise<string>;
  /** The job-start listener for this invocation, when the caller sent one. */
  onJobStarted?: (job: HeldJob) => void;
  /** The parent this invocation reports to, when the caller named one. */
  parent?: ParentChannel;
  /** The abort signal for this invocation, when the caller sent one. */
  signal?: AbortSignal;
};

/**
 * Project a caller's raw config down to the per-invocation allow-list. Copies
 * ONLY the v1 fields, building fresh objects; it never spreads `config.log`, so
 * a future dangerous `log` sub-field cannot leak through. Returns `undefined`
 * when nothing supported was supplied, so an all-inert override adds no object.
 */
function selectContextOverride(
  config: Partial<AgencyConfig> | undefined,
): PerInvocationContextOverride | undefined {
  if (!config) {
    return undefined;
  }

  const override: PerInvocationContextOverride = {};
  let hasField = false;

  if (config.observability !== undefined) {
    override.observability = config.observability;
    hasField = true;
  }
  if (config.budget !== undefined) {
    override.budget = config.budget;
    hasField = true;
  }
  if (config.maxCallDepth !== undefined) {
    override.maxCallDepth = config.maxCallDepth;
    hasField = true;
  }
  if (config.failurePropagation !== undefined) {
    override.failurePropagation = config.failurePropagation;
    hasField = true;
  }

  const log = selectLogConfig(config.log);
  if (log !== undefined) {
    override.log = log;
    hasField = true;
  }

  return hasField ? override : undefined;
}

/**
 * Copy the five allowed `log` keys individually. `logFile` and `debugMode` are
 * intentionally omitted (local-only sinks — spec §5). Returns `undefined` when
 * no allowed key was present.
 */
function selectLogConfig(log: AgencyConfig["log"] | undefined): PerInvocationLogConfig | undefined {
  if (!log) {
    return undefined;
  }

  const selected: PerInvocationLogConfig = {};
  let hasKey = false;

  if (log.host !== undefined) {
    selected.host = log.host;
    hasKey = true;
  }
  if (log.apiKey !== undefined) {
    selected.apiKey = log.apiKey;
    hasKey = true;
  }
  if (log.projectId !== undefined) {
    selected.projectId = log.projectId;
    hasKey = true;
  }
  if (log.requestTimeoutMs !== undefined) {
    selected.requestTimeoutMs = log.requestTimeoutMs;
    hasKey = true;
  }
  if (log.maxValueChars !== undefined) {
    selected.maxValueChars = log.maxValueChars;
    hasKey = true;
  }
  if (log.metadata !== undefined) {
    selected.metadata = log.metadata;
    hasKey = true;
  }

  return hasKey ? selected : undefined;
}

/**
 * The single owner of run-id policy and per-invocation config projection.
 * Transport layers forward an {@link InvocationRequest} here and receive a
 * {@link ResolvedInvocation}; no caller re-implements trace precedence, resume
 * policy, or the config allow-list.
 *
 * Run-id precedence for a fresh run: an inherited subprocess id wins (so child
 * events land in the parent's trace), then a supplied `traceId`, then the
 * environment's `AGENCY_TRACE_ID` (a harness giving a whole process tree —
 * root included — one trace id), then the trace id saved in the checkpoint a
 * CLI resume starts from (so the resumed run joins the paused run's trace,
 * as an interrupt response does), then a fresh `nanoid()`. A resume always
 * keeps `interrupt.runId`; a supplied `traceId` — empty or not — is ignored.
 * A supplied empty trace id on a fresh run is a caller error and is rejected.
 */
export function resolveInvocation(request: InvocationRequest): ResolvedInvocation {
  const contextOverride = selectContextOverride(request.options?.config);
  const policy = validateInvocationPolicy(request.options?.policy);
  const host = request.options?.host;
  const inputOverride = request.options?.inputOverride;
  const logFile = request.options?.logFile;
  const hostConfig = request.options?.hostConfig;
  const onJobStarted = request.options?.onJobStarted;
  const parent = request.options?.parent;
  const signal = request.options?.signal;

  if (request.kind === "resume") {
    return {
      runId: request.runId,
      contextOverride,
      policy,
      host,
      logFile,
      hostConfig,
      inputOverride,
      onJobStarted,
      parent,
      signal,
    };
  }

  const runId =
    request.inheritedRunId ??
    request.options?.traceId ??
    emptyToUndefined(request.environmentTraceId) ??
    wellFormedTraceId(request.checkpointTraceId) ??
    nanoid();
  if (runId.length === 0) {
    throw new Error("traceId must not be empty");
  }
  return {
    runId,
    contextOverride,
    policy,
    host,
    logFile,
    hostConfig,
    inputOverride,
    onJobStarted,
    parent,
    signal,
  };
}

/**
 * Validate a caller-supplied root policy. An invalid one is a host bug, so
 * it throws before any execution context exists; the serve adapter logs the
 * message and returns its generic error to the caller.
 */
function validateInvocationPolicy(policy: Policy | undefined): Policy | undefined {
  if (policy === undefined) {
    return undefined;
  }
  const valid = validatePolicy(policy);
  if (!valid.success) {
    throw new Error(`invalid invocation policy: ${valid.error}`);
  }
  return policy;
}

/** The checkpoint is the program, and this id becomes part of a trace
 *  file name under `traceDir`. Only an id of the shape the runtime mints
 *  (or a harness would set) is trusted; anything else gets a fresh id. */
const TRACE_ID_SHAPE = /^[A-Za-z0-9_-]{1,64}$/;
function wellFormedTraceId(value: string | undefined): string | undefined {
  return value !== undefined && TRACE_ID_SHAPE.test(value) ? value : undefined;
}

function emptyToUndefined(value: string | undefined): string | undefined {
  return value === undefined || value.length === 0 ? undefined : value;
}
