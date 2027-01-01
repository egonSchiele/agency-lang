/**
 * Global secrets: `secret KEY = env("API_KEY") with approve`.
 *
 * A secret is a global whose value is never written to a checkpoint. The
 * checkpoint keeps the arguments of the call instead, and a resume makes
 * the call again with them. The functions here are what the generated code
 * for a declaration calls. See docs/dev/runtime/global-secrets.md.
 */
import type { Run } from "./asyncContext.js";
import {
  fieldTagsOf,
  secretFields,
  SecretInListError,
  secretTags,
  setTagsAt,
} from "./state/shadowMetadata.js";

/** The arguments of a secret's call, in the shape of its call descriptor. */
export type SecretInputs = Record<string, unknown>;

/** The compiled call of one declaration: `(inputs) => env(...inputs)`. */
export type SecretCall = (run: Run, inputs: SecretInputs) => Promise<unknown>;

/** What a checkpoint keeps for one declaration. `present` is true when the
 *  call gave a string, and false when it gave null. */
export type SecretRecord = { present: boolean; inputs: SecretInputs };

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
 * `toJSON` is never called. A field that holds a secret is refused, because
 * the copy would be saved as plain text. Errors name the path, never the
 * value.
 */
export function jsonSnapshot(value: unknown, what: string, path: string[] = []): unknown {
  return snapshot(value, what, path, []);
}

function snapshot(value: unknown, what: string, path: string[], open: object[]): unknown {
  const refuse = (why: string): SecretError =>
    new SecretError(`${what}${pathOf(path)} cannot be saved for a resume: ${why}.`);
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value === "string" || typeof value === "boolean") {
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
  const secret = secretFields(fieldTagsOf(value))[0];
  if (secret !== undefined) {
    throw new SecretError(
      `${what}${pathOf([...path, `.${secret.name}`])} is the secret ${secret.mark.name}. ` +
        `A secret cannot be an argument of another secret's function.`,
    );
  }
  const inside = [...open, value];
  if (isList) {
    const copy: unknown[] = [];
    for (let index = 0; index < value.length; index++) {
      if (!Object.prototype.hasOwnProperty.call(value, index)) {
        throw refuse(`it has no item at index ${index}`);
      }
      copy.push(snapshot(value[index], what, [...path, `[${index}]`], inside));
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
      value: snapshot(descriptor.value, what, [...path, `.${name}`], inside),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return copy;
}

/** The function gets its own copy, so it cannot change what is saved. */
function copyForCall(inputs: SecretInputs): SecretInputs {
  return JSON.parse(JSON.stringify(inputs));
}

function describe(value: unknown): string {
  if (Array.isArray(value)) return "a list";
  if (typeof value === "object") return "a record";
  return `a ${typeof value}`;
}

/**
 * The first run of `secret NAME = f(args)`: save the arguments, make the
 * call, and mark the global.
 *
 * `readInputs` evaluates the arguments as written in the source. The call
 * is then made with the saved copy, so the first run and every resume call
 * the function with the same values.
 *
 * The result is a string, or null for a secret that is not there. Anything
 * else stops the run here: a failure left in the variable would be used as
 * a credential later.
 */
export async function declareSecret(
  run: Run,
  moduleId: string,
  name: string,
  call: SecretCall,
  readInputs: (run: Run) => Promise<SecretInputs>,
): Promise<void> {
  const globals = run.ctx.globals;
  let written: SecretInputs;
  try {
    written = await readInputs(run);
  } catch (error) {
    if (error instanceof SecretInListError) {
      throw new SecretError(
        `An argument of the secret ${name}'s function is itself a secret. ` +
          `A secret cannot be an argument of another secret's function.`,
      );
    }
    throw error;
  }
  const inputs = jsonSnapshot(written, `The arguments of the secret ${name}`) as SecretInputs;
  globals.recordSecret(moduleId, name, { present: false, inputs });

  const result = await call(run, copyForCall(inputs));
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
  setTagsAt(globals.moduleRecord(moduleId), name, secretTags({ module: moduleId, name }));
  globals.recordSecret(moduleId, name, { present: true, inputs });
  globals.hideSecretInLogs(result);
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
  call: SecretCall,
): Promise<void> {
  const globals = run.ctx.globals;
  const record = globals.secretRecord(moduleId, name);
  if (record === undefined || !record.present) {
    return;
  }
  const result = await call(run, copyForCall(record.inputs));
  if (typeof result !== "string") {
    throw new SecretError(
      `The secret ${name} had a value when the program paused, and reading it again gave none. ` +
        `The read was rejected, was not answered, or found nothing. ` +
        `Nothing was restored, so the checkpoint can be resumed again.`,
    );
  }
  globals.resolveSecret({ module: moduleId, name }, result);
}
