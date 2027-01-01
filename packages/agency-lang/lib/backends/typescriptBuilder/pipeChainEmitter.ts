import type { AgencyNode, Assignment, Expression, ScopeType, VariableType } from "../../types.js";
import type { BinOpExpression } from "../../types/binop.js";
import type { AccessChainElement, ValueAccess } from "../../types/access.js";
import type { TsNode } from "../../ir/tsIR.js";
import { ts } from "../../ir/builders.js";
import type { ScopeManager } from "./scopeManager.js";
import type { AssignmentTarget } from "./assignmentEmitter.js";
import type { CompiledValue, TagLocation } from "./valueTags.js";

/**
 * Callbacks PipeChainEmitter needs from the parent TypeScriptBuilder.
 *
 * Pipe lowering recursively delegates back into the main expression /
 * statement emitter, so we accept the relevant builder methods as
 * dependencies rather than holding a reference to the whole builder.
 */
export type PipeChainEmitterDeps = {
  processNode: (node: AgencyNode) => TsNode;
  /**
   * The builder's full ValueAccess lowering. Used to build pipe-stage
   * receivers correctly — see the doc comment on `processValueAccessPartial`.
   */
  processValueAccess: (node: ValueAccess) => TsNode;
  buildAssignmentLhs: (
    scope: ScopeType,
    varName: string,
    accessChain?: AccessChainElement[],
  ) => TsNode;
  buildStateConfig: () => TsNode | undefined;
  /** An expression compiled for a copy: its value with its tags. */
  compileValue: (node: AgencyNode) => CompiledValue;
  /** Where an assignment's target keeps its tags, or null. */
  targetLocation: (target: AssignmentTarget) => TagLocation | null;
  /**
   * Build a zod validation schema string for a VariableType taken from
   * user source. Must deep-resolve generic aliases before lowering, just
   * like the rest of the TS builder does. See `TypeScriptBuilder.zodSchemaFor`.
   */
  zodSchemaFor: (t: VariableType) => string;
  scopes: ScopeManager;
};

/**
 * Lowers `|>` pipe chains into runner steps.
 *
 * A pipe chain `a |> f |> g` is parsed left-associatively as
 * `(a |> f) |> g`. This emitter flattens that tree into ordered stages
 * (`[a, f, g]`) and produces one runner step per stage so that interrupts
 * resume between stages without replaying the earlier ones.
 *
 * Public API:
 *   - {@link tryGetChainStages} — flatten an assignment-of-pipe into stages
 *   - {@link expand}           — turn an assignment + stages into runner nodes
 *   - {@link bind}             — lower a bare `lhs |> rhs` expression
 */
/**
 * A stage is a function of the piped value and its tags, and returns what
 * it made together with the tags of that (`__pipeBind` in the runtime):
 *
 *     async (__pipeArg, __pipeTags) => await __callWithTags(__run, f, { … })
 */
const STAGE_PARAMS = [{ name: "__pipeArg" }, { name: "__pipeTags" }];

/**
 * The descriptor of a stage's call: the piped value as its one argument,
 * with the tags it arrived with.
 */
function pipeStageDescriptor(): TsNode {
  return ts.obj({
    type: ts.str("positional"),
    args: ts.arr([ts.id("__pipeArg")]),
    tags: ts.ternary(
      ts.raw("__shadow.on"),
      ts.obj({ args: ts.arr([ts.id("__pipeTags")]) }),
      ts.id("undefined"),
    ),
  });
}

export class PipeChainEmitter {
  private counter = 0;

  constructor(private deps: PipeChainEmitterDeps) {}

  /**
   * Walk a left-recursive `|>` tree under an assignment and return
   * [initial, stage1, stage2, ...] in evaluation order.
   * Returns null if the node is not an assignment whose value is a pipe chain.
   */
  tryGetChainStages(node: AgencyNode): Expression[] | null {
    if (node.type !== "assignment") return null;
    const expr = node.value;
    if (expr.type !== "binOpExpression" || expr.operator !== "|>") return null;

    const stages: Expression[] = [];
    let current: Expression = expr;
    while (current.type === "binOpExpression" && (current as BinOpExpression).operator === "|>") {
      stages.push((current as BinOpExpression).right);
      current = (current as BinOpExpression).left;
    }
    stages.push(current);
    return stages.reverse();
  }

