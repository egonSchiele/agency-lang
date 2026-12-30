import type { AgencyNode } from "../types.js";
import { bodySlots } from "./bodySlots.js";
import type { WalkAncestor } from "./node.js";

/**
 * True when a body on the path down to `node` runs as its own function, so a
 * `return` or a rejected interrupt at `node` ends that body and not the
 * function or node around it.
 *
 * Those are the bodies a `return` yields to (`retargetsReturn` in
 * bodySlots.ts: a block argument, an inline handler, a guard block, a finalize
 * block) and the arms of a `parallel` block, which become fork branches.
 *
 *     def askEach(): boolean {
 *       map([1]) as n {
 *         return confirmDelete()   // returns from the block
 *       }
 *       return false
 *     }
 *
 * A `thread` block is not one of them, and neither is a `seq` block with no
 * `parallel` around it.
 */
export function isInBodyWithOwnReturn(ancestors: WalkAncestor[], node: AgencyNode): boolean {
  const path: WalkAncestor[] = [...ancestors, node];
  return ancestors.some(
    (ancestor, index) =>
      ancestor.type === "parallelBlock" || returnsFromOwnBody(ancestor, path[index + 1]),
  );
}

/** True when `child` is a statement in a body of `owner` that a `return`
 *  inside it returns from. */
function returnsFromOwnBody(owner: WalkAncestor, child: WalkAncestor): boolean {
  return bodySlots(owner as AgencyNode).some(
    (slot) => slot.retargetsReturn === true && slot.body.includes(child as AgencyNode),
  );
}
