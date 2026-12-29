/**
 * hoistCalls — rewrite every statement so helper calls become their own
 * `const __hoist_N = ...` statements.
 *
 * Why: resume replay re-executes the statement that was in progress at a
 * pause, including helper calls that already completed. Those helpers
 * re-claim frames from the positional restore queue and desync it (the
 * still-live owner gets a blank frame and re-issues work). A hoisted
 * helper is its own runner step: completed steps are skipped on resume
 * and their value is read back from `__stack.locals`, so the helper
 * never re-runs. Spec:
 * docs/superpowers/specs/2026-07-22-hoist-calls-resume-safety-design.md
 *
 * The invariant this pass establishes: after preprocessing, a statement
 * re-executes no completed frame-pushing call on resume — the only call
 * remaining in unconditionally-evaluated position is the statement's own
 * tail. Tails stay deliberately: hoisting them uniformly would need a
 * graph-node-call exclusion (node calls are control flow and THROW in
 * value position — typescriptBuilder's processNodeCall), while at tail
 * position they need no rule at all.
 *
 * Structure comes from `expressionSlots` (lib/utils/expressionSlots.ts)
 * — positions and eval modes are data there, completeness-checked
 * against EXPRESSION_NODE_TYPES; an unregistered kind THROWS here
 * rather than falling into a silent generic walk. That guarantee is
 * type-level for EXPRESSION kinds only. Statement kinds have no type
 * mirror, so the statement dispatch is corpus-checked instead: every
 * statement kind observed across stdlib and the generator fixtures
 * must appear in one of the lists below (extracted, own-case,
 * deliberately-not-extracted, or skipped), and the statement-position
 * test in expressionSlots.test.ts fails by name on one that does not.
 * Statement-body recursion is driven by `bodySlots` (the single source
 * of truth for which fields hold statements); only the expression
 * interior uses a generic child walk. Rulings are data, not control
 * flow. Everything copies;
 * parsed AST is never mutated (in-place mutation burned this repo via
 * the parse cache clone-on-read fix).
 *
 * Temp naming: `__hoist_N`, ONE counter per frame-owning scope
 * (function, node, lifted block, fork branch), shared by every nested
 * statement list inside it. Frame locals are flat, so per-list
 * numbering would let a loop-body temp clobber the temp a loop
 * iterable re-reads on resume. Blocks own frames (blockSetup.mustache
 * pushes one), so block bodies restart at 0. Finalize bodies run on
 * the CONTAINER's frame (bodySlots documents this) and therefore share
 * the container's counter. Seeding scans the scope for existing
 * `__hoist_N` names and starts above the max, which makes the pass
 * idempotent. A user cannot declare such a name: the parser refuses
 * every `__` name (`lib/reservedNames.ts`).
 *
 * The right side of `&&`, `||`, `??` and `catch` runs only when the left
 * side leaves it to, so it cannot simply move up. When it holds a call, the
 * operator becomes an `if` statement (`lowerOperator`), and the call gets a
 * statement of its own inside it.
 *
 * Known residuals (tripwire territory, not silent corruption): calls
 * nested inside opaque positions (a `try` operand that holds a nested
 * interrupt or a checked cast, `static` wrappers, mid-chain method calls
 * inside a hoisted chain), and block bodies nested inside opaque
 * expressions.
 */
import type { AgencyNode, AgencyProgram } from "../types.js";
import { bodySlots } from "../utils/bodySlots.js";
import { MUTATING_OPERATORS } from "../types/binop.js";
import { createKeyword } from "../types/keyword.js";
import { handleBlockFor } from "../types/withModifier.js";
import { chainPieces, hasUnwrap } from "../types/access.js";
import { resultCheckCall } from "../lowering/patternLowering.js";
import {
  expressionSlots,
  isRegisteredExpressionKind,
  type ExpressionSlot,
} from "../utils/expressionSlots.js";

type Counter = { n: number };

type Extraction = { temps: AgencyNode[]; expr: any };

export const SKIP_TYPES = ["comment", "newLine"];

export function hoistCallsInProgram(program: AgencyProgram): AgencyProgram {
  // Only function and graphNode bodies. Module-level initializers are
  // excluded by construction: they run through the per-variable init
  // dependency graph (docs/dev/compiler/init-topsort.md), cannot pause, and a
  // synthesized variable would be invisible to the topsort.
  return {
    ...program,
    nodes: program.nodes.map((node) => {
      if (node.type === "function" || node.type === "graphNode") {
        return { ...node, body: hoistCallsInScope((node as any).body) } as AgencyNode;
      }
      return node;
    }),
  };
}

