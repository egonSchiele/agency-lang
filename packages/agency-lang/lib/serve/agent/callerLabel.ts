import type { Caller } from "../../runtime/connections/messages.js";
import { stripControlCharacters } from "../../utils/controlCharacters.js";

/** A caller as a person reading the terminal or the log is shown it. The
 *  caller chose its name, so the name's control characters are replaced
 *  and the name is quoted: a name cannot move the cursor, and a caller
 *  named `perry (verified)` cannot pass for a verified `perry`. Whether a
 *  key proved the name comes from this server. */
function proof(caller: Caller): string {
  if (caller.verified) {
    return "verified";
  }
  return caller.sameUser ? "same user, not verified" : "not verified";
}

export function callerLabel(caller: Caller): string {
  const name = JSON.stringify(stripControlCharacters(caller.name));
  return `${name} (${proof(caller)})`;
}
