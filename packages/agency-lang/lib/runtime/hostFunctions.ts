// How a run finds and calls a function its host provides. Agency code
// declares one with `expected def`, and the compiler lowers the
// declaration to calls into this file. See
// docs/dev/language/expected-functions.md.
//
// `providerOf` is the one place that says which function answers a name,
// so nothing else here knows where the function lives.

import type { HostFunction } from "../host/host.js";
import type { Run } from "./asyncContext.js";
import { success } from "./result.js";
import type { RuntimeContext } from "./state/context.js";

/** A required expected function, and the file that declared it. */
export type RequiredHostFunction = {
  name: string;
  file: string;
};

/** What the lowered body keeps about the host's function for one call: its
 *  gate, with nulls where the function has none. Saved with the frame, so a
 *  resume reads the gate the call paused at. */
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

/** The function that answers `name` for this run, if there is one. An own
 *  property only: a name such as `toString` must not find one on the
 *  prototype. */
function providerOf(ctx: HostContext, name: string): HostFunction | undefined {
  const { functions } = ctx.host;
  return Object.prototype.hasOwnProperty.call(functions, name) ? functions[name] : undefined;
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

/** `__hostEntry(name)`: the gate of the host's function, or null when the
 *  host does not provide it. */
export function hostEntry(ctx: HostContext, name: string): HostEntry | null {
  const provider = providerOf(ctx, name);
  if (provider === undefined) {
    return null;
  }
  return { effect: provider.gate?.effect ?? null, message: provider.gate?.message ?? null };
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
  /** The entry the lowered body read before its gate. */
  entry: HostEntry;
  /** Whether the declaration returns a `Result`, written directly or
   *  through a type alias. */
  wrapsResult: boolean;
};

/** `__hostCall(...)`: call the host's function. The lowered body has
 *  already raised the gate, when the entry had one whose effect the
 *  declaration lists. Every other case is refused here, so a gated function
 *  never runs without its interrupt. */
export async function hostCall(run: Run, call: HostCallArgs): Promise<unknown> {
  const { ctx } = run;
  const provider = providerOf(ctx, call.name);
  if (provider === undefined) {
    return hostMissing(ctx, call.name);
  }
  const effect = provider.gate?.effect ?? null;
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
  let text: string | undefined;
  try {
    text = JSON.stringify(value);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`${what} cannot be written as JSON: ${reason}`);
  }
  if (text === undefined) {
    throw new Error(`${what} cannot be written as JSON.`);
  }
  return JSON.parse(text);
}
