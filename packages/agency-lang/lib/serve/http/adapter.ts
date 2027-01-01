import http from "http";
import type {
  ExportedItem,
  ServedExportedItem,
  ServedExportedFunction,
  ServedExportedNode,
} from "../types.js";
import { errorMessage, toArgs, parseJsonBody } from "../util.js";
import { checkpointIO } from "../../runtime/checkpointIO.js";
import { isPaused } from "../../runtime/pause.js";
import {
  validateResumeBatch,
  hasInterrupts as isInterruptBatch,
  type Interrupt,
} from "../../runtime/interrupts.js";
import {
  checkpointEditsSchema,
  type CheckpointEdit,
} from "../../runtime/state/checkpointPatch/index.js";
import {
  readCause,
  CheckpointCodeChangedError,
  CheckpointFormatError,
} from "../../runtime/errors.js";
import { formatBudgetExceeded } from "../../runtime/budgetExit.js";
import type { ServedInvocationOutcome, RunUsage } from "../../runtime/invocationUsage.js";
import type { InvocationOptions } from "../../runtime/invocationOptions.js";
import type { Logger } from "../../logger.js";
import {
  DEFAULT_HOST,
  defaultAllowedHosts,
  enforceNoKeyOnNonLoopback,
  logServerStart,
  makeGuardedRequestListener,
} from "./security.js";

/** PUBLIC config type (re-exported from `agency-lang/serve`) — kept
 *  byte-compatible with the pre-seam contract: raw `ExportedItem`s and a
 *  `respondToInterrupts` returning `Promise<unknown>`. Host apps that import
 *  this type keep type-checking. The adapters run on the internal
 *  `ServedHandlerConfig` below; `createServeHandler` builds that from a
 *  discovered module. */
export type HandlerConfig = {
  exports: ExportedItem[];
  logger: Logger;
  hasInterrupts: (data: unknown) => boolean;
  respondToInterrupts: (interrupts: unknown[], responses: unknown[]) => Promise<unknown>;
};

/** INTERNAL adapter config: the served contract the HTTP adapter actually runs
 *  on — usage-bearing `ServedExportedItem`s and a `respondToInterrupts` that
 *  returns a `ServedInvocationOutcome`. Not part of the public surface. */
type ServedHandlerConfig = {
  exports: ServedExportedItem[];
  logger: Logger;
  hasInterrupts: (data: unknown) => boolean;
  respondToInterrupts: (
    interrupts: unknown[],
    responses: unknown[],
    invocation?: InvocationOptions,
    edits?: CheckpointEdit[],
  ) => Promise<ServedInvocationOutcome<unknown>>;
  /** Whether `/resume` accepts `edits` in its body. Unset means no. */
  allowEdits?: boolean;
};

export type HttpConfig = ServedHandlerConfig & {
  port: number;
  apiKey?: string;
  /** Interface to bind to. Default "127.0.0.1" (loopback only). */
  host?: string;
  /**
   * Allowed Host: header values (DNS-rebinding defense). If unset, defaults
   * are derived from `host`: loopback binds get an allowlist of loopback
   * names. Non-loopback binds skip Host validation by default (the strict
   * API key requirement mitigates DNS rebinding there); pass an explicit
   * array to lock the server down to specific hostnames.
   */
  allowedHosts?: string[];
};

export type RouteResult = {
  status: number;
  body: unknown;
  /** Per-invocation usage for the serve cost seam, present on every
   *  post-execution outcome (success/interrupt/402/failure/cancel) and absent
   *  on pre-execution results (/list, 404, validation 400). Read in-process by
   *  the host (statelog); not part of the standalone HTTP body. */
  usage?: RunUsage;
  /** The run's effective root trace id. Present on the same post-execution
   *  outcomes as `usage` (absent on /list, 404, validation 400). Lets a host
   *  correlate a call to its trace even when it did not pre-supply an id. */
  traceId?: string;
  /** True when the run paused on an interrupt, and absent otherwise. Lets a
   *  host tell a pause from a node that returned an object shaped like the
   *  pause body, `{ interrupts, state }`. Read in-process by the host, like
   *  `usage`; not part of the standalone HTTP body.
   *
   *  One return value still reads as a pause: a bare array whose items all
   *  have `type: "interrupt"`, which is how the runtime itself reports one
   *  (`hasInterrupts`). */
  interrupted?: true;
};

function ok(value: unknown): RouteResult {
  return { status: 200, body: { success: true, value } };
}

function fail(error: string): RouteResult {
  return { status: 200, body: { success: false, error } };
}

function notFound(error: string): RouteResult {
  return { status: 404, body: { error } };
}

