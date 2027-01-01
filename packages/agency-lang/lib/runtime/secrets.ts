/**
 * Global secrets: `secret KEY = env("API_KEY") with approve`.
 *
 * A secret is a global whose value is never written to a checkpoint. The
 * checkpoint keeps the arguments of the call instead, and a resume makes
 * the call again with them. The functions here are what the generated code
 * for a declaration calls. See docs/dev/runtime/global-secrets.md.
 */
import type { CallType } from "./agencyFunction.js";
import type { Run } from "./asyncContext.js";
import { __call } from "./call.js";
import { ResumeGlobalStore } from "./state/globalStore.js";
import type { HeldSecret } from "./state/secretReferences.js";

/** What a checkpoint keeps for one declaration: the arguments record of its
 *  call, as plain JSON. `present` is true when the call gave a string, and
 *  false when it gave null. */
export type SecretRecord = { present: boolean; descriptor: CallType };

export class SecretError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SecretError";
  }
}

function pathOf(path: string[]): string {
  return path.join("");
}

/**
 * A copy of `value` that is plain JSON, or an error that names where it is
 * not. The arguments of a secret's call are saved in the checkpoint and
 * used again on every resume, so they must survive being saved exactly.
 *
 * Nothing is converted: a Date, a function, or `NaN` is refused, and
 * `toJSON` is never called. A string equal to one of the `held` secrets is
 * refused, because the copy is saved as plain text. Errors name the path,
 * never the value.
 */
export function jsonSnapshot(value: unknown, what: string, held: HeldSecret[] = []): unknown {
  return snapshot(value, what, [], [], held);
}

function snapshot(
  value: unknown,
  what: string,
  path: string[],
  open: object[],
  held: HeldSecret[],
): unknown {
  const refuse = (why: string): SecretError =>
    new SecretError(`${what}${pathOf(path)} cannot be saved for a resume: ${why}.`);
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value === "string") {
    const secret = held.find((candidate) => candidate.value === value);
    if (secret !== undefined) {
      throw new SecretError(
        `${what}${pathOf(path)} is the secret ${secret.name}. ` +
          `A secret cannot be an argument of another secret's function. ` +
          `Read ${secret.name} inside the function instead.`,
      );
    }
    return value;
  }
  if (typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw refuse("it is not a finite number");
    return value;
  }
  if (typeof value !== "object") {
    throw refuse(`it is a ${typeof value}`);
  }
  if (open.includes(value)) {
    throw refuse("it contains itself");
  }
  const isList = Array.isArray(value);
  if (!isList && Object.getPrototypeOf(value) !== Object.prototype) {
    throw refuse("it is not a plain record, a list, or a simple value");
  }
  const inside = [...open, value];
  if (isList) {
    const copy: unknown[] = [];
    for (let index = 0; index < value.length; index++) {
      if (!Object.prototype.hasOwnProperty.call(value, index)) {
        throw refuse(`it has no item at index ${index}`);
      }
      copy.push(snapshot(value[index], what, [...path, `[${index}]`], inside, held));
    }
    return copy;
  }
  const copy = {};
  for (const name of Object.keys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, name)!;
    if (descriptor.get !== undefined || descriptor.set !== undefined) {
      throw refuse(`its field ${JSON.stringify(name)} is computed when read`);
    }
    // defineProperty, so a key named `__proto__` is kept as data.
    Object.defineProperty(copy, name, {
      value: snapshot(descriptor.value, what, [...path, `.${name}`], inside, held),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return copy;
}

/** The function gets its own copy, so it cannot change what is saved. */
function copyForCall(descriptor: CallType): CallType {
  return JSON.parse(JSON.stringify(descriptor));
}

function describe(value: unknown): string {
  if (Array.isArray(value)) return "a list";
  if (typeof value === "object") return "a record";
  return `a ${typeof value}`;
}

/**
 * The first run of `secret NAME = f(args)`: save the arguments, make the
 * call, and hold the value.
 *
 * `readDescriptor` evaluates the arguments as written in the source and
 * gives the call's arguments record. The call is then made with the saved
 * copy, so the first run and every resume call the function with the same
 * values.
 *
 * The result is a string, or null for a secret that is not there. Anything
 * else stops the run here: a failure left in the variable would be used as
 * a credential later.
 */
export async function declareSecret(
  run: Run,
  moduleId: string,
  name: string,
  callee: unknown,
  readDescriptor: (run: Run) => Promise<unknown>,
): Promise<void> {
  const globals = run.ctx.globals;
  const descriptor = jsonSnapshot(
    await readDescriptor(run),
    `The arguments of the secret ${name}`,
    globals.heldSecrets(),
  ) as CallType;
  globals.recordSecret(moduleId, name, { present: false, descriptor });

  const result = await __call(run, callee, copyForCall(descriptor));
  if (result === null || result === undefined) {
    globals.set(moduleId, name, null);
    return;
  }
  if (typeof result !== "string") {
    throw new SecretError(
      `The function of the secret ${name} returned ${describe(result)}. ` +
        `A secret is a string, or null when it is not set.`,
    );
  }
  globals.set(moduleId, name, result);
  globals.recordSecret(moduleId, name, { present: true, descriptor });
  globals.holdSecret({ module: moduleId, name, value: result });
}

/**
 * A resume's call of `secret NAME = f(args)`, made before the checkpoint is
 * restored: the same function, with the arguments the checkpoint saved.
 *
 * A secret that was null when the program paused is not read. A secret
 * that was a string must be a string again. An unset variable, a rejected
 * read and an unanswered read all give no string, and all stop the resume.
 * Nothing has been restored yet, so the checkpoint can be resumed again.
 */
export async function restoreSecret(
  run: Run,
  moduleId: string,
  name: string,
  callee: unknown,
): Promise<void> {
  const globals = run.ctx.globals;
  const record = globals.secretRecord(moduleId, name);
  if (record === undefined || !record.present) {
    return;
  }
  if (!(globals instanceof ResumeGlobalStore)) {
    throw new SecretError(`The secret ${name} was read again outside a resume.`);
  }
  const result = await __call(run, callee, copyForCall(record.descriptor));
  if (typeof result !== "string") {
    throw new SecretError(
      `The secret ${name} had a value when the program paused, and reading it again gave none. ` +
        `The read was rejected, was not answered, or found nothing. ` +
        `Nothing was restored, so the checkpoint can be resumed again.`,
    );
  }
  globals.secretRead({ module: moduleId, name, value: result });
}
