import type { InterruptEffect } from "../symbolTable.js";
import type { AgencyNode } from "../types.js";
import type { BinOpExpression } from "../types/binop.js";
import { calledName } from "../analysis/bodyFacts.js";
import { meansLoopVariable } from "../utils/loopVariables.js";
import { walkNodes, type WalkAncestor } from "../utils/node.js";
import { diagnostic } from "./diagnostics.js";
import type { TypeCheckError } from "./types.js";

/** The effect name the parser gives a bare `interrupt("sure?")`. */
const NO_EFFECT_NAME = "unknown";

/**
 * AG3032: a call read as true or false, when a rejected interrupt makes the
 * call return a failure. A failure is an object, so it counts as true:
 *
 *     if (confirmDelete()) {   // refused
 *       deleteFiles()          // would run after the person says no
 *     }
 *
 * `returnedRejections` says which functions can do that, by the name this file
 * calls them. `collectReturnedRejections` fills it.
 *
 * The check goes by the name of the call, so it does not see a stored result,
 * a method, or a function in a variable.
 *
 * It needs no types, so the compile path calls it even when the type checker
 * is off, like `gotoRefusals`.
 */
export function rejectionConditionRefusals(
  programNodes: AgencyNode[],
  returnedRejections: Record<string, InterruptEffect[]>,
): TypeCheckError[] {
  return [...walkNodes(programNodes)].flatMap(({ node, ancestors }) => {
    const name = calleeAt(node, ancestors);
    if (name === null || !Object.hasOwn(returnedRejections, name)) {
      return [];
    }
    const effects = returnedRejections[name].map(({ effect }) => effect);
    if (effects.length === 0 || !isReadAsBoolean(node, ancestors)) {
      return [];
    }
    if (isVariableAround(name, node, ancestors)) {
      return [];
    }
    return [
      diagnostic(
        "rejectionAsCondition",
        { fn: name, effects: effectList(effects), call: callText(name, node, ancestors) },
        node.loc ?? null,
      ),
    ];
  });
}

/** The function `node` calls, or null when it calls none by name. The right
 *  side of a pipe can call a function without parentheses: `path |> ask`. */
function calleeAt(node: AgencyNode, ancestors: WalkAncestor[]): string | null {
  if (node.type === "functionCall") {
    return calledName(node, ancestors);
  }
  const isPipedInto = pipeAround(ancestors)?.right === node;
  return node.type === "variableName" && isPipedInto ? node.value : null;
}

/** The pipe the node with these ancestors is one side of, or null. */
function pipeAround(ancestors: WalkAncestor[]): BinOpExpression | null {
  const parent = ancestors.at(-1);
  return parent?.type === "binOpExpression" && parent.operator === "|>" ? parent : null;
}

/**
 * Whether the value of `node` decides something as true or false.
 *
 * The left side of `&&` and `||` always does. The right side does when the
 * whole expression does: `return ready && confirmDelete()` returns the value
 * and tests nothing. A cast or a pipe passes the value on. The operand of
 * anything else, such as `==` or `catch`, is not read as true or false.
 */
function isReadAsBoolean(node: AgencyNode, ancestors: WalkAncestor[]): boolean {
  const parent = ancestors.at(-1);
  const isParentReadAsBoolean = () => isReadAsBoolean(parent as AgencyNode, ancestors.slice(0, -1));
  switch (parent?.type) {
    case "ifElse":
    case "whileLoop":
      return parent.condition === node;
    case "castExpression":
      return isParentReadAsBoolean();
    case "binOpExpression":
      switch (parent.operator) {
        case "!":
          return true;
        case "&&":
        case "||":
          return parent.left === node || isParentReadAsBoolean();
        case "|>":
          return isParentReadAsBoolean();
        default:
          return false;
      }
    default:
      return false;
  }
}

/**
 * Whether `name` is a `for` loop's variable, or a parameter of a function, node
 * or block around the call. The call then calls that value, and not the
 * function of the same name. A `const` with the name of a function is
 * different: the call still calls the function.
 */
function isVariableAround(name: string, node: AgencyNode, ancestors: WalkAncestor[]): boolean {
  if (meansLoopVariable(name, node, ancestors)) {
    return true;
  }
  return ancestors.some((ancestor) => {
    switch (ancestor.type) {
      case "function":
      case "graphNode":
        return ancestor.parameters.some((parameter) => parameter.name === name);
      case "blockArgument":
        return ancestor.params.some((parameter) => parameter.name === name);
      default:
        return false;
    }
  });
}

/** ` [std::read, std::write]`, or nothing when no effect has a name. */
function effectList(effects: string[]): string {
  const named = effects.filter((effect) => effect !== NO_EFFECT_NAME);
  return named.length === 0 ? "" : ` [${named.join(", ")}]`;
}

/** The call as the message shows it, with its arguments left out. A pipe gets
 *  parentheses, because `catch` binds tighter than `|>`. */
function callText(name: string, node: AgencyNode, ancestors: WalkAncestor[]): string {
  const hasArguments = node.type === "functionCall" && node.arguments.length > 0;
  const call = `${name}(${hasArguments ? "..." : ""})`;
  const pipe = pipeAround(ancestors);
  if (pipe === null) {
    return call;
  }
  if (pipe.left === node) {
    return `(${call} |> ...)`;
  }
  return `(... |> ${node.type === "functionCall" ? call : name})`;
}