/** Rewrite one frame-owning scope's statements. Pass `counter` when
 *  recursing into a nested statement list of the SAME frame (loop and
 *  if bodies, finalize bodies, thread blocks); omit it at a frame
 *  boundary (function, node, lifted block, fork branch) so numbering
 *  restarts against that frame's own flat locals. */
export function hoistCallsInScope(body: AgencyNode[], counter?: Counter): AgencyNode[] {
  const c = counter ?? { n: seedCounter(body) };
  const out: AgencyNode[] = [];
  for (const stmt of body) {
    if (!stmt || typeof stmt !== "object" || SKIP_TYPES.includes(stmt.type)) {
      out.push(stmt);
      continue;
    }
    out.push(...rewriteStatement(stmt, c));
  }
  return out;
}

/** Start numbering above any __hoist_N DECLARED in the scope's subtree
 *  by an earlier run of the pass, which makes the pass idempotent. Walks the
 *  tree for assignment declarations rather than regexing serialized
 *  JSON, so a string literal containing "__hoist_5" cannot bump the
 *  counter and the cost stays one linear visit per scope. */
function seedCounter(body: AgencyNode[]): number {
  let max = -1;
  const visit = (n: any): void => {
    if (!n || typeof n !== "object") return;
    if (Array.isArray(n)) {
      for (const item of n) visit(item);
      return;
    }
    if (n.type === "assignment" && typeof n.variableName === "string") {
      const m = n.variableName.match(/^__hoist_(\d+)$/);
      if (m) max = Math.max(max, Number(m[1]));
    }
    for (const key of Object.keys(n)) {
      if (key !== "loc") visit(n[key]);
    }
  };
  visit(body);
  return max + 1;
}

/** Statement kinds whose LAST slot is the statement value position:
 *  its outermost call (or call-bearing chain) is the statement tail and
 *  stays in place — hoisting the tail is pointless (it is the pending
 *  call itself) and node calls even throw in value position. */
const TAIL_VALUE_KINDS = ["assignment", "returnStatement", "matchYield"];

/** Expression kinds that stay in place as the value of one of those
 *  statements. A `catch` there keeps the call on its left in place too. */
const TAIL_EXPRESSION_KINDS = [
  "functionCall",
  "valueAccess",
  "castExpression",
  "interruptStatement",
  "tryExpression",
];

/** The statement kinds extraction applies to — the pre-slots dispatch
 *  set, kept exactly for behavior identity. */
export const EXTRACTED_STATEMENT_KINDS = [
  "assignment",
  "returnStatement",
  "matchYield",
  "gotoStatement",
  "ifElse",
  "forLoop",
  "matchBlock",
  "messageThread",
];

/** Statement kinds with a dedicated case in rewriteStatement. Kept in
 *  sync with the switch by hand; the statement-position corpus test
 *  (expressionSlots.test.ts) is what makes a kind missing from every
 *  list here fail by name. */
export const STATEMENT_CASE_KINDS = [
  "functionCall",
  "interruptStatement",
  "whileLoop",
  "valueAccess",
  "withModifier",
  "staticStatement",
  "binOpExpression",
];

/** Statement kinds whose own expression positions the pass lifts from:
 *  the slot-driven kinds, plus the four with a dedicated extracting case.
 *  Read by hoistPositions.ts, which models where the pass can lift. */
export const EXTRACTING_STATEMENT_KINDS: readonly string[] = [
  ...EXTRACTED_STATEMENT_KINDS,
  "functionCall",
  "interruptStatement",
  "whileLoop",
  "binOpExpression",
];

/** Statement kinds the pass deliberately does NOT extract from. Each
 *  entry is a recorded ruling, not an oversight — a new statement kind
 *  is absent from every list and fails the corpus test by name, which
 *  is the statement-side half of the anti-drift guarantee (the
 *  expression side is type-checked against EXPRESSION_NODE_TYPES). */
export const NON_EXTRACTED_STATEMENT_KINDS = [
  // A bare cast statement. The body parser reads `x as T` at statement
  // position as bare names, exactly as it does `x is T`, so this kind
  // reaches the pass only from a hand-built tree. Ruled like a bare
  // expression statement: its own step, nothing extracted from it.
  "castExpression",
  // break / continue: no expression positions.
  "keyword",
  // Statement containers with no extraction applied at the container
  // itself; their bodies still recurse via bodySlots (handler bodies
  // excluded there — see recurseSlots).
  "handleBlock",
  "finalizeBlock",
  // parallel/seq are gone before this pass runs: desugarParallelBlocks
  // turns a parallel block into a fork call (whose arms then hoist as
  // block arguments) and inlines a seq block. Recorded so the corpus
  // test, which reads the parsed AST, has a ruling for both.
  "parallelBlock",
  "seqBlock",
  "skill",
  // Inert trivia (block comments reach rewriteStatement; line comments
  // and newlines are skipped earlier via SKIP_TYPES).
  "multiLineComment",
];

