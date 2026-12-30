/**
 * Reading one function body: what it raises directly, and what it calls.
 *
 * Split from the propagation pass so the "what does this body do" question has
 * one home. The type checker and the cross-file effect pass both ask it, and
 * two separate answers is how effects came to mean different things on either
 * side of an import (GitHub issue 680).
 *
 * Leaf module: it may import the walker, the body helpers next to it in
 * lib/utils, and type declarations, nothing else.
 */
import { isInBodyWithOwnReturn } from "../utils/bodiesWithOwnReturn.js";
import { walkNodes, type WalkAncestor } from "../utils/node.js";
import type { AgencyNode, Expression } from "../types.js";
import type { FunctionCall } from "../types/function.js";
import { isUnwrapElement, type ValueAccess } from "../types/access.js";
import type { BinOpExpression } from "../types/binop.js";
import type { InterruptStatement } from "../types/interruptStatement.js";
import type { GotoStatement } from "../types/gotoStatement.js";
import type { HandleBlock } from "../types/handleBlock.js";
import type { SplatExpression, NamedArgument } from "../types/dataStructures.js";

export type BodyFacts = {
  /** Effect labels raised by a literal `interrupt` in this body. */
  effects: string[];
  /** Local names of everything this body calls, unresolved. */
  callees: string[];
  /** Every call node seen. Handed back so the type checker can read call
   *  arguments without walking the body a second time. */
  calls: FunctionCall[];
};

/** One yielded step of the walk. walkNodes also hands back `scopes`, which
 *  nothing here needs. */
type Visit = { node: AgencyNode; ancestors: WalkAncestor[] };

const isInterrupt = (visit: Visit): visit is Visit & { node: InterruptStatement } =>
  visit.node.type === "interruptStatement";

const isCall = (visit: Visit): visit is Visit & { node: FunctionCall } =>
  visit.node.type === "functionCall";

const isGoto = (visit: Visit): visit is Visit & { node: GotoStatement } =>
  visit.node.type === "gotoStatement";

/** A guard becomes a `_guard` call in the TypeChecker constructor. The symbol
 *  table walks the tree before that, so the call is not there yet. */
const isGuard = (visit: Visit): boolean => visit.node.type === "guardBlock";

export function collectBodyFacts(body: AgencyNode[]): BodyFacts {
  return factsFrom([...walkNodes(body)]);
}

/**
 * The same reading, keeping only the raises and calls that no handler in this
 * body answers. `read(f) with approve` is left out, a bare `read(f)` is kept.
 *
 * This is what decides whether a function is safe to call where no handler and
 * no checkpoint can exist, such as a static initializer (issue #912).
 */
export function collectUnansweredFacts(body: AgencyNode[]): BodyFacts {
  const visits = [...walkNodes(body)].filter(
    (visit) => !isInsideHandler(visit.ancestors, visit.node),
  );
  const facts = factsFrom(visits);
  const passed = visits
    .map((visit) => passedName(visit.node, visit.ancestors))
    .filter((name): name is string => name !== null);
  return { ...facts, callees: unique([...facts.callees, ...passed]) };
}

/** What `collectReturnedRejections` reads from a body. */
export type ReturnedRejections = {
  /** Effects this body raises itself. Rejecting one ends the function. */
  effects: string[];
  /** Local names of the functions whose failure this body returns. */
  callees: string[];
};

/**
 * What a function can hand back to its caller when an interrupt is rejected.
 * A rejection ends the function that raised the interrupt, and that function
 * returns a failure. The failure reaches the caller of this body when the body
 * raises the interrupt itself, or passes on the failure of a function it calls:
 *
 *     interrupt my::delete("?", {})    // raises it itself
 *     return confirmDelete()           // passes it on
 *     confirmDelete()?                 // passes it on
 *
 * A body with its own `return` keeps the failure to itself, so nothing inside
 * a `map` block counts (`isInBodyWithOwnReturn`).
 *
 * A `handle` block changes nothing here, which is the difference from
 * `collectUnansweredFacts`: a handler further out can still reject what this
 * one approves. The reading does not follow variables, because a function that
 * stores a result usually looks at it before returning it.
 *
 * `parameterNames` are the parameters of the function. A call to one of them
 * does not call the top-level function of the same name.
 */
export function collectReturnedRejections(
  body: AgencyNode[],
  parameterNames: string[],
): ReturnedRejections {
  const visits: Visit[] = [...walkNodes(body)].filter(
    (visit) => !isInBodyWithOwnReturn(visit.ancestors, visit.node),
  );
  const callees = visits.flatMap((visit) => calleesHandedBack(visit.node));
  return {
    effects: unique(visits.filter(isInterrupt).map((visit) => visit.node.effect)),
    callees: unique(callees).filter((name) => !parameterNames.includes(name)),
  };
}

/** The functions whose failure ends the function at `node`: the ones in
 *  `return f()` and the one in `f()?`. */
function calleesHandedBack(node: AgencyNode): string[] {
  if (node.type === "returnStatement") {
    return calleesOfValue(node.value);
  }
  if (node.type === "valueAccess" && node.chain.length > 0 && isUnwrapElement(node.chain[0])) {
    return calleesOfValue(node.base);
  }
  return [];
}

