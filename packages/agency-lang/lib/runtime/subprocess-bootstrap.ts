/**
 * Subprocess bootstrap script — entry point for forked Agency subprocesses.
 *
 * Receives a startup message from the parent via IPC, dynamically imports the
 * compiled Agency script, runs the requested node via runNode(), and sends the
 * result back over IPC.
 *
 * The AGENCY_IPC=1 env var is set by the parent before forking, which tells
 * interruptWithHandlers to route interrupts to the parent instead of returning
 * them as Interrupt[] objects.
 */

import { pathToFileURL } from "url";
import type {
  IpcResultMessage,
  IpcErrorMessage,
  IpcInterruptedMessage,
  RunInstruction,
  ResumeInstruction,
} from "./ipc.js";
import {
  ipcLog,
  resolveNodeCallArgs,
  setSubprocessIpcPayloadLimit,
  serializeInterruptsForIpc,
} from "./ipc.js";
import { hasInterrupts } from "./interrupts.js";
// The exits below that use exitProcessNow happen before any node has run,
// so there are no logs to send.
import { exitProcess, exitProcessNow } from "./exitProcess.js";
import { setRuntimeConfigOverrides } from "./configOverrides.js";
import { setSubprocessRunInfo } from "./subprocessRunInfo.js";
import { limitDefaultHost } from "../host/node/default.node.js";
import { redactionMarks } from "./childRedactions.js";

let ipcPayloadLimit = Infinity;

// Parent-death watchdog. If the parent process dies (SIGKILL on a limit,
// crash, anything), our IPC channel disconnects — exit immediately instead
// of running on outside every limit. This also reaps nested trees: when a
// mid-tier process dies this way, its own children's channels disconnect
// in turn, so the whole subtree tears itself down without process-group
// plumbing. It equally covers a child parked in sendInterruptToParent
// awaiting a decision that will never come. Registered before anything
// else so no window exists where the parent can die unobserved.
process.on("disconnect", () => {
  process.stderr.write("[bootstrap] parent disconnected — exiting\n");
  // The parent is gone and nothing bounds this process any more: leave now.
  exitProcessNow(1);
});

// The parent is stopping this process: a limit, an abort, or a guard trip.
// Leave now, with no log upload, as a kill would. The exit event kills the
// commands still running. Registered before the startup listener, which
// answers a first message it does not know with an error.
process.on("message", (message: { type?: unknown } | null) => {
  if (message?.type === "shutdown") {
    exitProcessNow(1);
  }
});

/**
 * Send an IPC message and wait for the channel to flush before resolving.
 * Callers that follow with an exit MUST `await` this — otherwise
 * the immediate exit can race with the async send and the parent will see
 * only an abnormal close, missing the structured message entirely.
 */
function sendOrDie(msg: IpcResultMessage | IpcErrorMessage | IpcInterruptedMessage): Promise<void> {
  if (typeof process.send !== "function") {
    console.error(
      "[bootstrap] No IPC channel — was this script run directly? It should only be forked by _run().",
    );
    exitProcessNow(1);
  }
  ipcLog("send", msg);
  return new Promise<void>((resolve) => {
    // Errors here mean the IPC channel is already gone; resolve anyway so
    // the caller can proceed to exit instead of hanging.
    process.send!(msg, undefined, undefined, () => resolve());
  });
}

/**
 * Send a result message, but first verify it fits under the parent's
 * ipcPayload limit. If too big, send a structured error and exit instead.
 * The parent recognizes `reason: "limit_exceeded"` errors and converts
 * them back to the same Result.failure shape that wall_clock and memory
 * limits produce.
 */
async function sendResultOrLimitError(
  msg: IpcResultMessage | IpcInterruptedMessage,
): Promise<void> {
  const serialized = JSON.stringify(msg);
  const byteLength = Buffer.byteLength(serialized, "utf8");
  if (byteLength > ipcPayloadLimit) {
    const samplePrefix = serialized.slice(0, 1024);
    await sendOrDie({
      type: "error",
      error: JSON.stringify({
        reason: "limit_exceeded",
        limit: "ipc_payload",
        threshold: ipcPayloadLimit,
        value: byteLength,
        message: `Result payload (${byteLength} bytes) exceeded ipcPayload limit of ${ipcPayloadLimit}`,
        samplePrefix,
      }),
    });
    await exitProcess(1);
  }
  await sendOrDie(msg);
}

/** Run-mode body: look up the node function, resolve its positional call
 * arguments (task delivery or named-args mapping), and call it. */