type CheckpointIO = ReturnType<typeof checkpointIO>;

async function renderData(
  data: unknown,
  io: CheckpointIO,
  hasInterrupts?: (value: unknown) => boolean,
): Promise<RouteResult> {
  if (isInterruptBatch(data)) {
    const interrupts = await io.exportBatch(data);
    if (hasInterrupts?.(data)) {
      return { ...ok({ interrupts, state: JSON.stringify(interrupts) }), interrupted: true };
    }
    return ok(interrupts);
  }
  if (isPaused(data)) {
    return ok({ ...data, checkpoint: await io.exportCheckpoint(data.checkpoint) });
  }
  return ok(data);
}

/**
 * Generic message returned to clients when an Agency function/node throws.
 * The full error is logged server-side but never sent to the client, to
 * avoid leaking secrets, file paths, model API responses, etc.
 */
const TOOL_ERROR_MESSAGE = "Tool execution failed";

/** A tripped ROOT budget is a spend/time stop, not a generic tool failure.
 *  Return a typed, structured result (HTTP 402) carrying the dimension, limit,
 *  and spend, so a caller and traces can tell it apart without string-matching
 *  the generic message. Unlike other errors, the budget numbers are safe to
 *  surface — they are the operator's own limit, not server internals. */
function budgetExceeded(cause: {
  dimension: "cost" | "time";
  limit: number;
  spent: number;
}): RouteResult {
  return {
    status: 402,
    body: {
      success: false,
      code: "budgetExceeded",
      error: formatBudgetExceeded(cause),
      dimension: cause.dimension,
      limit: cause.limit,
      spent: cause.spent,
    },
  };
}

/** Map a thrown error to a route result: a root-budget trip becomes a typed
 *  budgetExceeded (402); anything else is logged and returned as the generic
 *  tool error so no server detail leaks. Detection is by CAUSE (mirrors
 *  budgetExit), so it catches a root trip however it surfaced. */
function errorResult(err: unknown, logger: Logger, what: string): RouteResult {
  const cause = readCause(err);
  if (cause?.kind === "guardTrip") {
    logger.error(`${what}: ${formatBudgetExceeded(cause)}`);
    return budgetExceeded(cause);
  }
  // The checkpoint conflicts with what is deployed. The server is not at
  // fault, and the fixed message is safe to surface.
  if (err instanceof CheckpointCodeChangedError || err instanceof CheckpointFormatError) {
    logger.error(`${what}: ${err.message}`);
    return { status: 409, body: { success: false, error: err.message } };
  }
  logger.error(`${what} threw: ${errorMessage(err)}`);
  return fail(TOOL_ERROR_MESSAGE);
}

/** Attach the per-invocation usage snapshot and effective trace id to any
 *  post-execution route result. */
function withUsage(base: RouteResult, outcome: ServedInvocationOutcome<unknown>): RouteResult {
  return {
    ...base,
    usage: outcome.usage,
    traceId: outcome.traceId,
  };
}

/** Map one served outcome to a route result: `renderReturned` shapes the success
 *  body (function → `ok`; node/resume → interrupt-aware), and a threw-outcome
 *  runs the existing 402/generic classification on the ORIGINAL error (identity
 *  preserved, so `readCause` still recognizes a guard trip). Usage is attached
 *  once, here, for every branch. */
async function routeResultFor(
  outcome: ServedInvocationOutcome<unknown>,
  opts: { renderReturned: (value: unknown) => Promise<RouteResult>; logger: Logger; what: string },
): Promise<RouteResult> {
  try {
    const base =
      outcome.status === "returned"
        ? await opts.renderReturned(outcome.value)
        : errorResult(outcome.error, opts.logger, opts.what);
    return withUsage(base, outcome);
  } catch (error) {
    return withUsage(errorResult(error, opts.logger, opts.what), outcome);
  }
}

async function callFunction(
  fn: ServedExportedFunction,
  body: unknown,
  logger: Logger,
  invocation: InvocationOptions | undefined,
  io: CheckpointIO,
): Promise<RouteResult> {
  let outcome: ServedInvocationOutcome<unknown>;
  try {
    outcome = await fn.invokeServed(toArgs(body), invocation);
  } catch (err) {
    // A throw here is a pre-outcome internal failure (the core normally converts
    // agent errors into a threw-outcome), so there is no usage to report.
    return errorResult(err, logger, `function ${fn.name}`);
  }
  return routeResultFor(outcome, {
    renderReturned: (data) => renderData(data, io),
    logger,
    what: `function ${fn.name}`,
  });
}

