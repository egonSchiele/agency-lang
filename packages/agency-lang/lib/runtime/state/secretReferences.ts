/**
 * How a global secret stays out of a checkpoint
 * (`secret KEY = env("API_KEY")`, lib/runtime/secrets.ts).
 *
 * When a checkpoint is finished, every string in it that is exactly equal
 * to a secret's value is replaced by a reference to that secret:
 *
 *     { "Authorization": "sk-live-123" }
 *     { "Authorization": { "__nativeType": "Secret", "module": "main.agency", "name": "KEY" } }
 *
 * A resume reads each secret again and then puts the new value where each
 * reference is, before anything else reads the checkpoint.
 *
 * The match is on the whole string and never on part of one, so
 * `"Bearer sk-live-123"` is saved as it is. See
 * docs/dev/runtime/global-secrets.md for what that costs.
 */

/** A secret a run holds a value for. Kept in memory and never saved. */
export type HeldSecret = { module: string; name: string; value: string };

/** The value of each secret, by module and then by name. */
export type SecretValues = Record<string, Record<string, string>>;

/** What a checkpoint holds where a secret's value was. */
export type SecretReference = { __nativeType: "Secret"; module: string; name: string };

const SECRET_TYPE = "Secret";

/**
 * True for exactly the record `withSecretReferences` writes: these three
 * keys and no other.
 *
 * A program's own record can never look like this in a checkpoint. A
 * stored value that has a `__nativeType` key is escaped when it is written
 * (`PlainRecordReviver`), so a record a program or a model built with
 * these keys is stored as a list of entries.
 */
export function isSecretReference(value: unknown): value is SecretReference {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return (
    record.__nativeType === SECRET_TYPE &&
    typeof record.module === "string" &&
    typeof record.name === "string" &&
    Object.keys(record).length === 3
  );
}

function isPlainRecord(value: object): boolean {
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/**
 * `saved` with `change` applied to every value inside it. A list or a
 * record that holds no changed value is returned as it is, and one that
 * does is copied. So `saved` itself is never written to: a checkpoint can
 * share parts with an older checkpoint, and those stay as they were.
 *
 * `change` returns `undefined` for a value it leaves alone. Field names are
 * never changed, only values. A list or record in `keep` is returned as it
 * is, with nothing inside it looked at.
 */
function mapSaved(
  saved: unknown,
  change: (value: unknown) => unknown,
  keep: readonly object[],
): unknown {
  const changed = change(saved);
  if (changed !== undefined) {
    return changed;
  }
  if (typeof saved !== "object" || saved === null || keep.includes(saved)) {
    return saved;
  }
  if (Array.isArray(saved)) {
    let copy: unknown[] | undefined;
    for (let index = 0; index < saved.length; index++) {
      const item = mapSaved(saved[index], change, keep);
      if (item === saved[index]) continue;
      copy = copy ?? [...saved];
      copy[index] = item;
    }
    return copy ?? saved;
  }
  if (!isPlainRecord(saved)) {
    return saved;
  }
  const record = saved as Record<string, unknown>;
  let copy: Record<string, unknown> | undefined;
  for (const name of Object.keys(record)) {
    const field = mapSaved(record[name], change, keep);
    if (field === record[name]) continue;
    copy = copy ?? { ...record };
    // defineProperty, so a key named `__proto__` is kept as data.
    Object.defineProperty(copy, name, {
      value: field,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return copy ?? saved;
}

/**
 * `saved` as a checkpoint keeps it: each string equal to a held secret's
 * value is a reference to that secret.
 *
 * When two secrets have the same value, the reference names the one that
 * comes first in `held`, which is the one declared first.
 *
 * `keep` lists parts that are saved as they are. The one use is the record
 * of each secret's arguments: a resume reads the secrets with it, so it
 * cannot itself wait for them.
 */
export function withSecretReferences<T>(saved: T, held: HeldSecret[], keep: object[] = []): T {
  const secrets = held.filter((secret) => secret.value.length > 0);
  if (secrets.length === 0) {
    return saved;
  }
  const reference = (value: unknown): SecretReference | undefined => {
    if (typeof value !== "string") return undefined;
    const secret = secrets.find((candidate) => candidate.value === value);
    if (secret === undefined) return undefined;
    return { __nativeType: SECRET_TYPE, module: secret.module, name: secret.name };
  };
  return mapSaved(saved, reference, keep) as T;
}

/** A checkpoint holds a reference to a secret that has no value. */
export class SecretReferenceError extends Error {
  constructor(reference: SecretReference) {
    super(
      `The checkpoint holds the secret ${reference.name} from ${reference.module}, ` +
        `and this restore has no value for it.`,
    );
    this.name = "SecretReferenceError";
  }
}

/**
 * `saved` with the value of its secret where each reference is. A
 * reference with no value in `values` throws, so a program never runs with
 * a reference where a secret was.
 */
export function withSecretValues<T>(saved: T, values: SecretValues): T {
  const value = (candidate: unknown): string | undefined => {
    if (!isSecretReference(candidate)) return undefined;
    const found = values[candidate.module]?.[candidate.name];
    if (typeof found !== "string") {
      throw new SecretReferenceError(candidate);
    }
    return found;
  };
  return mapSaved(saved, value, []) as T;
}

/** Every reference inside a live value, such as a global a resume has not
 *  restored yet. `visit` is given the list or record that holds it. */
export function eachSecretReferenceIn(
  value: unknown,
  visit: (container: Record<string, unknown>, name: string, reference: SecretReference) => void,
  seen: object[] = [],
): void {
  if (typeof value !== "object" || value === null || seen.includes(value)) {
    return;
  }
  if (!Array.isArray(value) && !isPlainRecord(value)) {
    return;
  }
  seen.push(value);
  const container = value as Record<string, unknown>;
  for (const name of Object.keys(container)) {
    const inside = container[name];
    if (isSecretReference(inside)) {
      visit(container, name, inside);
    } else {
      eachSecretReferenceIn(inside, visit, seen);
    }
  }
}
