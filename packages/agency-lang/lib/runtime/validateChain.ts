import { z } from "zod";
import { success, failure, isFailure, isSuccess } from "./result.js";
import type { ResultValue } from "./result.js";
import { isAborted } from "./abortedResult.js";
import { AgencyFunction } from "./agencyFunction.js";
import { callPlain, withChildRun, type Run } from "./asyncContext.js";
import { hasInterrupts } from "./isInterrupt.js";

/**
 * Async validator used by `@validate(...)` chains. May be:
 *  - a plain async function `(value) => Result` (the simplest shape;
 *    users can import `success` / `failure` from the agency-lang runtime
 *    and return whichever applies);
 *  - an `AgencyFunction` (an Agency `def` referenced by name), which is
 *    invoked via `.invoke({ type: "positional", args: [value] })` so we
 *    go through the same call infrastructure as `__call(...)`.
 *
 * An `AgencyFunction` validator is handed the run the validation happens
 * in. A plain function is called through `callPlain`, so it can read that
 * run with `currentRun()` on its first line.
 */
export type AgencyValidator =
  ((value: unknown) => Promise<ResultValue> | ResultValue) | AgencyFunction;

async function callValidator(run: Run, v: AgencyValidator, value: unknown): Promise<unknown> {
  if (AgencyFunction.isAgencyFunction(v)) {
    return (v as AgencyFunction).invoke(run, { type: "positional", args: [value] });
  }
  return callPlain(run, v as (x: unknown) => Promise<ResultValue> | ResultValue, [value]);
}

/** Call a validator AND enforce the predicate contract: a success must carry
 *  THIS call's input — the parsed value, or the previous link's identical
 *  hand-through.
 *
 *  A validator cannot pause. A check runs many of them in one step, one for
 *  each part of a value, and a resume runs that step again from its start.
 *  So an interrupt no handler answered fails the check. It runs as a
 *  callback body runs: a guard trip that no handler settles stops it, and an
 *  outside pause and the debugger wait until it is over. */
async function runValidator(run: Run, v: AgencyValidator, value: unknown): Promise<ResultValue> {
  const outcome: unknown = await withChildRun(
    run,
    { activeCallbacks: [...run.activeCallbacks, v] },
    "a validator",
    (validatorRun) => callValidator(validatorRun, v, value),
  );
  if (isAborted(outcome)) {
    throw outcome.toError();
  }
  if (hasInterrupts(outcome)) {
    return failure(
      `the validator '${validatorName(v)}' raised an interrupt that no handler answered, and a validator cannot pause. ` +
        `Raise the interrupt in the code that has the value, before the check.`,
    );
  }
  assertNotModified(v, value, outcome as ResultValue);
  return outcome as ResultValue;
}

/** `Object.is`, not `!==`: a NaN pass-through is obeying the contract and
 *  must not be punished for it. Identity, not equality: `success(value)`
 *  passing the same reference through is the stdlib idiom; rebuilding an
 *  equal object counts as modification — the error is the feature. */
function assertNotModified(v: AgencyValidator, value: unknown, outcome: ResultValue): void {
  if (!isSuccess(outcome)) {
    return;
  }
  if (Object.is((outcome as { value: unknown }).value, value)) {
    return;
  }
  throw new Error(
    `validator '${validatorName(v)}' modified the value; validators may only accept (return the input) or reject (return a failure)`,
  );
}

function validatorName(v: AgencyValidator): string {
  if (AgencyFunction.isAgencyFunction(v)) {
    return (v as AgencyFunction).name || "(anonymous)";
  }
  return (v as { name?: string }).name || "(anonymous)";
}

/**
 * Run Zod parse then run validators in order over the PARSED value,
 * stopping on the first failure. Validators are predicates: a success must
 * carry the exact input (enforced per validator by `runValidator`), so every
 * link sees the same parsed value.
 *
 * Why outside Zod? See spec § "Why run validators outside Zod" —
 * keeping validators out of the sync Zod path lets them be async,
 * call other Agency functions, hit the network, etc.
 */