  /**
   * Lower a bare pipe expression `left |> stage` (not an assignment) into
   * `await __pipeBind(left, async (__pipeArg, __pipeTags) => stage(__pipeArg))`.
   */
  bind(leftIR: TsNode, stage: Expression): TsNode {
    return ts.await(ts.call(ts.raw("__pipeBind"), [leftIR, this.buildPipeLambda(stage)]));
  }

  /**
   * Expand a pipe-chain assignment into one runner node per stage.
   *
   * Layout (for `x = a |> f |> g`):
   *   step baseId+0:   __pipe_N = a
   *   pipe baseId+1:   __pipe_N = await __pipeBind(__pipe_N, lambda(f))
   *   pipe baseId+2:   x        = await __pipeBind(__pipe_N, lambda(g))
   *
   * If the assignment is validated (`x!: T = ...`), an extra runner step
   * wraps the final result in `__validateType`.
   */
  expand(stmt: Assignment, stages: Expression[], baseId: number): TsNode[] {
    const tempName = `__pipe_${this.counter++}`;
    const tempVar = ts.scopedVar(tempName, "local");
    const targetVar = this.deps.buildAssignmentLhs(
      stmt.scope!,
      stmt.variableName,
      stmt.accessChain,
    );
    const targetLocation = this.deps.targetLocation(stmt);
    const nodes: TsNode[] = [];

    nodes.push(
      ts.runnerStep({
        id: baseId,
        body: [ts.assign(tempVar, this.deps.processNode(stages[0]))],
      }),
    );

    for (let i = 1; i < stages.length - 1; i++) {
      nodes.push(
        ts.runnerPipe({
          id: baseId + i,
          target: tempVar,
          input: tempVar,
          fn: this.buildPipeLambda(stages[i]),
        }),
      );
    }

    const lastIdx = stages.length - 1;
    nodes.push(
      ts.runnerPipe({
        id: baseId + lastIdx,
        target: targetVar,
        input: tempVar,
        fn: this.buildPipeLambda(stages[lastIdx]),
        targetTags:
          targetLocation === null
            ? undefined
            : ts.arr([targetLocation.container, targetLocation.key]),
      }),
    );

    if (stmt.validated && stmt.typeHint) {
      const zodSchema = this.deps.zodSchemaFor(stmt.typeHint);
      nodes.push(
        ts.runnerStep({
          id: baseId + stages.length,
          body: [ts.assign(targetVar, ts.validateType(targetVar, ts.raw(zodSchema)))],
        }),
      );
    }

    return nodes;
  }

  // ── Internal: arrow-function construction per stage ──

  /** `await __callWithTags(__run, callee, { args: [__pipeArg] })`: a stage
   *  that calls `callee` with the piped value, and gives back what it
   *  returned with its tags. */
  private stageCall(callee: TsNode): TsNode {
    return ts.await(
      ts.runtimeCall({
        callee,
        descriptor: pipeStageDescriptor(),
        config: this.deps.buildStateConfig(),
        withTags: true,
      }),
    );
  }

  /** `stageCall` for a method, which keeps `receiver` as its `this`. */
  private stageMethodCall(receiver: TsNode, name: string): TsNode {
    return ts.await(
      ts.runtimeMethodCall({
        receiver,
        name,
        descriptor: pipeStageDescriptor(),
        config: this.deps.buildStateConfig(),
        withTags: true,
      }),
    );
  }

  private buildPipeLambda(stage: Expression): TsNode {
    if (stage.type === "valueAccess") {
      const lastElement = stage.chain[stage.chain.length - 1];

      // Method call with args (e.g. multiply.partial(a: 3)):
      // call the method first to produce a function, then invoke with piped value
      if (lastElement?.kind === "methodCall" && lastElement.functionCall.arguments.length > 0) {
        const fnExpr = this.deps.processNode(stage);
        const callExpr = this.stageCall(fnExpr);
        return ts.arrowFn(STAGE_PARAMS, callExpr, { async: true });
      }

      // No placeholder: bare method/property reference — use __callMethod to preserve `this`
      const receiver = this.processValueAccessPartial(stage);
      const lastEl = stage.chain[stage.chain.length - 1];
      const propName =
        lastEl.kind === "property"
          ? lastEl.name
          : lastEl.kind === "methodCall"
            ? lastEl.functionCall.functionName
            : null;
      if (propName) {
        const callExpr = this.stageMethodCall(receiver, propName);
        return ts.arrowFn(STAGE_PARAMS, callExpr, { async: true });
      }
      // Fallback for non-property access (e.g. index): use __call
      const callee = this.deps.processNode(stage);
      const callExpr = this.stageCall(callee);
      return ts.arrowFn(STAGE_PARAMS, callExpr, { async: true });
    }

    if (stage.type === "variableName" || stage.type === "functionCall") {
      return ts.arrowFn(STAGE_PARAMS, this.buildPipeStageBody(stage), { async: true });
    }

    if (stage.type === "binOpExpression" && stage.operator === "catch") {
      return ts.arrowFn(STAGE_PARAMS, this.catchStageBody(stage), { async: true });
    }

    throw new Error(`Invalid pipe stage type: ${stage.type}`);
  }

