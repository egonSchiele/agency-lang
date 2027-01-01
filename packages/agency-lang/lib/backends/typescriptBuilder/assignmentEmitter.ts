import type { AgencyNode, Assignment, ScopeType } from "../../types.js";
import { UNWRAP_REACHED_CODEGEN } from "../../types/access.js";
import type { AccessChainElement } from "../../types/access.js";
import type { FunctionCall } from "../../types/function.js";
import type { TsNode } from "../../ir/tsIR.js";
import { $, ts } from "../../ir/builders.js";
import { heldTags, splitCallTags, tagLocation, tagsOf, writeTags } from "./tagEmitter.js";

/** What an assignment writes to: `x`, or a field such as `task.summary`. */
export type AssignmentTarget = Pick<
  Assignment,
  "scope" | "variableName" | "accessChain" | "blockDepth"
>;

/**
 * Callbacks AssignmentEmitter needs from the parent TypeScriptBuilder.
 *
 * Access chains and slice bounds can contain arbitrary expressions, so we
 * take the relevant builder routines as dependencies rather than holding
 * a reference to the whole builder.
 */
export type AssignmentEmitterDeps = {
  moduleId: string;
  processNode: (node: AgencyNode) => TsNode;
  buildCallDescriptor: (call: FunctionCall) => TsNode;
  buildStateConfig: () => TsNode | undefined;
  /** Resolve a relative block depth to the owning block's frame binding
   *  (`__bframe_<blockName>`), or undefined for the current block. */
  resolveBlockFrameVar: (blockDepth: number) => string | undefined;
  /** True when the name means a `for` loop's variable at this point. */
  isLoopVar: (name: string) => boolean;
  /** The name of a `const` the current statement can keep a value in. */
  statementTemp: (name: string) => string;
};

/**
 * Encapsulates the construction of assignment LHS nodes and assignment
 * statements. This is the boring half of assignment lowering — building
 * `obj.foo[i] = value` style nodes from a scope + variable name + access
 * chain.
 *
 * The interesting / stateful half (handling llm calls, interrupts, async
 * function calls, message threads, etc.) stays in TypeScriptBuilder
 * because it touches most other subsystems; extracting it would not
 * meaningfully reduce coupling.
 *
 * Public API:
 *   - {@link scopedAssign} — build a full assignment statement
 *     (`lhs = value`, or `__ctx.globals.set(...)` for globals, or
 *     `.splice(...)` for slice assignment)
 *   - {@link lhs}          — build just the assignment target node
 *   - {@link accessChain}  — apply an access chain to an arbitrary base
 *     expression (used for `this.field = value` lowering)
 */
export class AssignmentEmitter {
  constructor(private deps: AssignmentEmitterDeps) {}

  /**
   * Assign a value to a scoped variable.
   *
   * - Global scope, no access chain → `__ctx.globals.set(moduleId, name, value)`
   * - Slice as the last access element → array `.splice(...)` call
   * - Otherwise → ordinary `lhs = value`
   */
  scopedAssign(
    scope: ScopeType,
    varName: string,
    value: TsNode,
    accessChain?: AccessChainElement[],
    blockDepth = 0,
  ): TsNode {
    if (
      accessChain &&
      accessChain.length > 0 &&
      accessChain[accessChain.length - 1].kind === "slice"
    ) {
      return this.sliceAssign(scope, varName, value, accessChain, blockDepth);
    }
    const target = this.lhs(scope, varName, accessChain, blockDepth);
    const tagged = this.tagsForAssignment(target, value);
    const assign =
      scope === "global" && (!accessChain || accessChain.length === 0)
        ? ts.globalSet(this.deps.moduleId, varName, value)
        : ts.assign(target, value);
    if (tagged === null) {
      return assign;
    }
    return ts.statements([...tagged.before, assign, tagged.after]);
  }