// eslint-disable-next-line max-lines-per-function -- ordered policy cases over the slot iteration; splitting would scatter the dispatch
function rewriteStatement(stmt: any, counter: Counter): AgencyNode[] {
  switch (stmt.type) {
    case "functionCall":
    case "interruptStatement": {
      // A bare call statement: the call itself is the tail; its
      // argument slots (and block body, via the bodySlots recursion
      // inside walk) still hoist.
      const walked = walk(stmt, counter, false);
      return [...walked.temps, walked.expr];
    }
    case "whileLoop": {
      // The one perIteration position with a restructure strategy —
      // keyed on the STATEMENT KIND, not the mode: the mode only says
      // "cannot hoist before the owner". Why this position matters
      // most: Runner.whileLoop awaits the condition BEFORE the
      // completed-iteration skip, so pre-pass a condition call re-ran
      // once per completed iteration on resume.
      const [conditionSlot] = expressionSlots(stmt);
      const cond = walk(conditionSlot.expr, counter, true);
      if (cond.temps.length === 0) {
        return [recurseSlots(stmt, counter)];
      }
      // while (COND) { BODY } becomes
      //   while (true) { <temps>; if (COND') { BODY' } else { break } }
      // No synthesized negation on purpose: the parser cannot produce
      // `!(<comparison>)`, and a hand-rolled unary emission prints
      // `(!h) < 5` silently. `continue` still lands on the re-check.
      const loc = conditionSlot.expr.loc ?? stmt.loc;
      const innerBody = hoistCallsInScope(stmt.body, counter);
      const gate: any = {
        type: "ifElse",
        condition: cond.expr,
        thenBody: innerBody,
        elseBody: [{ ...createKeyword("break"), loc }],
        loc,
      };
      return [
        {
          ...stmt,
          condition: { type: "boolean", value: true, loc },
          body: [...cond.temps, gate],
        },
      ];
    }
    case "valueAccess": {
      // A bare chain statement, such as `result.push(transform(item))` or
      // one holding the `?` operator. The chain is the statement tail, so
      // it stays where it is, and the calls in its arguments become temps.
      // Each temp gets the post-call guard, so an argument that paused or
      // was aborted stops the scope before the method runs.
      const walked = walk(stmt, counter, false);
      return [...walked.temps, walked.expr];
    }
    case "withModifier": {
      // The statement under `with` is lowered like any other. A `with`
      // holds one statement, so more than one become a `handle` block with
      // the same builtin handler: every temp stays covered by the handler
      // the author wrote. In a runner scope `with approve` already compiles
      // to the same runner.handle a block does.
      const lowered = rewriteStatement(stmt.statement, counter);
      if (lowered.length === 1) {
        return [{ ...stmt, statement: lowered[0] }];
      }
      return [handleBlockFor(stmt, lowered)];
    }
    case "binOpExpression":
      return rewriteOperatorStatement(stmt, counter);
    case "staticStatement":
      // Fully opaque; `static` belongs to init-topsort.
      return [stmt];
    default: {
      // Slot iteration for the statement kinds the pass extracts from;
      // a bare expression statement such as a naked string is recursed
      // for bodies but never extracted.
      if (!EXTRACTED_STATEMENT_KINDS.includes(stmt.type)) {
        return [recurseSlots(stmt, counter)];
      }
      // Hoist from every unconditionally-evaluated position, in
      // evaluation order, then recurse statement bodies via bodySlots.
      const slots = expressionSlots(stmt);
      const temps: AgencyNode[] = [];
      let out: any = stmt;
      slots.forEach((slot: ExpressionSlot, i: number) => {
        if (slot.mode === "conditional" || slot.mode === "opaque") return;
        if (slot.mode === "perIteration") {
          // whileLoop is handled above; any other carrier appearing
          // here means a construct this pass has no restructure
          // strategy for — fail by name rather than mis-apply the
          // while rewrite. (Comprehension slots never reach the pass:
          // parse-time desugar. This throw is dead by construction
          // today and stays honest if that ever changes.)
          throw new Error(
            `hoistCalls: no restructure strategy for a perIteration ` +
              `slot on "${stmt.type}" — see expressionSlots.ts`,
          );
        }
        // interruptStatement: a `return interrupt` must stay a return of the
        // interrupt itself, which carries on when approved
        // (docs/dev/language/interrupt-as-value.md).
        // A pipe that is the value of an assignment stays there too: that is
        // the one place the builder gives each stage a step (see walkPipe).
        const isTail =
          TAIL_VALUE_KINDS.includes(stmt.type) &&
          i === slots.length - 1 &&
          (slot.expr as any).type !== undefined &&
          (TAIL_EXPRESSION_KINDS.includes((slot.expr as any).type) ||
            isCatch(slot.expr) ||
            (stmt.type === "assignment" && isPipe(slot.expr)));
        const walked = walk(slot.expr, counter, !isTail);
        temps.push(...walked.temps);
        out = slot.write(out, walked.expr);
      });
      return [...temps, recurseSlots(out, counter)];
    }
  }
}