  /**
   * `stage catch fallback` as a pipe stage. The stage's call gives a
   * Result. A success is unwrapped to its value and that value's tags, and
   * a failure gives the fallback with the fallback's tags.
   */
  private catchStageBody(stage: BinOpExpression): TsNode {
    const fallback = this.deps.compileValue(stage.right);
    const fallbackFn = ts.arrowFn(
      [],
      ts.statements([
        ...fallback.get,
        ts.return(ts.arr([fallback.value, fallback.tags ?? ts.id("undefined")])),
      ]),
      { async: true },
    );
    return ts.statements([
      ts.constDecl("[__staged]", this.buildPipeStageBody(stage.left)),
      ts.return(ts.call(ts.id("__catchResultWithTags"), [ts.id("__staged"), fallbackFn])),
    ]);
  }

  /**
   * Build the body expression for a pipe stage (without the outer arrow
   * function wrapper). Returns `await __callWithTags(...)`, which gives
   * the value and its tags — the caller wraps this in an arrow function.
   */
  private buildPipeStageBody(stage: Expression): TsNode {
    if (stage.type === "variableName") {
      const callee = this.deps.processNode(stage);
      return this.stageCall(callee);
    }

    if (stage.type === "functionCall") {
      throw new Error(
        `Function call '${stage.functionName}(...)' cannot appear as a pipe stage. Use .partial() to bind arguments, e.g. ${stage.functionName}.partial(...)`,
      );
    }

    if (stage.type === "valueAccess") {
      const lastElement = stage.chain[stage.chain.length - 1];
      if (lastElement?.kind === "methodCall" && lastElement.functionCall.arguments.length > 0) {
        // e.g. map.partial(func: \x -> x * 2) — call the method, then invoke result with piped value
        const fnExpr = this.deps.processNode(stage);
        return this.stageCall(fnExpr);
      }
      // Bare method/property reference — use __callMethod
      const receiver = this.processValueAccessPartial(stage);
      const lastEl = stage.chain[stage.chain.length - 1];
      const propName =
        lastEl.kind === "property"
          ? lastEl.name
          : lastEl.kind === "methodCall"
            ? lastEl.functionCall.functionName
            : null;
      if (propName) {
        return this.stageMethodCall(receiver, propName);
      }
      const callee = this.deps.processNode(stage);
      return this.stageCall(callee);
    }

    throw new Error(`Unsupported pipe stage type in catch: ${stage.type}`);
  }

  /**
   * Process a ValueAccess up to but not including the last chain element.
   * Used by pipe lowering to get the receiver for a method call —
   * the LAST chain element is the pipe stage's method name, which the
   * caller hands to `__callMethod(receiver, name, …)` directly.
   *
   * Delegates to the builder's full `processValueAccess` (via deps) on
   * a synthetic node with `chain.slice(0, -1)`. This keeps every
   * subtlety of receiver lowering in one place — awaiting + paren-
   * wrapping a `functionCall` base, paren-wrapping a non-trivial base,
   * propagating the `optional` flag through chain elements, handling
   * the `call` chain-element kind, etc. Previously this method
   * duplicated the chain-walk and silently dropped all of those
   * behaviours; see the "pipe receiver precedence" issue for the
   * shapes that were broken (`getObj().foo.bar |> stage`, `obj?.foo
   * |> stage`, `factories.makeOne().bar |> stage`, etc.).
   */
  private processValueAccessPartial(node: ValueAccess): TsNode {
    return this.deps.processValueAccess({
      ...node,
      chain: node.chain.slice(0, -1),
    });
  }
}
