import { AgencyFunction } from "./agencyFunction.js";
import type { CallType } from "./agencyFunction.js";
import { assertUsable, callPlain, type Run } from "./asyncContext.js";
import {
  checkTsFunctionArgs,
  checkResultMethodCall,
  describeFailureCallTarget,
} from "./failurePropagation.js";
import { isFailure, normalizeForeignResult } from "./result.js";
import { hasInterrupts } from "./interrupts.js";
import { type AbortedResult, isAborted } from "./abortedResult.js";
import { HaltSignal } from "./haltSignal.js";
import type { ValueWithTags } from "./state/shadowMetadata.js";

/** Once a statement has stopped on interrupts, it makes no more calls. A
 *  TypeScript function that calls `__call` can swallow the first stop and go on:
 *
 *    try { await __call(run, ask, noArgs); } catch {}
 *    return await __call(run, sendMail, noArgs);
 *
 *  The person has yet to answer `ask`, so `sendMail` must not run. A pause
 *  from outside works the same way (`throwIfPauseTaken`). */
function throwIfStopped(run: Run): void {
  if (assertUsable(run, "make a call").runner?.stoppedOnInterrupts) {
    throw new HaltSignal();
  }
}

/** Stop the statement a call is in when the function it called paused.
 *
 *  A paused function returns its list of interrupts. In
 *  `if (ready && confirmDelete())` that list would count as true and the body
 *  would run with nobody asked. So the runner is halted on the interrupts, and
 *  the throw ends the statement, however deep in it the call sits.
 *
 *  A run with no runner has no statement to stop. Code that runs at the top of
 *  a file is one, and so is the body of a resumable scope outside `s.step`.
 *  There the interrupts are returned. */
function stopOnInterrupts(run: Run, outcome: unknown): unknown {
  if (!hasInterrupts(outcome) || !run.runner) {
    return outcome;
  }
  run.runner.haltOnInterrupts(outcome, run.threads);
  throw new HaltSignal();
}

/** Find an aborted result among a call's arguments (`f(g())` where g was
 *  aborted). Checked at the call boundary itself so the rule holds for
 *  every DIRECT argument position — nested call expressions, method
 *  chains, named args — without the compiler having to enumerate them.
 *  Deliberate boundary: an aborted result wrapped in a container literal
 *  (`f([g()])`) is not visible here and rides the same gap an
 *  Interrupt[] does today; the abort signal is still firing, so the
 *  callee's next leaf op re-trips. Both systems share the fix whenever
 *  one lands. */
/** An Interrupt[] must never enter another call as an argument either —
 *  same boundary as findAbortedArg, same shape. Before guard trips, an
 *  interrupting call in argument position was impossible: the checker
 *  hoists statically-visible interrupting calls to statement position.
 *  A guard trip is the first RUNTIME-ONLY interrupt source, so `f(g())`
 *  where g trips inside is the first way an Interrupt[] can reach an
 *  argument slot — without this check it would flow into the callee as
 *  a value ("[object Object]"). Pass it through as the call's own
 *  result so the caller's post-call interrupt guard halts and the
 *  batch surfaces normally. */
function findInterruptArg(descriptor: CallType): unknown | undefined {
  const positional = descriptor.type === "positional" ? descriptor.args : descriptor.positionalArgs;
  for (const arg of positional) {
    if (hasInterrupts(arg)) return arg;
  }
  if (descriptor.type === "named") {
    for (const value of Object.values(descriptor.namedArgs)) {
      if (hasInterrupts(value)) return value;
    }
  }
  return undefined;
}

function findAbortedArg(descriptor: CallType): AbortedResult | undefined {
  const positional = descriptor.type === "positional" ? descriptor.args : descriptor.positionalArgs;
  for (const arg of positional) {
    if (isAborted(arg)) {
      return arg;
    }
  }
  if (descriptor.type === "named") {
    for (const value of Object.values(descriptor.namedArgs)) {
      if (isAborted(value)) {
        return value;
      }
    }
  }
  return undefined;
}

/** An outcome with no tags: anything but the value an Agency function
 *  returned. */
function untagged(value: unknown): ValueWithTags {
  return [value, undefined];
}

/**
 * Call `target` and return what came of it: its value, or its interrupts when
 * it paused. Nothing is stopped, so the caller has to look with
 * `hasInterrupts`. This is for code that keeps the interrupts of a call to do
 * something with them, such as the REPL, which prints that a turn stopped. An
 * ordinary call uses `__call`.
 *
 * `target` is an `AgencyFunction` (named-arg aware, preapprove handler
 * wiring) or a plain TS callable. `run` is the run the call site runs under.
 * An Agency function is handed it, and makes its own child run from it. A
 * plain TypeScript function is called with its arguments only.
 */