export async function __validateChain(
  run: Run,
  value: unknown,
  schema: z.ZodType,
  validators: AgencyValidator[],
): Promise<ResultValue> {
  // Don't validate failures — surface the original error unchanged.
  if (isFailure(value)) return value as ResultValue;

  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    return failure(parsed.error.message);
  }
  let raw: unknown = parsed.data;

  // If the parsed value is itself a Result, unwrap on success / forward
  // failure unchanged, matching the convention in __validateType.
  if (isSuccess(raw)) raw = (raw as { value: unknown }).value;
  else if (isFailure(raw)) return raw as ResultValue;

  let current: ResultValue = success(raw);
  for (const v of validators) {
    if (!isSuccess(current)) return current;
    current = await runValidator(run, v, (current as { value: unknown }).value);
  }
  return current;
}

/**
 * Structural descriptor for nested validation. Built at codegen time
 * from the resolved type tree. The walker uses this descriptor to know
 * which validator list to apply at each depth and how to dispatch
 * unions / arrays / objects / nullables.
 */
export type TypeValidationDescriptor =
  | {
      kind: "leaf";
      schema: z.ZodType;
      validators: AgencyValidator[];
    }
  | {
      kind: "object";
      schema: z.ZodType;
      validators: AgencyValidator[];
      properties: Record<string, TypeValidationDescriptor>;
    }
  | {
      kind: "array";
      schema: z.ZodType;
      validators: AgencyValidator[];
      element: TypeValidationDescriptor;
    }
  | {
      /**
       * A Record<K, V>: every entry value walks the same `value` descriptor
       * (#630 — this is how alias-carried validators on the value type run).
       * KEYS are schema-checked only: running validators on keys would mean
       * rewriting keys when a validator transforms, which needs its own
       * design. Documented in the guide.
       */
      kind: "record";
      schema: z.ZodType;
      validators: AgencyValidator[];
      value: TypeValidationDescriptor;
    }
  | {
      kind: "union";
      schema: z.ZodType;
      validators: AgencyValidator[];
      branches: Array<{
        test: (v: unknown) => boolean;
        descriptor: TypeValidationDescriptor;
      }>;
    }
  | {
      kind: "nullable";
      schema: z.ZodType;
      validators: AgencyValidator[];
      inner: TypeValidationDescriptor;
    }
  | {
      kind: "ref";
      /**
       * Deferred descriptor read. Emitted for alias references whose
       * target descriptor is not initialized yet at module load (forward
       * refs) or is the descriptor currently being built (self-recursion).
       * Resolved at walk time, when every __agency_descriptor exists.
       * Dispatched BEFORE the own-validator step: a ref carries no schema
       * or validators of its own — use-site validators are merged onto
       * the resolved descriptor inside get() at emission time.
       */
      get: () => TypeValidationDescriptor;
    };

/**
 * `descriptor` with `validators` added after its own. A ref is wrapped so
 * the merge happens on the descriptor it resolves to: the walker follows a
 * ref before it reads validators, so validators set on the ref itself would
 * never run.
 */
export function __withUseSiteValidators(
  descriptor: TypeValidationDescriptor,
  validators: AgencyValidator[],
): TypeValidationDescriptor {
  if (validators.length === 0) {
    return descriptor;
  }
  if (descriptor.kind === "ref") {
    // Merged once: the walker resolves the same ref for every element of an
    // array or record.
    let merged: TypeValidationDescriptor | undefined;
    return {
      kind: "ref",
      get: () => {
        if (merged === undefined) {
          merged = __withUseSiteValidators(descriptor.get(), validators);
        }
        return merged;
      },
    };
  }
  return { ...descriptor, validators: [...descriptor.validators, ...validators] };
}

export type RecursiveValidationOpts = {
  /** Hard cap on traversal depth. Default 64. */
  maxDepth?: number;
};

/**
 * Walk `value` alongside `descriptor`, running per-node validator chains
 * and recursing into nested types. Bails with a failure once depth
 * exceeds `opts.maxDepth ?? 64`.
 */
export async function __validateChainRecursive(
  run: Run,
  value: unknown,
  descriptor: TypeValidationDescriptor,
  opts?: RecursiveValidationOpts,
): Promise<ResultValue> {
  const maxDepth = opts?.maxDepth ?? 64;
  return walk(run, value, descriptor, 0, maxDepth);
}

/**
 * Consecutive ref-hop cap. Structural kinds reset it, so it only bounds
 * degenerate ref -> ref chains. Codegen rejects the alias shapes that
 * would emit such chains (`type Loop = Loop`, `type A = B` + `type B = A`
 * — see the circularity guard in processTypeAlias), so this is
 * belt-and-suspenders: runtime termination must not depend on a
 * compile-time guard staying airtight.
 */