/** Recurse into a statement's nested statement bodies via bodySlots —
 *  the drift-proof enumeration of which fields hold statements. Slot
 *  policy:
 *  - handleBlock's inline handler function: skipped. A handler never
 *    pauses (the runtime refuses it, #616), so no replay can re-run a
 *    call there, and handlers are safety infrastructure this pass has no
 *    license to restructure. The function compiles as a block
 *    (handlerDesugar.ts, which runs after this pass).
 *  - lifted-block slots (a functionCall's block argument, standalone
 *    blockArgument): a NEW frame-owning scope — fresh counter, and
 *    temps land inside the block body, never the enclosing one.
 *  - everything else (if/loop/match/finalize/thread bodies): same
 *    frame, same counter.
 */
function recurseSlots(stmt: any, counter: Counter): AgencyNode {
  let out: AgencyNode = stmt;
  for (const slot of bodySlots(out)) {
    if (stmt.type === "handleBlock" && slot.retargetsReturn) {
      continue;
    }
    const ownFrame = slot.blockAncestor !== undefined || stmt.type === "blockArgument";
    const newBody = ownFrame ? hoistCallsInScope(slot.body) : hoistCallsInScope(slot.body, counter);
    out = slot.write(out, newBody);
  }
  return out;
}

/** Walk every slot of `node`, folding the results back in. `hoistChild`
 *  says whether the expression in a slot may itself become a temp. */
function walkSlots(
  node: any,
  counter: Counter,
  hoistChild: (slot: ExpressionSlot) => boolean,
): Extraction {
  return expressionSlots(node).reduce<Extraction>(
    (soFar, slot) => {
      const inner = walk(slot.expr, counter, hoistChild(slot));
      return { temps: [...soFar.temps, ...inner.temps], expr: slot.write(soFar.expr, inner.expr) };
    },
    { temps: [], expr: node },
  );
}

/** The expression walker. Returns fresh nodes; never mutates.
 *  `hoistSelf` is true everywhere except the single statement-tail
 *  node, which the statement dispatcher withholds. Structure comes from
 *  expressionSlots; the policy that stays HERE: which nodes become
 *  temps (calls, interrupts, checked casts, and access chains that still
 *  contain a method call), and the chain unit-hoist decision. */
