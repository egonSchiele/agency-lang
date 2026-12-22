import type { BaseNode } from "./base.js";
import type { AgencyNode } from "../types.js";
import type { HandleBlock } from "./handleBlock.js";

export type WithModifier = BaseNode & {
  type: "withModifier";
  statement: AgencyNode;
  handlerName: "approve" | "reject" | "propagate";
};

/** A `handle` block around `body` with the builtin handler of `stmt`. */
export function handleBlockFor(stmt: WithModifier, body: AgencyNode[]): HandleBlock {
  return {
    type: "handleBlock",
    body,
    handler: { kind: "functionRef", functionName: stmt.handlerName },
    loc: stmt.loc,
  };
}
