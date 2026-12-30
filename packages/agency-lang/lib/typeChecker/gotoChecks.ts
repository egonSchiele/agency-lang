import type { AgencyNode } from "../types.js";
import type { GotoStatement } from "../types/gotoStatement.js";
import { isInBodyWithOwnReturn } from "../utils/bodiesWithOwnReturn.js";
import { walkNodes } from "../utils/node.js";
import { diagnostic } from "./diagnostics.js";
import type { TypeCheckError } from "./types.js";

/**
 * AG1036: a `goto` inside a body that runs as its own function, such as a
 * block argument or a `parallel` arm (`isInBodyWithOwnReturn` lists them). A
 * `goto` there would end only that function, and the node would keep running.
 *
 * Tree-only, like `asyncRefusals`, so the compile path calls it even when
 * the type checker is off.
 */
export function gotoRefusals(programNodes: AgencyNode[]): TypeCheckError[] {
  return [...walkNodes(programNodes)]
    .filter(
      ({ node, ancestors }) =>
        node.type === "gotoStatement" && isInBodyWithOwnReturn(ancestors, node),
    )
    .map(({ node }) => {
      const statement = node as GotoStatement;
      return diagnostic(
        "gotoInBlock",
        { target: statement.nodeCall.functionName },
        statement.loc ?? null,
      );
    });
}