function walk(node: any, counter: Counter, hoistSelf: boolean): Extraction {
  if (!node || typeof node !== "object") return { temps: [], expr: node };

  if (node.type === "functionCall" || node.type === "interruptStatement") {
    const walked = walkSlots(node, counter, () => true);
    const temps = walked.temps;
    let call: any = walked.expr;
    if (node.block) {
      // The block body is a new frame-owning scope; its temps stay
      // inside it.
      call = {
        ...call,
        block: { ...node.block, body: hoistCallsInScope(node.block.body) },
      };
    }
    if (!hoistSelf) {
      return { temps, expr: call };
    }
    return { temps, expr: makeTemp(call, temps, counter) };
  }

  if (node.type === "valueAccess") {
    if (hasUnwrap(node)) {
      return lowerUnwraps(node, counter, hoistSelf);
    }
    return walkChain(node, counter, hoistSelf);
  }

  if (node.type === "tryExpression") {
    return walkTry(node, counter, hoistSelf);
  }

  if (isLoweredOperator(node)) {
    return lowerOperator(node, counter);
  }

  if (isCatch(node)) {
    // The fallback holds no call, so only the left side has work to do.
    const left = walk(node.left, counter, hoistSelf);
    return { temps: left.temps, expr: { ...node, left: left.expr } };
  }

  if (isPipe(node)) {
    return walkPipe(node, counter, hoistSelf);
  }

  if (node.type === "castExpression" && node.checked) {
    // A checked cast can run validators that pause, so it is lifted like a call.
    const inner = walkSlots(node, counter, () => true);
    if (!hoistSelf) {
      return inner;
    }
    return { temps: inner.temps, expr: makeTemp(inner.expr, inner.temps, counter) };
  }

  // Statement-bearing constructs in EXPRESSION position (a thread block
  // as an assignment value is the live case). Their bodies recurse as
  // statement lists per the seam rule in expressionSlots.ts /
  // bodySlots.ts — walking them as expressions would hoist inner calls
  // OUT of the construct. After functionCall (which owns its
  // block-argument slot above).
  if (bodySlots(node).length > 0) {
    return { temps: [], expr: recurseSlots(node, counter) };
  }

  // An unregistered kind must fail by name, not fall into a silent
  // generic walk — that walk is how three drift holes stayed hidden in
  // one week. The completeness test guarantees this never fires for
  // known kinds; in production it can only fire for a genuinely new,
  // unregistered node kind, which is exactly when loud is right.
  if (!isRegisteredExpressionKind(node.type)) {
    throw new Error(
      `hoistCalls: unregistered expression kind "${node.type}" — ` +
        `register it in expressionSlots.ts`,
    );
  }

  // Everything else: slot iteration. Hoist from unconditionally-
  // evaluated positions; conditional and opaque positions are skipped.
  // A conditional position that holds a call never gets here: the
  // operator was lowered above.
  const temps: AgencyNode[] = [];
  let expr: any = node;
  for (const slot of expressionSlots(node)) {
    if (slot.mode === "conditional" || slot.mode === "opaque") continue;
    if (slot.mode === "perIteration") {
      // Mirrors the statement dispatcher: a perIteration slot with no
      // restructure strategy fails by name. Dead by construction today
      // (comprehensions desugar at parse time), same as there.
      throw new Error(
        `hoistCalls: no restructure strategy for a perIteration ` +
          `slot on "${node.type}" — see expressionSlots.ts`,
      );
    }
    const inner = walk(slot.expr, counter, true);
    temps.push(...inner.temps);
    if (inner.expr !== slot.expr) expr = slot.write(expr, inner.expr);
  }
  return { temps, expr };
}

/** An operator as a statement of its own: `ready && send()`, or
 *  `total += count()`, which parses as an operator too. In the first, nobody
 *  reads the value, so a reference to a temp that holds it is dropped. In the
 *  second, `count()` is the statement tail and stays in place. */
function rewriteOperatorStatement(stmt: any, counter: Counter): AgencyNode[] {
  if (MUTATING_OPERATORS.includes(stmt.operator)) {
    const value = expressionSlots(stmt).find((slot) => slot.mode === "once");
    if (!value) {
      return [stmt];
    }
    const walked = walk(value.expr, counter, false);
    return [...walked.temps, value.write(stmt, walked.expr)];
  }
  const { temps, expr } = walk(stmt, counter, true);
  return isTempReference(expr) ? temps : [...temps, expr];
}

function isTempReference(node: any): boolean {
  return node?.type === "variableName" && /^__hoist_\d+$/.test(node.value);
}

/** Operators whose right side runs only when the left side leaves it to. */
const CONDITIONAL_OPERATORS = ["&&", "||", "??", "catch"];

function isCatch(node: any): boolean {
  return node?.type === "binOpExpression" && node.operator === "catch";
}

/** Whether `lowerOperator` applies. An operator with no call on its right
 *  stays an expression. */
function isLoweredOperator(node: any): boolean {
  return (
    node?.type === "binOpExpression" &&
    CONDITIONAL_OPERATORS.includes(node.operator) &&
    holdsCall(node.right)
  );
}

/** Whether something in `node` can pause or return early, so that it needs a
 *  statement of its own. */
function holdsCall(node: any): boolean {
  if (!node || typeof node !== "object") {
    return false;
  }
  if (["functionCall", "interruptStatement", "tryExpression"].includes(node.type)) {
    return true;
  }
  if (node.type === "castExpression" && node.checked) {
    return true;
  }
  if (node.type === "valueAccess" && (hasUnwrap(node) || callsInChain(node))) {
    return true;
  }
  if (isPipe(node) || bodySlots(node).length > 0) {
    return true;
  }
  return expressionSlots(node).some((slot) => holdsCall(slot.expr));
}

/** Turn an operator with a call on its right into statements, so that the
 *  call gets a statement of its own and still runs only when it should:
 *
 *    const r = ready && load() && confirmDelete()
 *
 *    let __hoist_0 = ready
 *    if (__hoist_0) { __hoist_0 = load() }
 *    if (__hoist_0) { __hoist_0 = confirmDelete() }
 *    const r = __hoist_0
 *
 *  `a || f()` runs `f` in the `else`, and `a ?? f()` when the temp is null.
 *  For `catch`, see `lowerFallback`. */