  /**
   * The lines that make the target's tags those of the value assigned to
   * it: the tags of the variable or field it was copied from, the tags of
   * what a call returned, or none. See tagEmitter.ts.
   */
  private tagsForAssignment(
    target: TsNode,
    value: TsNode,
  ): { before: TsNode[]; after: TsNode } | null {
    if (tagLocation(target) === null) {
      return null;
    }
    const call = splitCallTags(value, this.deps.statementTemp("__callTags"));
    if (call !== null) {
      const after = writeTags(target, call.resultTags);
      return after === null ? null : { before: [call.before], after };
    }
    const tags = tagsOf(value);
    if (tags === null) {
      const after = writeTags(target, null);
      return after === null ? null : { before: [], after };
    }
    // Read before the assignment, because the value can mention the target:
    // after `node = node.next`, `node.next` names a different place.
    const held = this.deps.statementTemp("__copyTags");
    const after = writeTags(target, ts.id(held));
    return after === null ? null : { before: [heldTags(held, tags)], after };
  }

  /** Build the assignment target node (no value) for `scope.varName.chain`.
   *  A `for` loop's variable is a JavaScript parameter of the loop body, so
   *  it has no slot on a frame and its base is the bare name. */
  lhs(
    scope: ScopeType,
    variableName: string,
    chain?: AccessChainElement[],
    blockDepth = 0,
  ): TsNode {
    if (this.deps.isLoopVar(variableName)) {
      return this.accessChain(ts.id(variableName), chain);
    }
    const blockFrameVar =
      scope === "block" || scope === "blockArgs"
        ? this.deps.resolveBlockFrameVar(blockDepth)
        : undefined;
    return this.accessChain(
      ts.scopedVar(variableName, scope, this.deps.moduleId, blockFrameVar),
      chain,
    );
  }

  /**
   * Apply an access chain (`.foo`, `[i]`, `.method(args)`) to an
   * arbitrary base expression. Used both for ordinary LHS construction
   * and for `this.field = value` / `super.field = value` lowering where
   * the base is a bare identifier rather than a scoped variable.
   */
  accessChain(base: TsNode, chain?: AccessChainElement[]): TsNode {
    if (!chain || chain.length === 0) return base;
    let result = base;
    for (const el of chain) {
      switch (el.kind) {
        case "property":
          result = ts.prop(result, el.name);
          break;
        case "index":
          result = ts.index(result, this.deps.processNode(el.index));
          break;
        case "methodCall": {
          const fnCall = el.functionCall;
          const config = this.deps.buildStateConfig();
          const callArgs: TsNode[] = [
            result,
            ts.str(fnCall.functionName),
            this.deps.buildCallDescriptor(fnCall),
          ];
          if (config) callArgs.push(config);
          const callExpr = ts.call(ts.id("__callMethod"), [ts.runtime.run, ...callArgs]);
          result = ts.await(callExpr);
          break;
        }
        case "unwrap":
          // AG1025 refuses a `?` in a write target before codegen.
          throw new Error(UNWRAP_REACHED_CODEGEN);
      }
    }
    return result;
  }

  /**
   * Slice assignment lowering:
   *
   *   arr[1:3] = [10, 20]  →  arr.splice(1, 3 - 1, ...[10, 20])
   *   arr[2:]  = [10]      →  arr.splice(2, arr.length - 2, ...[10])
   */
  private sliceAssign(
    scope: ScopeType,
    varName: string,
    value: TsNode,
    accessChain: AccessChainElement[],
    blockDepth = 0,
  ): TsNode {
    const sliceEl = accessChain[accessChain.length - 1] as Extract<
      AccessChainElement,
      { kind: "slice" }
    >;
    const baseChain = accessChain.length > 1 ? accessChain.slice(0, -1) : undefined;
    const base = this.lhs(scope, varName, baseChain, blockDepth);

    const startNode = sliceEl.start ? this.deps.processNode(sliceEl.start) : ts.raw("0");
    const endNode = sliceEl.end ? this.deps.processNode(sliceEl.end) : ts.prop(base, "length");
    const deleteCount = ts.binOp(endNode, "-", startNode);

    return $(base)
      .prop("splice")
      .call([startNode, deleteCount, ts.spread(value)])
      .done();
  }
}
