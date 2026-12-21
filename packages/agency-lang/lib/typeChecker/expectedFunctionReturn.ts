import type { TypeAliasEntry, VariableType } from "../types.js";
import { safeResolveType } from "./assignability.js";

/** What an expected function's declared return type says about the value the
 *  host returns:
 *
 *  - `result`: a `Result`, so the runtime wraps the value in `success`;
 *  - `plain`: anything else, so the value is passed on as it is;
 *  - `mixed`: a union with a `Result` in it, which is refused. For
 *    `Result<string> | null`, nothing says whether a host's null is the
 *    null or a success holding it.
 *
 *  Type aliases are resolved, so an alias of a `Result` is a `result`. */
export type HostReturn = "result" | "plain" | "mixed";

export function hostReturnOf(
  declared: VariableType | null | undefined,
  aliases: Record<string, TypeAliasEntry>,
): HostReturn {
  if (declared === null || declared === undefined) {
    return "plain";
  }
  const resolved = safeResolveType(declared, aliases);
  if (resolved.type === "resultType") {
    return "result";
  }
  if (resolved.type !== "unionType") {
    return "plain";
  }
  const allPlain = resolved.types.every((member) => hostReturnOf(member, aliases) === "plain");
  return allPlain ? "plain" : "mixed";
}