function lowerOperator(node: any, counter: Counter): Extraction {
  const name = `__hoist_${counter.n++}`;
  const temps = storeInTemp(name, node, { declKind: "let" }, counter);
  return { temps, expr: { type: "variableName", value: name, loc: operatorLoc(node) } };
}

type Declaration = { declKind?: "let" };

/** The statements that work out `expr` and put it in the temp `name`. A chain
 *  of operators works in one temp from its first operand to its last. */
function storeInTemp(
  name: string,
  expr: any,
  declaration: Declaration,
  counter: Counter,
): AgencyNode[] {
  const loc = operatorLoc(expr);
  if (!isLoweredOperator(expr)) {
    const store = { type: "assignment", ...declaration, variableName: name, value: expr, loc };
    return rewriteStatement(store, counter);
  }
  const ref = { type: "variableName", value: name, loc };
  const left = storeInTemp(name, expr.left, declaration, counter);
  if (expr.operator === "catch") {
    return [...left, ...lowerFallback(ref, expr, counter)];
  }
  const right = storeInTemp(name, expr.right, {}, counter);
  const branches: Record<string, any> = {
    "&&": { condition: ref, thenBody: right },
    "||": { condition: ref, thenBody: [], elseBody: right },
    "??": {
      condition: {
        type: "binOpExpression",
        operator: "==",
        left: ref,
        right: { type: "null", loc },
        loc,
      },
      thenBody: right,
    },
  };
  return [...left, { type: "ifElse", ...branches[expr.operator], loc } as AgencyNode];
}

/** The fallback of `load() catch ask()`, with `load()` already in the temp:
 *
 *    const __hoist_1 = isFailure(__hoist_0)
 *    if (__hoist_1) { __hoist_0 = ask() } else { __hoist_0 = __hoist_0 catch null }
 *
 *  The `catch` in the `else` never falls back. It takes the value out of a
 *  success and leaves anything that is not a `Result` as it is. */
function lowerFallback(ref: any, node: any, counter: Counter): AgencyNode[] {
  const loc = ref.loc;
  const temps: AgencyNode[] = [];
  const failed = makeTemp(resultCheckCall("failure", ref, loc), temps, counter);
  const unwrapped = {
    type: "binOpExpression",
    operator: "catch",
    left: ref,
    right: { type: "null", loc },
    loc,
  };
  return [
    ...temps,
    {
      type: "ifElse",
      condition: failed,
      thenBody: storeInTemp(ref.value, node.right, {}, counter),
      elseBody: storeInTemp(ref.value, unwrapped, {}, counter),
      loc,
    } as unknown as AgencyNode,
  ];
}

/** An operator node can lack a position of its own. One of its sides has one,
 *  and a statement needs one for diagnostics, the source map, and the
 *  debugger. */
function operatorLoc(node: any): any {
  if (node.loc || node.type !== "binOpExpression") {
    return node.loc;
  }
  return operatorLoc(node.left) ?? operatorLoc(node.right);
}

/** A `try` operand. The tried call stays where it is, and the calls in its
 *  arguments become temps, each one a `try` of its own that is marked as an
 *  argument:
 *
 *    const r = try outer(same(text))
 *
 *    const __hoist_0 = try same(text)        // isArgument
 *    const r = try outer(__hoist_0.value)    // argumentTemps: [__hoist_0]
 *
 *  The runtime wraps what an argument temp holds: `{ thrown: false, value }`,
 *  or `{ thrown: true, failure }` when the call threw. The tried call, and
 *  every later argument, is handed the earlier temps and does not run when
 *  one of them threw, so the failure is the one the original `try` would
 *  have produced. See docs/dev/compiler/hoist-calls.md.
 *
 *  An operand that holds a nested interrupt, a checked cast, or a `?` is left
 *  whole.
 *
 *  A `try` that is not the statement tail becomes a temp, as a call does. */
function walkTry(node: any, counter: Counter, hoistSelf: boolean): Extraction {
  const { temps, expr } = liftTriedArguments(node, counter);
  if (!hoistSelf) {
    return { temps, expr };
  }
  return { temps, expr: makeTemp(expr, temps, counter) };
}

