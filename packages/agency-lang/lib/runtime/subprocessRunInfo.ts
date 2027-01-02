/**
 * Per-PROCESS subprocess run info, seeded by the bootstrap from the parent's
 * run/resume instruction before the compiled module is imported.
 *
 * A subprocess executes exactly one run per process, so module scope is the
 * correct lifetime here (the same arrangement as the bootstrap's
 * ipcPayloadLimit). Kept intentionally minimal so both `ipc.ts` and
 * `state/context.ts` / `node.ts` can read it without import cycles. Its one
 * runtime import is the default host, for the two switches and the stderr
 * line; `ipcChildDebug` is handed the logger it posts to.
 */

import { defaultHost } from "#default-host";
import type { Capability, Host, HostInterrupt, ShellSandbox } from "../host/host.js";
import type { ArgRedaction, RedactionMark } from "./childRedactions.js";
import type { ModelCallLimits } from "./childModelCalls.js";
import type { RootLog } from "../statelogClient.js";
import type { TrustedModules } from "../compiler/trustedModules.js";

export type SubprocessRunInfo = {
  /** The parent's runId — the child adopts it instead of minting its own,
   * so child statelog events land in the same trace (runId persists across
   * pause/resume cycles, matching the in-process convention). */
  runId?: string;
  /** Stable id for one logical child run, shared by every segment across
   * pause/resume cycles; distinguishes concurrent subprocesses within one
   * parent runId. */
  subprocessSessionId?: string;
  /** The parent's `subprocessRun` span id — the child's statelog client
   * adopts it as an external root so child spans nest under the parent's
   * span tree. */
  parentSpanId?: string;
  /** Nesting depth of this process: 0 = root (not a subprocess). */
  depth: number;
  /** The tightest maxDepth cap along the ancestor chain — a child's own
   * run() calls can never exceed an ancestor's cap. */
  maxDepth?: number;
  /** The trusted modules the parent allowed this child, which are the
   * parent's own: a child never widens or narrows the list. Empty at the
   * root, which reads its list from config. See
   * docs/dev/runtime/trusted-modules.md. */
  trustedModules?: TrustedModules[];
  /** Whether every function may use that list, and not only workflows
   * (`trustIsOpen` in lib/compiler/trustedModules.ts). */
  trustIsOpen?: boolean;
  /** Whether the parent's run is under a policy (`isUnderPolicy`), whose
   * handlers also answer this child's questions. */
  underPolicy?: boolean;
  /** Whether the parent started this child from inside a tool call. Only
   * `hasToolContext` reads it: the tool call itself is in the parent, so
   * the child has no tool invocation to mark. */
  inToolCall?: boolean;
  /** Whether anyone above this child gets its log lines. The child writes
   * its log file itself, so it sends the lines only when this is true. */
  sendLog?: boolean;
  /** The host functions the parent provides, which this process calls by
   * asking the parent. Absent at the root. See
   * docs/dev/language/expected-functions.md. */
  hostFunctions?: ProvidedHostFunction[];
  /** The parts of this process's arguments the parent marked with
   * `redact()`. A fresh run marks them again before it logs anything. */
  redactions?: RedactionMark[];
  /** The servers and keys this process's model calls are held to. Absent
   *  when they are not held. See childModelCalls.ts. */
  modelCalls?: ModelCallLimits;
  /** Whether this process was started in its parent's sandbox
   *  (`sandbox.containChildren`). It can't leave it, and neither can a
   *  command it starts. */
  insideSandbox?: boolean;
};

/** A host function as a parent describes it to a child: the name, and the
 *  interrupt when it has one. The function itself stays in the parent. */
export type ProvidedHostFunction = {
  name: string;
  interrupt?: HostInterrupt;
};

/** Identity the child adopts, carried on both startup instructions: the
 * parent's runId (one trace across processes and pause/resume cycles), a
 * stable per-logical-child session id, the parent's subprocessRun span id
 * for span nesting, the child's nesting depth, the tightest ancestor
 * depth cap, and the trusted modules the child may compile against. The
 * bootstrap makes the child's `SubprocessRunInfo` from it. */
