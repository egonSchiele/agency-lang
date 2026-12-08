import { sha256Hex } from "../../utils/hash.js";
import type { Caller } from "../../runtime/connections/messages.js";
import { constantTimeStringEqual } from "../http/auth.js";

/** What the serving side holds to check a caller's key against: each
 *  caller's key, or a hash of it, by name. A host that makes keys for its
 *  users keeps `keyHashes`, so reading its store gives nobody a key. */
export type HeldKeys = {
  /** One key per known caller, by name. */
  keys: Record<string, string>;
  /** `hashKey` of one key per known caller, by name. */
  keyHashes: Record<string, string>;
  /** The key in this program's entry in `<agency home>/agents/`, when it
   *  listens through `listen`. Any caller that could read the entry has
   *  it, under any name. */
  listKey?: string;
};

/** Which key a caller sent, and a hash of it for the connection to keep.
 *  `name`: the key held for the name it sent, so it is `verified`.
 *  `list`: the list key, so it is `sameUser`. */
export type KeyMatch = { by: "name" | "list"; keyHash: string };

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

/** A hash of the list key, or null when the program has none. */
export function listKeyHash(held: HeldKeys): string | null {
  return held.listKey !== undefined && held.listKey.length > 0 ? hashKey(held.listKey) : null;
}

/** Which key `key` is: the one held for `name`, the list key, or neither
 *  (null). Both sides are hashed before the compare, so a held key and a
 *  held hash are checked the same way. A name with a key of its own is
 *  proved by that key only: the list key never stands in for it. */
export function provesName(held: HeldKeys, name: string, key: string | undefined): KeyMatch | null {
  if (key === undefined || key.length === 0) {
    return null;
  }
  const sent = hashKey(key);
  const forName = heldKeyHash(held, name);
  if (forName !== null) {
    return constantTimeStringEqual(forName, sent) ? { by: "name", keyHash: forName } : null;
  }
  const list = listKeyHash(held);
  return list !== null && constantTimeStringEqual(list, sent)
    ? { by: "list", keyHash: list }
    : null;
}

/** True when a caller sent the list key under a name that has a key of
 *  its own. Such a caller is refused outright, whatever the policy says. */
export function misusesListKey(held: HeldKeys, name: string, key: string | undefined): boolean {
  const list = listKeyHash(held);
  if (list === null || key === undefined || key.length === 0) {
    return false;
  }
  return heldKeyHash(held, name) !== null && constantTimeStringEqual(list, hashKey(key));
}

/** A hash of the key that would let this caller in today, or null when
 *  none would. A `sameUser` caller is let in by the list key, and only
 *  while its name has no key of its own. */
function currentKeyHash(held: HeldKeys, caller: Caller): string | null {
  const forName = heldKeyHash(held, caller.name);
  if (caller.verified) {
    return forName;
  }
  return forName === null ? listKeyHash(held) : null;
}

/** Whether the key that let a stored connection's caller in would still
 *  let it in. `keyHash` is the hash the connection stored. A caller that
 *  sent no key needs none. */
export function keyStillHolds(held: HeldKeys, caller: Caller, keyHash: string | null): boolean {
  if (!caller.verified && !caller.sameUser) {
    return true;
  }
  const current = currentKeyHash(held, caller);
  return current !== null && keyHash !== null && constantTimeStringEqual(current, keyHash);
}

/** The names that have both a key and a hash. A host that gives both for
 *  one name has made a mistake, and which of the two would count is not
 *  something it should have to know. */
export function namesHeldTwice(held: HeldKeys): string[] {
  return Object.keys(held.keys).filter((name) => Object.hasOwn(held.keyHashes, name));
}

/** What `hashKey` returns: a SHA-256 as 64 lowercase hex digits. */
const KEY_HASH = /^[0-9a-f]{64}$/;

/** The names whose value in `keyHashes` is not a hash. A host that put
 *  the key itself there would otherwise verify nobody, with nothing to
 *  say why, and every rule on `verified` would stop matching. */
export function namesWithoutAHash(keyHashes: Record<string, string>): string[] {
  return Object.keys(keyHashes).filter((name) => !KEY_HASH.test(String(keyHashes[name])));
}