export async function callForOutcomeWithTags(
  run: Run,
  target: unknown,
  descriptor: CallType,
  optional?: boolean,
): Promise<ValueWithTags> {
  if (optional && (target === null || target === undefined)) {
    return untagged(undefined);
  }
  assertUsable(run, "make a call");
  // An aborted callee's result must never enter another call as an
  // argument. The call does not run; the abort continues as this call's
  // own result, minus the partial (see droppedAtArgPosition).
  const abortedArg = findAbortedArg(descriptor);
  if (abortedArg !== undefined) {
    return untagged(abortedArg.droppedAtArgPosition(run.log));
  }
  const interruptArg = findInterruptArg(descriptor);
  if (interruptArg !== undefined) {
    return untagged(interruptArg);
  }
  if (AgencyFunction.isAgencyFunction(target)) {
    return target.invokeWithTags(run, descriptor);
  }
  if (typeof target !== "function") {
    if (isFailure(target)) {
      throw new Error(describeFailureCallTarget(target));
    }
    throw new Error(`Cannot call non-function value: ${String(target)}`);
  }
  if (descriptor.type === "named") {
    // A trailing `as x { ... }` block desugars to a "named" descriptor
    // carrying `blockArg`. JS callables can't receive trailing blocks
    // at all, so this would otherwise surface as the generic
    // "named arguments not supported" message — confusing because the
    // user didn't write any named args. Detect and report the actual
    // problem first.
    if (descriptor.blockArg !== undefined) {
      throw new Error(
        `Cannot pass a trailing block to non-Agency function '${target.name || "(anonymous)"}'. ` +
          `Trailing 'as x { ... }' blocks are only valid on Agency-defined functions.`,
      );
    }
    throw new Error(
      `Named arguments are not supported for non-Agency function '${target.name || "(anonymous)"}'`,
    );
  }
  checkTsFunctionArgs(
    run,
    target as (...args: unknown[]) => unknown,
    target.name || "(anonymous)",
    descriptor.args,
  );
  return untagged(
    normalizeForeignResult(
      await callPlain(run, target as (...args: unknown[]) => unknown, descriptor.args),
    ),
  );
}

/** `callForOutcomeWithTags`, for a caller that has no use for the tags. */
export async function callForOutcome(
  run: Run,
  target: unknown,
  descriptor: CallType,
  optional?: boolean,
): Promise<unknown> {
  const [value] = await callForOutcomeWithTags(run, target, descriptor, optional);
  return value;
}