async function callNode(
  node: ServedExportedNode,
  body: unknown,
  hasInterrupts: (data: unknown) => boolean,
  logger: Logger,
  invocation: InvocationOptions | undefined,
  io: CheckpointIO,
): Promise<RouteResult> {
  let outcome: ServedInvocationOutcome<unknown>;
  try {
    // The node receives its named args as a data object; the serve invoker maps
    // them to the node's params and returns the caller-facing data as the value.
    outcome = await node.invokeServed(toArgs(body), invocation);
  } catch (err) {
    return errorResult(err, logger, `node ${node.name}`);
  }
  return routeResultFor(outcome, {
    renderReturned: (data) => renderData(data, io, hasInterrupts),
    logger,
    what: `node ${node.name}`,
  });
}

async function resumeInterrupts(
  respondToInterrupts: ServedHandlerConfig["respondToInterrupts"],
  hasInterrupts: (data: unknown) => boolean,
  allowEdits: boolean,
  body: unknown,
  logger: Logger,
  invocation: InvocationOptions | undefined,
  io: CheckpointIO,
): Promise<RouteResult> {
  if (body == null || typeof body !== "object" || Array.isArray(body)) {
    return { status: 400, body: { error: "Request body must be a JSON object" } };
  }
  const { interrupts, responses, edits } = body as {
    interrupts: unknown[];
    responses: unknown[];
    edits?: unknown;
  };
  const validationError = validateResumeBatch(interrupts, responses);
  if (validationError) {
    // Reject before any runtime code runs: a malformed response must never
    // reach the resume path, where an unknown type continues past the interrupt.
    return { status: 400, body: { error: validationError } };
  }
  let restored: Interrupt[];
  try {
    restored = await io.importBatch(interrupts as Interrupt[]);
  } catch (error) {
    // The client gets no detail. The server's log does, since a changed
    // key makes every paused run fail here.
    logger.error(`resume: ${errorMessage(error)}`);
    return { status: 400, body: { error: "Invalid resume checkpoint" } };
  }
  // Edits are refused here, before the runtime, unless the host allows
  // them; the shape is checked here too, so the runtime only ever sees a
  // list of edits it knows.
  let checkedEdits: CheckpointEdit[] | undefined;
  if (edits !== undefined) {
    if (!allowEdits) {
      return { status: 400, body: { error: "edits are not enabled on this host" } };
    }
    const parsed = checkpointEditsSchema.safeParse(edits);
    if (!parsed.success) {
      const reasons = parsed.error.issues.map((issue) => issue.message).join("; ");
      return { status: 400, body: { error: `edits must be a list of edits: ${reasons}` } };
    }
    checkedEdits = parsed.data;
  }
  let outcome: ServedInvocationOutcome<unknown>;
  try {
    outcome = await respondToInterrupts(restored, responses, invocation, checkedEdits);
  } catch (err) {
    return errorResult(err, logger, "resume");
  }
  return routeResultFor(outcome, {
    renderReturned: (value) => {
      const data = (value as { data: unknown }).data;
      return renderData(data, io, hasInterrupts);
    },
    logger,
    what: "resume",
  });
}

const FUNCTION_ROUTE = /^\/function\/([^/]+)$/;
const NODE_ROUTE = /^\/node\/([^/]+)$/;