export type SubprocessIdentity = {
  runId?: string;
  subprocessSessionId?: string;
  spanContext?: string;
  depth?: number;
  maxDepth?: number;
  /** This process's own list, or an empty one (`trustedModulesForChild`);
   *  a child never widens it. Rebuilt from the parent on every segment, run and resume
   *  alike, never read from a checkpoint. See docs/dev/runtime/trusted-modules.md. */
  trustedModules?: TrustedModules[];
  /** Whether every function may use that list. Rebuilt with it. */
  trustIsOpen?: boolean;
  /** Whether the parent's run is under a policy (`isUnderPolicy`). */
  underPolicy?: boolean;
  /** Whether the parent's run is inside a tool call (`hasToolContext`). */
  inToolCall?: boolean;
  /** Whether the parent's run has anyone to give a log line to
   *  (`logReceivers`). */
  sendLog?: boolean;
  /** What the parent's run provides (`providedHostFunctions`). Rebuilt
   *  from the parent on every segment, run and resume alike. */
  hostFunctions?: ProvidedHostFunction[];
  /** What the parent's host may do. The child's own host gets the same
   *  list, so a program refused something can't start a child that isn't.
   *  Rebuilt from the parent on every segment, like `hostFunctions`. */
  capabilities?: Capability[];
  /** The parent host's shell sandbox, or null when it has none. */
  sandbox?: ShellSandbox | null;
  /** Whether the child itself was started in `sandbox`. */
  insideSandbox?: boolean;
  /** Which arguments the parent marked with `redact()`. */
  redactions?: ArgRedaction[];
  /** What the child's model calls are held to, when the parent set
   *  `sandbox.restrictChildModelCalls` or is held itself. Rebuilt from the
   *  parent on every segment, like `capabilities`. */
  modelCalls?: ModelCallLimits;
};

/** Whether this process is a forked Agency subprocess (AGENCY_IPC=1 is set
 * by `buildForkOptions` before every fork). The single source of truth for
 * the mode signal — ipc.ts and the telemetry leaf both read it from here. */
export function isIpcMode(host: Pick<Host, "settings"> = defaultHost()): boolean {
  return host.settings.read("AGENCY_IPC") === "1";
}

/** Emit one child-side IPC diagnostic. Shared by callbackForwarding.ts and
 * costTelemetry.ts (ipcLog in ipc.ts is unreachable from these leaves without
 * violating the layering rule). Two independent sinks:
 *   - statelog `debug` event (best-effort) so the diagnostic is visible in the
 *     trace when observability is on, through the `log` the caller passes;
 *     no-ops when the caller has none, never throws;
 *   - stderr, gated on AGENCY_IPC_DEBUG=1, for local IPC debugging. */
export function ipcChildDebug(line: string, client: RootLog | undefined): void {
  if (client) {
    try {
      // Fire-and-forget; a failed statelog post must never affect the run. The
      // real client.debug is async (rejection handled by .catch); the try guards
      // the defensive case of a synchronous throw. Intentionally swallowed — this
      // IS the diagnostic sink, so there is nowhere else to surface an error.
      void Promise.resolve(client.debug(`[ipc:child] ${line}`, {})).catch(() => {});
    } catch {
      // no-op: statelog diagnostics are best-effort
    }
  }
  const host = defaultHost();
  if (host.settings.read("AGENCY_IPC_DEBUG") !== "1" || !host.capabilities.includes("terminal")) {
    return;
  }
  const ts = new Date().toISOString().slice(11, 23);
  host.terminal.writeErr(`[ipc:child] ${ts} ${line}\n`);
}

let info: SubprocessRunInfo = { depth: 0 };

export function setSubprocessRunInfo(next: SubprocessRunInfo): void {
  info = next;
}

export function getSubprocessRunInfo(): SubprocessRunInfo {
  return info;
}

/** Whether this process was started in its host's sandbox. */
export function isContained(): boolean {
  return info.insideSandbox === true;
}
