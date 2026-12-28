import type { AgencyNode, ScopeType } from "../types.js";
import type { BaseNode } from "./base.js";
import type { FunctionParameter } from "./function.js";

export type HandleBlock = BaseNode & {
  type: "handleBlock";
  body: AgencyNode[];
  handler:
    | { kind: "inline"; param: FunctionParameter; body: AgencyNode[] }
    | { kind: "functionRef"; functionName: string; scope?: ScopeType; blockDepth?: number };
  /** Set on a block that `with (first, second)` put inside another block, so
   *  the formatter can print the list again. Nothing else reads it. */
  fromHandlerList?: true;
};

/** A `handle` statement as written: one body, and the handlers after `with`,
 *  innermost first. There is more than one only for `with (first, second)`. */
export type WrittenHandleBlock = Omit<HandleBlock, "handler" | "fromHandlerList"> & {
  handlers: HandleBlock["handler"][];
};

/** One `handle` block for each handler, the first one innermost. Every block
 *  gets the position of the whole statement. */
export function nestedHandleBlocks(written: WrittenHandleBlock): HandleBlock {
  const { handlers, ...block } = written;
  const [innermost, ...outer] = handlers;
  return outer.reduce<HandleBlock>(
    (inner, handler) => ({ ...block, body: [{ ...inner, fromHandlerList: true }], handler }),
    { ...block, handler: innermost },
  );
}

/** Undoes `nestedHandleBlocks`. Blocks that no longer have the shape it built,
 *  because a program edited the tree, stay nested: folding them would drop
 *  whatever the edit added. */
export function writtenHandleBlock(block: HandleBlock): WrittenHandleBlock {
  const { handler, ...rest } = block;
  const inner = block.body.length === 1 ? block.body[0] : undefined;
  if (
    inner?.type !== "handleBlock" ||
    !inner.fromHandlerList ||
    inner.handler.kind !== "functionRef" ||
    handler.kind !== "functionRef"
  ) {
    return { ...rest, handlers: [handler] };
  }
  const written = writtenHandleBlock(inner);
  return { ...rest, body: written.body, handlers: [...written.handlers, handler] };
}