/** The functions whose result can be the value of `value` as it is. */
function calleesOfValue(value: AgencyNode | undefined): string[] {
  switch (value?.type) {
    case "functionCall":
      return [value.functionName];
    case "castExpression":
      return calleesOfValue(value.expression);
    case "tryExpression":
      return calleesOfValue(value.call);
    case "binOpExpression":
      return calleesOfOperands(value);
    default:
      return [];
  }
}

function calleesOfOperands({ operator, left, right }: BinOpExpression): string[] {
  switch (operator) {
    case "&&":
    case "||":
    case "??":
      return [...calleesOfValue(left), ...calleesOfValue(right)];
    case "catch":
      return calleesOfValue(right);
    case "|>":
      // A pipe stops at a failure and returns it, so both sides count. The
      // right side can be a bare name: `path |> confirmPath`.
      return [
        ...calleesOfValue(left),
        ...(right.type === "variableName" ? [right.value] : calleesOfValue(right)),
      ];
    default:
      return [];
  }
}

/**
 * A name written inside a call's arguments, such as `read` in `helper(read)`
 * and in `llm(p, tools: [read])`, or null. The callee may call what it is
 * handed, so a caller that asks what can be raised counts it as called. A name
 * that is not a function finds no effects and adds nothing.
 */
export function passedName(node: AgencyNode, ancestors: WalkAncestor[]): string | null {
  if (node.type !== "variableName") {
    return null;
  }
  return ancestors.some((ancestor) => ancestor.type === "functionCall") ? node.value : null;
}

/**
 * Whether a `handle` block or a `with approve` / `with reject` answers an
 * interrupt raised at `node`. `with propagate` answers nothing, so it does not
 * count.
 *
 * A `handle` block answers its protected body only. A raise written in the
 * handler's own body is not answered by that handler:
 *
 *   handle { read(f) } with (intr) { write(g) }
 *
 * `read(f)` is answered and `write(g)` is not.
 *
 * What the handler decides is not read. A handler that returns `propagate()`
 * still counts as answering its protected body.
 */
export function isInsideHandler(ancestors: WalkAncestor[], node: AgencyNode): boolean {
  const path: WalkAncestor[] = [...ancestors, node];
  return ancestors.some((ancestor, index) => {
    if (ancestor.type === "handleBlock") {
      return !isInHandlerBody(ancestor, path[index + 1]);
    }
    return ancestor.type === "withModifier" && ancestor.handlerName !== "propagate";
  });
}

function isInHandlerBody(block: HandleBlock, child: WalkAncestor): boolean {
  return block.handler.kind === "inline" && block.handler.body.some((stmt) => stmt === child);
}

function factsFrom(visits: Visit[]): BodyFacts {
  const calls = visits.filter(isCall);
  return {
    effects: unique(visits.filter(isInterrupt).map((visit) => visit.node.effect)),
    callees: unique([
      ...visits.filter(isGuard).map(() => "_guard"),
      ...calls
        .map((visit) => calledName(visit.node, visit.ancestors))
        .filter((name): name is string => name !== null),
      ...visits.filter(isGoto).map((visit) => visit.node.nodeCall.functionName),
    ]),
    calls: calls.map((visit) => visit.node),
  };
}

/**
 * The name a call site names, or null when it names nothing this analysis can
 * use.
 *
 * A plain `g(...)` names `g`. A method call inside an access chain names
 * nothing global: `xs.map(...)` and `f.partial(method: "GET")` call methods on
 * a value, so recording `map` or `partial` would collide with any function of
 * that name and attribute its effects to an unrelated call. The type checker
 * excludes these for the same reason (functionTypeRaises.ts:106).
 *
 * Working out what a method call reaches needs the receiver's type, which this
 * walk does not have. That makes it one of the blind spots the splice
 * eligibility check refuses on.
 */
export function calledName(node: FunctionCall, ancestors: WalkAncestor[]): string | null {
  return isChainLink(node, ancestors) ? null : node.functionName;
}

/**
 * Whether this call is a link in an access chain rather than a standalone call.
 *
 * Scans the ancestors backwards rather than trusting the last one, because
 * walkNodes descends an assignment's own access chain passing the assignment as
 * the ancestor, so the access is not always adjacent. Identity of the call node
 * is what distinguishes the link we are standing on from its neighbours.
 */
function isChainLink(node: FunctionCall, ancestors: WalkAncestor[]): boolean {
  return [...ancestors]
    .reverse()
    .filter((ancestor): ancestor is ValueAccess => ancestor.type === "valueAccess")
    .some((access) =>
      access.chain.some((link) => link.kind === "methodCall" && link.functionCall === node),
    );
}

/**
 * The expression inside a call argument, whatever shape the argument takes.
 *
 * `f(x)`, `f(name: x)` and `f(...xs)` all carry an expression, and anything
 * inspecting arguments has to unwrap all three or it silently skips the two
 * that are most likely to carry a callback.
 */
export function argumentExpression(arg: Expression | SplatExpression | NamedArgument): Expression {
  if (arg.type === "splat") return arg.value;
  if (arg.type === "namedArgument") return arg.value;
  return arg;
}

/** Deduplicate, preserving first-seen order. The declarative counterpart to
 *  addUnique, for code that builds a list rather than growing one. */
export function unique(values: string[]): string[] {
  return values.filter((value, index) => values.indexOf(value) === index);
}

/** Grow a list in place. For code that accumulates rather than builds. */
export function addUnique(arr: string[], value: string): void {
  if (!arr.includes(value)) arr.push(value);
}