function liftTriedArguments(node: any, counter: Counter): Extraction {
  // Number the temps on a copy of the counter, and keep the numbers only
  // when the operand is rewritten.
  const trial: Counter = { n: counter.n };
  const operand = walk(node.call, trial, false);
  if (operand.temps.length === 0 || !operand.temps.every(canRunInsideTry)) {
    return { temps: [], expr: node };
  }
  counter.n = trial.n;
  const names = declaredTemps(operand.temps);
  const tried = {
    ...node,
    call: readArgumentValues(operand.expr, names),
    argumentTemps: argumentRefs(names, node.loc),
  };
  return { temps: runInsideTry(operand.temps, []), expr: tried };
}

/** Whether a lifted statement can become part of the `try`. A `?` lowers to a
 *  `return`, which cannot. */
function canRunInsideTry(statement: any): boolean {
  if (statement.type === "ifElse") {
    return [...statement.thenBody, ...(statement.elseBody ?? [])].every(canRunInsideTry);
  }
  const { type, value } = statement;
  const isCheckedCast = value?.type === "castExpression" && value.checked;
  return type === "assignment" && value.type !== "interruptStatement" && !isCheckedCast;
}

function declaredTemps(statements: any[]): string[] {
  return statements
    .filter((statement) => statement.type === "assignment" && statement.declKind)
    .map((statement) => statement.variableName);
}

/** Rewrite the statements lifted out of a tried call so that each value is
 *  worked out by a `try` marked as an argument. `earlier` names the temps that
 *  are already set. The `if` of a lowered operator keeps its shape:
 *
 *    const r = try send(ready && load())
 *
 *    let __hoist_0 = try ready                                 // isArgument
 *    if (__hoist_0.value) { __hoist_0 = try load() }           // isArgument
 *    const r = try send(__hoist_0.value)
 *
 *  A temp whose call threw has no `.value`. Whichever branch that picks, the
 *  `try` in it is handed the temp, does not run, and passes the failure on. */
function runInsideTry(statements: any[], earlier: string[]): AgencyNode[] {
  return statements.map((statement, index) => {
    const names = [...earlier, ...declaredTemps(statements.slice(0, index))];
    if (statement.type === "ifElse") {
      return {
        ...statement,
        condition: readArgumentValues(statement.condition, names),
        thenBody: runInsideTry(statement.thenBody, names),
        elseBody: statement.elseBody && runInsideTry(statement.elseBody, names),
      };
    }
    return {
      ...statement,
      value: {
        type: "tryExpression",
        call: readArgumentValues(statement.value, names),
        isArgument: true,
        argumentTemps: argumentRefs(names, statement.loc),
        loc: statement.loc,
      },
    };
  });
}

function argumentRefs(names: string[], loc: any): AgencyNode[] {
  return names.map((name) => ({ type: "variableName", value: name, loc }) as AgencyNode);
}

/** Replace each reference to one of the temps in `names` with a read of
 *  its `.value`, because the runtime wraps what an argument temp holds.
 *  The recursion follows expressionSlots, so it never enters a block body,
 *  where a temp of the same name belongs to the block's own frame. */
function readArgumentValues(node: any, names: string[]): any {
  if (!node || typeof node !== "object") {
    return node;
  }
  if (node.type === "variableName" && names.includes(node.value)) {
    return {
      type: "valueAccess",
      base: node,
      chain: [{ kind: "property", name: "value" }],
      loc: node.loc,
    };
  }
  const read = expressionSlots(node).reduce<any>(
    (owner, slot) => slot.write(owner, readArgumentValues(slot.expr, names)),
    node,
  );
  if (!read.argumentTemps) {
    return read;
  }
  // A `try` in an argument of a `try`. Its temps are wrapped once by each.
  return {
    ...read,
    argumentTemps: read.argumentTemps.map((temp: any) => readArgumentValues(temp, names)),
  };
}

/** The chain rule: the base and every argument/index/bound hoist; chain
 *  METHOD calls stay attached (their slot expr is the whole functionCall,
 *  walked args-only), and a chain that still contains one hoists as a
 *  UNIT — splitting a chain mid-way would mean rebuilding it across
 *  statements. A pause inside a later segment re-running an earlier
 *  method call is the documented residual (tripwire). `asks[0]()` calls the
 *  value the chain has reached, and is such a call too. */
function walkChain(node: any, counter: Counter, hoistSelf: boolean): Extraction {
  const methodCalls = (node.chain ?? [])
    .filter((en: any) => en?.kind === "methodCall" && en.functionCall)
    .map((en: any) => en.functionCall);
  const { temps, expr: out } = walkSlots(node, counter, (slot) => !methodCalls.includes(slot.expr));
  if (!hoistSelf || !callsInChain(node)) return { temps, expr: out };
  return { temps, expr: makeTemp(out, temps, counter) };
}