export function createHttpHandler(
  config: ServedHandlerConfig,
): (
  method: string,
  path: string,
  body: unknown,
  invocation?: InvocationOptions,
) => Promise<RouteResult> {
  const { exports, hasInterrupts, respondToInterrupts, logger } = config;
  const allowEdits = config.allowEdits ?? false;

  // Null-prototype maps: function/node names come from the request URL, so a
  // plain object would let a name like `/function/toString` resolve to an
  // inherited Object.prototype method, bypass the "unknown" 404 check, and
  // surface as a generic tool failure instead.
  const functions: Record<string, ServedExportedFunction> = Object.assign(
    Object.create(null),
    Object.fromEntries(
      exports
        .filter((e): e is ServedExportedFunction => e.kind === "function")
        .map((e) => [e.name, e]),
    ),
  );
  const nodes: Record<string, ServedExportedNode> = Object.assign(
    Object.create(null),
    Object.fromEntries(
      exports.filter((e): e is ServedExportedNode => e.kind === "node").map((e) => [e.name, e]),
    ),
  );

  return async (method, path, body, invocation): Promise<RouteResult> => {
    if (method === "GET" && path === "/list") {
      return {
        status: 200,
        body: {
          functions: Object.values(functions).map((f) => ({
            name: f.name,
            description: f.description,
            parameters: f.parameters.map((p) => p.name),
            // Retry-safety markers, mirroring the MCP adapter's
            // destructiveHint/idempotentHint. Only the set marker appears.
            destructive: f.agencyFunction.markers?.destructive ?? false,
            idempotent: f.agencyFunction.markers?.idempotent ?? false,
            interruptEffects: f.interruptEffects.map((ik) => ik.effect),
          })),
          nodes: Object.values(nodes).map((n) => ({
            name: n.name,
            parameters: n.parameters.map((p) => p.name),
            interruptEffects: n.interruptEffects.map((ik) => ik.effect),
          })),
        },
      };
    }

    if (method === "POST") {
      let io: CheckpointIO;
      try {
        io = checkpointIO(invocation?.host?.settings);
      } catch (error) {
        return errorResult(error, logger, "checkpoint configuration");
      }
      const functionMatch = path.match(FUNCTION_ROUTE);
      if (functionMatch) {
        const fn = functions[functionMatch[1]];
        if (!fn) return notFound(`Unknown function '${functionMatch[1]}'`);
        return callFunction(fn, body, logger, invocation, io);
      }

      const nodeMatch = path.match(NODE_ROUTE);
      if (nodeMatch) {
        const node = nodes[nodeMatch[1]];
        if (!node) return notFound(`Unknown node '${nodeMatch[1]}'`);
        return callNode(node, body, hasInterrupts, logger, invocation, io);
      }

      if (path === "/resume") {
        if (!respondToInterrupts) {
          return { status: 400, body: { error: "Module does not support interrupt resume" } };
        }
        return resumeInterrupts(
          respondToInterrupts,
          hasInterrupts,
          allowEdits,
          body,
          logger,
          invocation,
          io,
        );
      }
    }

    return notFound("Not found");
  };
}

/**
 * Render a parameter list for display, e.g. `(name, count?, ...rest)`.
 * `?` marks params with a default (optional), `...` marks a variadic.
 * Returns "" when there are no params so the route prints bare.
 */
function describeParams(
  params: Array<{ name: string; hasDefault?: boolean; variadic?: boolean }>,
): string {
  if (params.length === 0) return "";
  const parts = params.map((p) => {
    const prefix = p.variadic ? "..." : "";
    const suffix = !p.variadic && p.hasDefault ? "?" : "";
    return `${prefix}${p.name}${suffix}`;
  });
  return ` (${parts.join(", ")})`;
}

/**
 * Log the routes the server exposes, one per line, e.g.
 *   POST  /function/greet (name)
 * so operators can see the available endpoints at a glance on startup.
 */
function logRoutes(config: HttpConfig): void {
  const { logger, exports } = config;

  type Route = { method: string; path: string; params: string };
  const routes: Route[] = [{ method: "GET", path: "/list", params: "" }];

  for (const item of exports) {
    if (item.kind === "function") {
      // Bound params are filled in at definition time and are not part of
      // the request body, so only the unbound params are caller-facing.
      const callerParams = item.agencyFunction.params.filter((p) => !p.isBound);
      routes.push({
        method: "POST",
        path: `/function/${item.name}`,
        params: describeParams(callerParams),
      });
    } else {
      routes.push({
        method: "POST",
        path: `/node/${item.name}`,
        params: describeParams(item.parameters),
      });
    }
  }

  routes.push({ method: "POST", path: "/resume", params: " (interrupts, responses)" });

  const methodWidth = Math.max(...routes.map((r) => r.method.length));
  logger.info("Routes:");
  for (const r of routes) {
    logger.info(`  ${r.method.padEnd(methodWidth)}  ${r.path}${r.params}`);
  }
}

export function startHttpServer(config: HttpConfig): http.Server {
  const handler = createHttpHandler(config);
  const { logger, port, apiKey } = config;
  const host = config.host ?? DEFAULT_HOST;
  const allowedHosts = config.allowedHosts ?? defaultAllowedHosts(host);

  enforceNoKeyOnNonLoopback(host, apiKey);

  const listener = makeGuardedRequestListener({
    logger,
    apiKey,
    allowedHosts,
    inner: async (req, _res, ctx) => {
      const body = ctx.method === "POST" ? await parseJsonBody(req) : undefined;
      const result = await handler(ctx.method, ctx.path, body);
      ctx.sendJson(result.status, result.body);
    },
  });

  const server = http.createServer(listener);

  server.listen(port, host, () => {
    logServerStart(logger, "Agency HTTP server", host, port, apiKey);
    logRoutes(config);
  });

  return server;
}

// Re-exported so a standalone server script can import it from the adapter it
// already loads.
export { exitOnShutdownSignal } from "../shutdown.js";
