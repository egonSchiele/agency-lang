import type { AgencyNode } from "../types.js";
import { MUTATING_OPERATORS } from "../types/binop.js";
import { meansLoopVariable } from "../utils/loopVariables.js";
import { walkNodes } from "../utils/node.js";
import { diagnostic } from "./diagnostics.js";
import type { TypeCheckError } from "./types.js";

/**
 * A `for` loop's variable cannot be assigned (AG4016) or declared again
 * (AG4015) inside its loop:
 *
 *     for (n in xs) {
 *       n += 10       // AG4016
 *       let n = 99    // AG4015
 *     }
 *
 * The loop body gets the item as a JavaScript parameter, which is not saved
 * on the frame. A resume after a pause passes the item in again, so a new
 * value would be lost. Writing to a field of the item (`n.count = 1`) is
 * fine, because it changes the item and not the variable.
 *
 * Tree-only, like `gotoRefusals`, so the compile path calls it even when the
 * type checker is off.
 */
export function loopVariableRefusals(programNodes: AgencyNode[]): TypeCheckError[] {
  const errors: TypeCheckError[] = [];
  for (const { node, ancestors } of walkNodes(programNodes)) {
    const name = nameWrittenBy(node);
    if (name === undefined || !meansLoopVariable(name, node, ancestors)) {
      continue;
    }
    const declares = node.type === "assignment" && node.declKind !== undefined;
    errors.push(
      diagnostic(
        declares ? "loopVariableRedeclared" : "loopVariableReassigned",
        { name },
        node.loc ?? null,
      ),
    );
  }
  return errors;
}

/** The variable `node` declares or gives a new value, or undefined when it
 *  does neither. `task.done = true` writes a field and not the variable. */
function nameWrittenBy(node: AgencyNode): string | undefined {
  if (node.type === "assignment") {
    const writesField = node.accessChain !== undefined && node.accessChain.length > 0;
    return writesField ? undefined : node.variableName;
  }
  if (
    node.type === "binOpExpression" &&
    MUTATING_OPERATORS.includes(node.operator) &&
    node.left.type === "variableName"
  ) {
    return node.left.value;
  }
  return undefined;
}