const MAX_CONSECUTIVE_REF_HOPS = 8;

async function walk(
  run: Run,
  value: unknown,
  descriptor: TypeValidationDescriptor,
  depth: number,
  maxDepth: number,
  refHops: number = 0,
): Promise<ResultValue> {
  if (depth > maxDepth) {
    return failure(`Validation recursion depth exceeded: more than ${maxDepth} levels.`, {
      reason: "validation recursion depth exceeded",
      limit: maxDepth,
      kind: descriptor.kind,
      valuePreview: previewValue(value),
    });
  }
  if (isFailure(value)) return value as ResultValue;

  if (descriptor.kind === "ref") {
    // Depth passes through unchanged — the structural kinds below the ref
    // increment it — but consecutive ref hops are capped so a descriptor
    // cycle built purely from refs fails instead of hanging.
    if (refHops >= MAX_CONSECUTIVE_REF_HOPS) {
      return failure(`Validation descriptor ref chain exceeded ${MAX_CONSECUTIVE_REF_HOPS} hops.`, {
        reason: "validation descriptor ref chain exceeded",
        limit: MAX_CONSECUTIVE_REF_HOPS,
        valuePreview: previewValue(value),
      });
    }
    return walk(run, value, descriptor.get(), depth, maxDepth, refHops + 1);
  }

  // Step 1: parse + own validators at this node.
  const own = await __validateChain(run, value, descriptor.schema, descriptor.validators);
  if (!isSuccess(own)) return own;
  const parsed = (own as { value: unknown }).value;

  // Step 2: structural recursion.
  switch (descriptor.kind) {
    case "leaf":
      return success(parsed);

    case "nullable": {
      if (parsed === null || parsed === undefined) {
        return success(parsed);
      }
      const inner = await walk(run, parsed, descriptor.inner, depth + 1, maxDepth);
      return inner;
    }

    case "array": {
      if (!Array.isArray(parsed)) return success(parsed);
      const out: unknown[] = [];
      for (const el of parsed) {
        const r = await walk(run, el, descriptor.element, depth + 1, maxDepth);
        if (!isSuccess(r)) return r;
        out.push((r as { value: unknown }).value);
      }
      return success(out);
    }

    case "object": {
      if (parsed === null || typeof parsed !== "object") {
        return success(parsed);
      }
      const out: Record<string, unknown> = { ...(parsed as Record<string, unknown>) };
      for (const [key, childDesc] of Object.entries(descriptor.properties)) {
        const r = await walk(
          run,
          (parsed as Record<string, unknown>)[key],
          childDesc,
          depth + 1,
          maxDepth,
        );
        if (!isSuccess(r)) return r;
        out[key] = (r as { value: unknown }).value;
      }
      return success(out);
    }

    case "record": {
      if (parsed === null || typeof parsed !== "object") {
        return success(parsed);
      }
      const entries = parsed as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(entries)) {
        const r = await walk(run, entries[key], descriptor.value, depth + 1, maxDepth);
        if (!isSuccess(r)) return r;
        // defineProperty, not assignment: record keys are user data, and
        // assigning a key like "__proto__" would rewrite the prototype
        // instead of storing the entry (prototype pollution). Zod's record
        // parse drops such keys today, but a ref-carried schema may not —
        // the walker must be safe on its own.
        Object.defineProperty(out, key, {
          value: (r as { value: unknown }).value,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      return success(out);
    }

    case "union": {
      const branch = descriptor.branches.find((b) => b.test(parsed));
      if (!branch) return success(parsed);
      return walk(run, parsed, branch.descriptor, depth + 1, maxDepth);
    }
  }
}

/**
 * Return a short, cycle-safe, JSON-friendly preview of a value for use
 * inside error payloads. We don't want huge or self-referential structures
 * to blow up the failure message.
 */
function previewValue(value: unknown, maxLen = 200): unknown {
  const seen = new WeakSet<object>();
  const replacer = (_k: string, v: unknown): unknown => {
    if (typeof v === "object" && v !== null) {
      if (seen.has(v)) return "[cycle]";
      seen.add(v);
    }
    return v;
  };
  let str: string;
  try {
    str = JSON.stringify(value, replacer);
  } catch {
    return String(value).slice(0, maxLen);
  }
  if (str === undefined) return String(value).slice(0, maxLen);
  return str.length > maxLen ? `${str.slice(0, maxLen)}…` : str;
}
