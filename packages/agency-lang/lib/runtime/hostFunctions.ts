// How a run finds and calls a function its host provides. Agency code
// declares one with `expected def`, and the compiler lowers the
// declaration to calls into this file. See
// docs/dev/language/expected-functions.md.
//
// `providerOf` is the one place that says which function answers a name,
// so nothing else here knows where the function lives.

import type { HostFunction } from "../host/host.js";
import type { Run } from "./asyncContext.js";
import { sendHostCallToParent, serializedByteLength } from "./ipcChild.js";
import { success } from "./result.js";
import type { RuntimeContext } from "./state/context.js";
import { getSubprocessRunInfo, isIpcMode, type ProvidedHostFunction } from "./subprocessRunInfo.js";

/** A required expected function, and the file that declared it. */
export type RequiredHostFunction = {
  name: string;
  file: string;
};

/** What the lowered body keeps about the host's function for one call: its
 *  interrupt, with nulls where the function has none. Saved with the frame, so a
 *  resume reads the interrupt the call paused at. */
export type HostEntry = {
  effect: string | null;
  message: string | null;
};

/** A run was started on a host that lacks a function its program needs. */
export class MissingHostFunctionError extends Error {
  readonly missing: RequiredHostFunction[];
  readonly hostName: string;

  constructor(missing: RequiredHostFunction[], hostName: string) {
    super(missing.map((entry) => missingText(entry.name, hostName, entry.file)).join("\n"));
    this.name = "MissingHostFunctionError";
    this.missing = missing;
    this.hostName = hostName;
  }
}

function missingText(name: string, hostName: string, file: string | null): string {
  const declared = file === null ? "" : ` ${name} is declared in ${file}.`;
  return `This program needs the host function ${name}, which the ${hostName} host does not provide.${declared}`;
}

type HostContext = Pick<RuntimeContext<any>, "host">;

/** The function that answers `name` for this run, if there is one: the
 *  host's own, or in a child process one the parent provides, which runs
 *  by asking the parent. An own property only: a name such as `toString`
 *  must not find one on the prototype. */
function providerOf(ctx: HostContext, name: string): HostFunction | undefined {
  const { functions } = ctx.host;
  if (Object.prototype.hasOwnProperty.call(functions, name)) {
    return functions[name];
  }
  const provided = fromParent(ctx).find((entry) => entry.name === name);
  if (provided === undefined) {
    return undefined;
  }
  return {
    interrupt: provided.interrupt,
    run: (args, call) => sendHostCallToParent(name, args, call.signal),
  };
}

/** What the parent process provides. Empty outside a child process. */
function fromParent(ctx: HostContext): ProvidedHostFunction[] {
  return isIpcMode(ctx.host) ? (getSubprocessRunInfo().hostFunctions ?? []) : [];
}

/** What this run can provide to a child process it starts: the host's own
 *  functions, and the ones its own parent provides, which it passes on. */
export function providedHostFunctions(ctx: HostContext): ProvidedHostFunction[] {
  const own = Object.entries(ctx.host.functions).map(([name, provider]): ProvidedHostFunction => ({
    name,
    interrupt: provider.interrupt,
  }));
  const ownNames = own.map((entry) => entry.name);
  const passedOn = fromParent(ctx).filter((entry) => !ownNames.includes(entry.name));
  return [...own, ...passedOn];
}

/** Run a host function for a child process that asked for it. The child's
 *  runtime raised the interrupt before it asked, so there is none here. */
export async function callForChild(
  ctx: HostContext,
  name: string,
  args: Record<string, unknown>,
  signal: AbortSignal,
): Promise<unknown> {
  const provider = providerOf(ctx, name);
  if (provider === undefined) {
    return hostMissing(ctx, name);
  }
  const copied = jsonCopy(args, `The arguments of ${name}`) as Record<string, unknown>;
  const returned = await provider.run(copied, { signal });
  return jsonCopy(returned, `What the host returned from ${name}`);
}

/** The required functions this run's host does not provide. */
export function missingHostFunctions(
  ctx: HostContext,
  required: RequiredHostFunction[],
): RequiredHostFunction[] {
  return required.filter((entry) => providerOf(ctx, entry.name) === undefined);
}

/** Refuse to start a run whose host lacks a function the program needs. */
export function requireHostFunctions(ctx: HostContext, required: RequiredHostFunction[]): void {
  const missing = missingHostFunctions(ctx, required);
  if (missing.length > 0) {
    throw new MissingHostFunctionError(missing, ctx.host.name);
  }
}

/** `__hostEntry(name)`: the interrupt of the host's function, or null when the
 *  host does not provide it. */
export function hostEntry(ctx: HostContext, name: string): HostEntry | null {
  const provider = providerOf(ctx, name);
  if (provider === undefined) {
    return null;
  }
  return {
    effect: provider.interrupt?.effect ?? null,
    message: provider.interrupt?.message ?? null,
  };
}

/** `__hostMissing(name)`: what a required function does when a call
 *  reaches it on a host that does not provide it. The check before the run
 *  refuses such a run, so this is reached only when a function is entered
 *  some other way. */
export function hostMissing(ctx: HostContext, name: string): never {
  throw new Error(missingText(name, ctx.host.name, null));
}

export type HostCallArgs = {
  name: string;
  /** The call's arguments by parameter name. */
  args: Record<string, unknown>;
  /** The effects the declaration's `raises` clause lists. */
  effects: string[];
  /** The entry the lowered body read before its interrupt. */
  entry: HostEntry;
  /** Whether the declaration returns a `Result`, written directly or
   *  through a type alias. */
  wrapsResult: boolean;
};

/** `__hostCall(...)`: call the host's function. The lowered body has
 *  already raised the interrupt, when the entry had one whose effect the
 *  declaration lists. Every other case is refused here, so a function
 *  with an interrupt never runs without it. */
export async function hostCall(run: Run, call: HostCallArgs): Promise<unknown> {
  const { ctx } = run;
  const provider = providerOf(ctx, call.name);
  if (provider === undefined) {
    return hostMissing(ctx, call.name);
  }
  const effect = provider.interrupt?.effect ?? null;
  if (effect !== call.entry.effect) {
    throw new Error(
      `The ${ctx.host.name} host changed how it asks approval for ${call.name} while this call was paused, so the call was not made.`,
    );
  }
  if (effect !== null && !call.effects.includes(effect)) {
    throw new Error(
      `The ${ctx.host.name} host asks approval for ${call.name} with the effect ${effect}, which the declaration of ${call.name} does not list. Add it: \`raises <${effect}>\`.`,
    );
  }
  const args = jsonCopy(call.args, `The arguments of ${call.name}`) as Record<string, unknown>;
  const returned = await provider.run(args, { signal: ctx.getAbortSignal(run.stack) });
  const value = jsonCopy(returned, `What the host returned from ${call.name}`);
  return call.wrapsResult ? success(value) : value;
}

/** A copy of `value` as JSON reads it, so a host function sees the same
 *  thing in this process as it would across a child process. Nothing
 *  becomes null. */
function jsonCopy(value: unknown, what: string): unknown {
  if (value === undefined) {
    return null;
  }
  const written = serializedByteLength(value);
  if (!written.ok) {
    throw new Error(`${what} cannot be written as JSON: ${written.error}`);
  }
  return JSON.parse(written.serialized);
}