async function executeRun(mod: any, msg: RunInstruction): Promise<any> {
  const nodeFn = mod[msg.node];
  if (typeof nodeFn !== "function") {
    await sendOrDie({
      type: "error",
      error: `Node "${msg.node}" not found in compiled module. Available exports: ${Object.keys(mod).join(", ")}`,
    });
    exitProcessNow(1);
  }

  // Compiled nodes export a params list as __<nodeName>NodeParams.
  // Node args are positional: main(name, { messages, callbacks }).
  const paramsKey = `__${msg.node}NodeParams`;
  if (!(paramsKey in mod)) {
    await sendOrDie({
      type: "error",
      error: `Node params metadata "${paramsKey}" not found in compiled module. The module may have been compiled with an incompatible version.`,
    });
    exitProcessNow(1);
  }
  const paramNames: string[] = mod[paramsKey];

  const call = resolveNodeCallArgs(msg, paramNames);
  if ("error" in call) {
    await sendOrDie({ type: "error", error: call.error });
    exitProcessNow(1);
  }
  const positionalArgs = call.args;

  ipcLog("send", { type: "log", detail: `calling node ${msg.node}` });
  // No top-level `agencyStore.run(...)` wrap here: the node entry
  // point (`runNode` in `lib/runtime/node.ts`) installs its own
  // initial frame once the compiled module's `main(...)`-style
  // wrapper invokes it, and the per-step `agencyStore.run` inside
  // generated function/node bodies re-establishes the scope frame.
  // Wrapping again here would attach the subprocess's parent-process
  // context (which doesn't even exist as a peer ALS) instead of the
  // child's own `RuntimeContext`.
  // The trailing options object names the input explicitly, so the runtime
  // records it on agentStart without guessing from the parameters. Absent
  // (`undefined`) for a named-args run.
  return nodeFn(...positionalArgs, { invocationInput: msg.input });
}

/** Resume-mode body: re-attach the shared checkpoint to each interrupt and
 * hand the batch to the module's own `respondToInterrupts` export — the
 * exact machinery in-process resumes use (restore state, set the response
 * map, replay the node). Handlers re-register during the replay. */
async function executeResume(mod: any, msg: ResumeInstruction): Promise<any> {
  if (typeof mod.respondToInterrupts !== "function") {
    await sendOrDie({
      type: "error",
      error: `respondToInterrupts export not found in compiled module. The module may have been compiled with an incompatible version.`,
    });
    exitProcessNow(1);
  }
  const interrupts = msg.interrupts.map((intr) => ({ ...intr, checkpoint: msg.checkpoint }));
  ipcLog("send", {
    type: "log",
    detail: `resuming node ${msg.node} with ${msg.responses.length} responses`,
  });
  return mod.respondToInterrupts(interrupts, msg.responses);
}

// Listen for the initial run/resume instruction, then remove the listener
// so it doesn't interfere with sendInterruptToParent's decision handler.
const bootstrapHandler = async (msg: RunInstruction | ResumeInstruction) => {
  if ((msg as any).type === "decision") {
    // Decision messages are for sendInterruptToParent, not for us
    return;
  }
  process.removeListener("message", bootstrapHandler);
  ipcLog("recv", msg);

  if (msg.type !== "run" && msg.type !== "resume") {
    await sendOrDie({
      type: "error",
      error: `Unknown message type: ${(msg as any).type ?? "undefined"}`,
    });
    exitProcessNow(1);
  }

  if (typeof msg.ipcPayload === "number") {
    ipcPayloadLimit = msg.ipcPayload;
  }
  setSubprocessIpcPayloadLimit(ipcPayloadLimit);
  setRuntimeConfigOverrides(msg.configOverrides);
  // Adopt the parent's identity BEFORE importing the compiled module, so
  // every context this process creates inherits it (runId/trace, span
  // parentage, nesting depth, tightest ancestor depth cap).
  setSubprocessRunInfo({
    runId: msg.runId,
    subprocessSessionId: msg.subprocessSessionId,
    parentSpanId: msg.spanContext,
    depth: msg.depth ?? 0,
    ...(msg.maxDepth !== undefined ? { maxDepth: msg.maxDepth } : {}),
    trustedModules: msg.trustedModules ?? [],
    trustIsOpen: msg.trustIsOpen ?? false,
    underPolicy: msg.underPolicy ?? false,
    inToolCall: msg.inToolCall ?? false,
    sendLog: msg.sendLog ?? false,
    hostFunctions: msg.hostFunctions ?? [],
    redactions: msg.type === "run" ? redactionMarks(msg.args, msg.redactions ?? []) : [],
    modelCalls: msg.modelCalls,
    insideSandbox: msg.insideSandbox ?? false,
  });
  // Also before the import: the compiled module builds its host as it loads.
  limitDefaultHost({
    capabilities: msg.capabilities,
    sandbox: msg.sandbox,
    insideSandbox: msg.insideSandbox,
  });

  try {
    const scriptUrl = pathToFileURL(msg.scriptPath).href;
    ipcLog("send", { type: "log", detail: `importing ${scriptUrl}` });
    // eslint-disable-next-line no-restricted-syntax -- dynamic import required: script path is determined at runtime by the parent process
    const mod = await import(scriptUrl);

    const result =
      msg.type === "resume" ? await executeResume(mod, msg) : await executeRun(mod, msg);
    ipcLog("send", { type: "log", detail: `node ${msg.node} returned` });

    if (hasInterrupts(result.data)) {
      // Unresolved interrupts: the child checkpointed itself through its
      // normal propagate path. Ship the batch + shared checkpoint to the
      // parent and exit; the parent surfaces them to the user and re-forks
      // us with a resume instruction once the user responds. This branch
      // applies to BOTH modes — a resumed child that pauses again
      // re-enters the same cycle (multi-cycle).
      await sendResultOrLimitError(serializeInterruptsForIpc(result.data));
      await exitProcess(0);
    }

    await sendResultOrLimitError({
      type: "result",
      value: {
        data: result.data,
        usage: result.usage,
        messages: result.messages?.toJSON?.() ?? result.messages,
      },
    });
    await exitProcess(0);
  } catch (err: any) {
    await sendOrDie({
      type: "error",
      error: err instanceof Error ? err.message : String(err),
    });
    await exitProcess(1);
  }
};
process.on("message", bootstrapHandler);
