import type { AgencyNode } from "../types.js";
import type { ForLoop } from "../types/forLoop.js";
import type { FunctionParameter } from "../types/function.js";
import { walkNodes, type WalkAncestor } from "./node.js";

/** A body with its own variables: a block argument such as
 *  `map(xs) as x { ... }`, a guard block, or an inline handler function. */
export type VariableOwningBlock = { params: FunctionParameter[]; body: AgencyNode[] };

/** The names a `for` loop gives its item and its index or value. A
 *  destructuring pattern has no single name; its names are ordinary `const`
 *  declarations in the loop body. */
export function loopVarNames(loop: ForLoop): string[] {
  return [loop.itemVar, loop.indexVar].filter((name) => typeof name === "string");
}

/**
 * True when `name` means a `for` loop's variable at `node`: a loop around
 * `node` has a variable called `name`, and no block between that loop and
 * `node` owns a variable of the same name.
 *
 *     for (x in rows) {
 *       x.v = 1            // the loop's variable
 *       map(ys) as y {
 *         let x = 2        // the block's own variable
 *         x = 3
 *       }
 *     }
 */
export function meansLoopVariable(
  name: string,
  node: AgencyNode,
  ancestors: WalkAncestor[],
): boolean {
  const path: WalkAncestor[] = [...ancestors, node];
  const loopIndex = path.findLastIndex(
    (ancestor, index) =>
      ancestor.type === "forLoop" &&
      loopVarNames(ancestor).includes(name) &&
      ancestor.body.includes(path[index + 1] as AgencyNode),
  );
  if (loopIndex === -1) {
    return false;
  }
  const inside = path.slice(loopIndex + 1);
  return !inside.some((ancestor, index) => {
    const block = blockAround(ancestor, inside[index + 1]);
    return block !== undefined && blockOwnsName(block, name);
  });
}

/** True when `name` is a parameter of the block, or is declared in it with
 *  `let` or `const`. A declaration in a nested block belongs to that block. */
export function blockOwnsName(block: VariableOwningBlock, name: string): boolean {
  if (block.params.some((param) => param.name === name)) {
    return true;
  }
  for (const { node, ancestors } of walkNodes(block.body)) {
    if (node.type !== "assignment" || !node.declKind || node.variableName !== name) {
      continue;
    }
    const path: WalkAncestor[] = [...ancestors, node];
    const inNestedBlock = ancestors.some(
      (ancestor, index) => blockAround(ancestor, path[index + 1]) !== undefined,
    );
    if (!inNestedBlock) {
      return true;
    }
  }
  return false;
}

/** The block that `owner` runs `child` in, or undefined when `child` shares
 *  the variables around `owner`, as the body of an `if` does. */
function blockAround(
  owner: WalkAncestor,
  child: WalkAncestor | undefined,
): VariableOwningBlock | undefined {
  if (owner.type === "blockArgument") {
    return owner;
  }
  if (owner.type === "guardBlock" && owner.body.includes(child as AgencyNode)) {
    return { params: [], body: owner.body };
  }
  if (
    owner.type === "handleBlock" &&
    owner.handler.kind === "inline" &&
    owner.handler.body.includes(child as AgencyNode)
  ) {
    return { params: [owner.handler.param], body: owner.handler.body };
  }
  return undefined;
}