function callsInChain(node: any): boolean {
  return (node.chain ?? []).some((entry: any) => ["methodCall", "call"].includes(entry?.kind));
}

/** The `?` operator. Each piece of the chain before a `?` becomes its own
 *  temp, followed by a guard that returns the temp when it is a failure, and
 *  the chain continues from the temp's `.value`:
 *
 *    const x = a()?.b()?
 *
 *    const __hoist_0 = a()
 *    const __hoist_1 = isFailure(__hoist_0)
 *    if (__hoist_1) { return __hoist_0 }
 *    const __hoist_2 = __hoist_0.value.b()
 *    const __hoist_3 = isFailure(__hoist_2)
 *    if (__hoist_3) { return __hoist_2 }
 *    const x = __hoist_2.value
 *
 *  That is what a hand-written `if (r is failure) { return r }` lowers to,
 *  so a resume meets a shape it already knows. The split happens whether or
 *  not the chain is a statement tail; only the trailing piece after the last
 *  `?` follows the ordinary chain rule. See docs/dev/language/unwrap-operator.md. */
function lowerUnwraps(node: any, counter: Counter, hoistSelf: boolean): Extraction {
  const loc = node.loc;
  const temps: AgencyNode[] = [];
  const base = walk(node.base, counter, false);
  temps.push(...base.temps);
  const { pieces, trailing } = chainPieces(node.chain);
  // The chain so far: a base and the elements after it. After an unwrap the
  // base is the temp and the elements start with `.value`, so the next piece
  // prints as one flat chain, `__hoist_0.value.b()`, not a nested access.
  let currentBase: any = base.expr;
  let prefix: any[] = [];
  const chainSoFar = (elements: any[]): any =>
    elements.length === 0
      ? currentBase
      : { type: "valueAccess", base: currentBase, chain: elements, loc };
  for (const piece of pieces) {
    let unit: any = chainSoFar([...prefix, ...piece]);
    if (unit.type === "valueAccess") {
      const walked = walkChain(unit, counter, false);
      temps.push(...walked.temps);
      unit = walked.expr;
    }
    // The base of a chain carries no loc of its own; the chain's loc keeps
    // the debugger and source map on the line that wrote the `?`.
    const ref = makeTemp({ ...unit, loc: unit.loc ?? loc }, temps, counter);
    const flag = makeTemp(resultCheckCall("failure", ref, loc), temps, counter);
    temps.push({
      type: "ifElse",
      condition: flag,
      thenBody: [{ type: "returnStatement", value: ref, loc }],
      loc,
    } as unknown as AgencyNode);
    currentBase = ref;
    prefix = [{ kind: "property", name: "value" }];
  }
  const tail = walkChain(chainSoFar([...prefix, ...trailing]), counter, hoistSelf);
  temps.push(...tail.temps);
  return { temps, expr: tail.expr };
}

function isPipe(node: any): boolean {
  return node?.type === "binOpExpression" && node.operator === "|>";
}

/** A pipe chain, `a |> f |> g`.
 *
 *  The builder gives each stage a step of its own only when the chain is
 *  the value of an assignment (PipeChainEmitter). Anywhere else the stages
 *  run in one step, so a pause in `g` would run `f` again on the resume,
 *  and the runtime refuses such a pause. So a chain that is returned, or
 *  passed as an argument, becomes a temp:
 *
 *    return a |> f |> g
 *
 *  becomes
 *
 *    const __hoist_0 = a |> f |> g
 *    return __hoist_0
 *
 *  The input on the far left is lifted as before, and the stages stay
 *  opaque. A pipe on the left of a pipe is part of the same chain, so it
 *  is not lifted by itself. */
function walkPipe(node: any, counter: Counter, hoistSelf: boolean): Extraction {
  const left = walk(node.left, counter, !isPipe(node.left));
  const chain = left.expr === node.left ? node : { ...node, left: left.expr };
  if (!hoistSelf) {
    return { temps: left.temps, expr: chain };
  }
  return { temps: left.temps, expr: makeTemp(chain, left.temps, counter) };
}

/** Emit `const __hoist_N = <call>` into temps and return the reference
 *  that replaces the call. loc is copied from the hoisted expression so
 *  diagnostics, the source map, and the debugger keep pointing at the
 *  original line (SourceMap.record drops loc-less entries). */
function makeTemp(call: any, temps: AgencyNode[], counter: Counter): any {
  const name = `__hoist_${counter.n++}`;
  temps.push({
    type: "assignment",
    declKind: "const",
    variableName: name,
    value: call,
    loc: call.loc,
  } as unknown as AgencyNode);
  return { type: "variableName", value: name, loc: call.loc };
}
