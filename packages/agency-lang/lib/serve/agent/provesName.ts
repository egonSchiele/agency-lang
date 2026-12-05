import { sha256Hex } from "../../utils/hash.js";
import { constantTimeStringEqual } from "../http/auth.js";

/** The key the serving side holds for `name`, or null. The caller picks
 *  `name`, so the lookup must not find `Object`'s own members:
 *  `keys["constructor"]` is a function. An empty key is no key. */
function heldKey(keys: Record<string, string>, name: string): string | null {
  if (!Object.hasOwn(keys, name)) {
    return null;
  }
  const held = keys[name];
  return typeof held === "string" && held.length > 0 ? held : null;
}

/** True when `key` is the key the serving side holds for `name`. */
export function provesName(
  keys: Record<string, string>,
  name: string,
  key: string | undefined,
): boolean {
  const held = heldKey(keys, name);
  if (held === null || key === undefined || key.length === 0) {
    return false;
  }
  return constantTimeStringEqual(held, key);
}

/** A hash of the key held for `name`, or null when none is held. A
 *  connection stores this for the key that verified its caller. */
export function heldKeyHash(keys: Record<string, string>, name: string): string | null {
  const held = heldKey(keys, name);
  return held === null ? null : sha256Hex(held);
}
