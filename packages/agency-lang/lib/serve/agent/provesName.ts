import { sha256Hex } from "../../utils/hash.js";
import { constantTimeStringEqual } from "../http/auth.js";

/** What the serving side holds to check a caller's name against: each
 *  caller's key, or a hash of it, by name. A host that makes keys for its
 *  users keeps `keyHashes`, so reading its store gives nobody a key. */
export type HeldKeys = {
  /** One key per known caller, by name. */
  keys: Record<string, string>;
  /** `hashKey` of one key per known caller, by name. */
  keyHashes: Record<string, string>;
};

/** The hash a host stores in `keyHashes` for a key it made. It is a plain
 *  SHA-256, which protects only a long random key. A host must make the
 *  key itself and never store the hash of one a person typed. */
export function hashKey(key: string): string {
  return sha256Hex(key);
}

/** The value held for `name` in `held`, or null. The caller picks `name`,
 *  so the lookup must not find `Object`'s own members:
 *  `keys["constructor"]` is a function. An empty value is no value. */
function heldValue(held: Record<string, string>, name: string): string | null {
  if (!Object.hasOwn(held, name)) {
    return null;
  }
  const value = held[name];
  return typeof value === "string" && value.length > 0 ? value : null;
}

/** A hash of the key held for `name`, or null when none is held. A
 *  connection stores this for the key that verified its caller. A name
 *  with a key and a hash uses the key. */
export function heldKeyHash(held: HeldKeys, name: string): string | null {
  const key = heldValue(held.keys, name);
  if (key !== null) {
    return hashKey(key);
  }
  return heldValue(held.keyHashes, name);
}

/** True when `key` is the key the serving side holds for `name`. Both
 *  sides are hashed before the compare, so a held key and a held hash are
 *  checked the same way. */
export function provesName(held: HeldKeys, name: string, key: string | undefined): boolean {
  const expected = heldKeyHash(held, name);
  if (expected === null || key === undefined || key.length === 0) {
    return false;
  }
  return constantTimeStringEqual(expected, hashKey(key));
}

/** The names that have both a key and a hash. A host that gives both for
 *  one name has made a mistake, and which of the two would count is not
 *  something it should have to know. */
export function namesHeldTwice(held: HeldKeys): string[] {
  return Object.keys(held.keys).filter((name) => Object.hasOwn(held.keyHashes, name));
}