/** `callForOutcome` for `obj[prop](...)`. */
async function callMethodForOutcomeWithTags(
  run: Run,
  obj: unknown,
  prop: string | number,
  descriptor: CallType,
  optional?: boolean,
): Promise<ValueWithTags> {
  if (optional && (obj === null || obj === undefined)) {
    return untagged(undefined);
  }
  assertUsable(run, "make a call");

  // Same argument rules as callForOutcome: an aborted result never enters a
  // method call (the abort continues without its partial), and an
  // Interrupt[] passes through as the call's own result.
  const interruptArg = findInterruptArg(descriptor);
  if (interruptArg !== undefined) {
    return untagged(interruptArg);
  }
  const abortedArg = findAbortedArg(descriptor);
  if (abortedArg !== undefined) {
    return untagged(abortedArg.droppedAtArgPosition(run.log));
  }

  // AgencyFunction methods: .partial() and .describe() are handled directly
  if (AgencyFunction.isAgencyFunction(obj)) {
    if (prop === "partial") {
      if (descriptor.type !== "named") {
        throw new Error(".partial() requires named arguments, e.g. fn.partial(a: 5)");
      }
      return untagged(obj.partial(descriptor.namedArgs, descriptor.tags?.named));
    }
    if (prop === "describe") {
      if (descriptor.type !== "positional" || descriptor.args.length !== 1) {
        throw new Error(".describe() requires exactly one string argument");
      }
      return untagged(obj.describe(descriptor.args[0] as string));
    }
    if (prop === "rename") {
      if (descriptor.type !== "positional" || descriptor.args.length !== 1) {
        throw new Error(".rename() requires exactly one string argument");
      }
      // The new name becomes the tool name the LLM sees and the key used
      // for tool-call dispatch, so a non-string would corrupt both. The
      // typechecker enforces this statically, but `any` values and direct
      // JS callers bypass it — guard at runtime too.
      if (typeof descriptor.args[0] !== "string") {
        throw new Error(`.rename() requires a string argument, got ${typeof descriptor.args[0]}`);
      }
      return untagged(obj.rename(descriptor.args[0]));
    }
    if (prop === "preapprove") {
      const hasArgs =
        descriptor.type === "named"
          ? descriptor.positionalArgs.length > 0 || Object.keys(descriptor.namedArgs).length > 0
          : descriptor.args.length > 0;
      if (hasArgs) {
        throw new Error(".preapprove() takes no arguments");
      }
      return untagged(obj.preapprove());
    }
  }

  // A method call on a Result object is a forgotten-unwrap bug unless the
  // property is an own field holding a callable (`r.value()` on a
  // function-wrapping success). Throws a plain Error; the enclosing
  // auto-try converts it into a catchable failure.
  //
  // Deliberately the ONLY check on a method call: method ARGUMENTS are not
  // scanned, because native prototype methods are untagged plain functions
  // and `arr.push(someFailure)` / `arr.includes(f)` must keep working
  // (collecting Results into arrays is the pattern the shallow check
  // protects). The TS-function argument scan lives in callForOutcome only.
  checkResultMethodCall(run, obj, prop);

  const target = (obj as any)[prop];
  if (AgencyFunction.isAgencyFunction(target)) {
    return target.invokeWithTags(run, descriptor);
  }
  if (typeof target !== "function") {
    throw new Error(
      `Cannot call non-function value at property '${String(prop)}': ${String(target)}`,
    );
  }
  if (descriptor.type === "named") {
    // See the matching branch in `callForOutcome` above. A trailing block on
    // a JS method desugars to a "named" descriptor with `blockArg`;
    // detect that case so the user gets the actual diagnostic.
    if (descriptor.blockArg !== undefined) {
      throw new Error(
        `Cannot pass a trailing block to non-Agency function '${String(prop)}'. ` +
          `Trailing 'as x { ... }' blocks are only valid on Agency-defined functions.`,
      );
    }
    throw new Error(`Named arguments are not supported for non-Agency function '${String(prop)}'`);
  }
  // Reuse the single property lookup while preserving `this` binding.
  return untagged(
    await callPlain(run, target as (...args: unknown[]) => unknown, descriptor.args, obj),
  );
}

/**
 * Every call in generated code. `f(x)` compiles to `__call(run, f, ...)`, and
 * `obj.m(x)` to `__callMethod(run, obj, "m", ...)`. When the function pauses,
 * the statement the call is in stops (see `stopOnInterrupts`).
 *
 * Keep both to these two lines. A `return` of its own in either one would be
 * a call that can lose an interrupt.
 */
export async function __call(
  run: Run,
  target: unknown,
  descriptor: CallType,
  optional?: boolean,
): Promise<unknown> {
  throwIfStopped(run);
  return stopOnInterrupts(run, await callForOutcome(run, target, descriptor, optional));
}

export async function __callMethod(
  run: Run,
  obj: unknown,
  prop: string | number,
  descriptor: CallType,
  optional?: boolean,
): Promise<unknown> {
  throwIfStopped(run);
  const [value] = await callMethodForOutcomeWithTags(run, obj, prop, descriptor, optional);
  return stopOnInterrupts(run, value);
}

/**
 * `__call`, for a call whose value is copied somewhere: an assignment, a
 * `return`, an argument. It returns the value and the tags of that value
 * together, so the copy can store both.
 *
 *     const [__value, __valueTags] = await __callWithTags(__run, f, { … });
 *
 * Only an Agency function returns tags. Every other outcome (a TypeScript
 * function, a call that was not made) has none.
 */
export async function __callWithTags(
  run: Run,
  target: unknown,
  descriptor: CallType,
  optional?: boolean,
): Promise<ValueWithTags> {
  throwIfStopped(run);
  const [value, tags] = await callForOutcomeWithTags(run, target, descriptor, optional);
  return [stopOnInterrupts(run, value), tags];
}

/** `__callMethod`, as `__callWithTags` is to `__call`. */
export async function __callMethodWithTags(
  run: Run,
  obj: unknown,
  prop: string | number,
  descriptor: CallType,
  optional?: boolean,
): Promise<ValueWithTags> {
  throwIfStopped(run);
  const [value, tags] = await callMethodForOutcomeWithTags(run, obj, prop, descriptor, optional);
  return [stopOnInterrupts(run, value), tags];
}
