import type {
  AgencyArray,
  AgencyNode,
  AgencyObject,
  Expression,
  NamedArgument,
  SplatExpression,
  VariableNameLiteral,
} from "../../types.js";
import type { AccessChainElement, ValueAccess } from "../../types/access.js";
import type { BinOpExpression } from "../../types/binop.js";
import type { TsNode } from "../../ir/tsIR.js";
import { ts } from "../../ir/builders.js";
import type { AssignmentTarget } from "./assignmentEmitter.js";

/**
 * The generated code that makes tags follow copies
 * (lib/runtime/state/shadowMetadata.ts).
 *
 *     const copy = first
 *
 * compiles to the assignment and two more lines:
 *
 *     const __copyTags = __shadow.on ? __tagsAt(__stack.locals, "first") : undefined;
 *     __stack.locals.copy = __stack.locals.first;
 *     if (__shadow.on) __setTagsAt(__stack.locals, "copy", __copyTags);
 *
 * Every copy follows one rule: get the value and its tags, then store both.
 *
 * Everything here is decided from the Agency syntax tree: what kind of
 * expression the value is says whether it has tags and where they are. The
 * generated TypeScript is never read back to find that out.
 *
 * A tag follows a value only where the value is moved unchanged: a
 * variable, a field, an item, or a choice between those (`a ?? b`).
 * Anything computed, such as `"Bearer ${key}"`, is a new value with no
 * tags, and an assignment of one clears the tags its target had.
 */

/** A location in generated code: the object that holds a value, and its key. */
export type TagLocation = { container: TsNode; key: TsNode };

/**
 * An expression compiled for a copy.
 *
 * - `get` is the lines that run first. They are there when the value comes
 *   from a call, which gives the value and its tags together:
 *   `const [__value, __valueTags] = await __callWithTags(…)`.
 * - `value` is the expression for the value.
 * - `tags` is the expression for its tags, or null when the value is new
 *   and can have none.
 */
export type CompiledValue = { get: TsNode[]; value: TsNode; tags: TsNode | null };

/** What ValueTags needs from the builder. */
export type ValueTagsDeps = {
  processNode: (node: AgencyNode) => TsNode;
  /** An expression compiled as a plain read, with no wrapper around it. */
  processAssignTarget: (node: Expression) => TsNode;
  /** Where a variable's value is held, or null when it is not on a frame
   *  or in a module's globals (a static, an import, a builtin). */
  variableLocation: (variable: VariableNameLiteral) => TagLocation | null;
  /** Where an assignment to a plain variable writes. */
  targetVariableLocation: (target: AssignmentTarget) => TagLocation | null;
  /** The assignment target `scope.name.chain`, as a plain read. */
  targetPrefix: (target: AssignmentTarget, chain: AccessChainElement[]) => TsNode;
};

/** The guard every emitted line starts with. */
const ON = ts.raw("__shadow.on");
const NO_TAGS = ts.id("undefined");

/** `__tagsAt(container, key)`. */
function tagsAt(location: TagLocation): TsNode {
  return ts.call(ts.id("__tagsAt"), [location.container, location.key]);
}

function isSpread(entry: AgencyObject["entries"][number]): entry is SplatExpression {
  return "type" in entry && entry.type === "splat";
}

/** The value, when it is a record or list literal. */
function asLiteral(node: AgencyNode): AgencyObject | AgencyArray | null {
  return node.type === "agencyObject" || node.type === "agencyArray" ? node : null;
}

export class ValueTags {
  constructor(private deps: ValueTagsDeps) {}

  /**
   * True when the expression can be written a second time at no cost and
   * with no effect: reading it twice is the same as reading it once. The
   * tags of `record.field` are read from `record`, so `record` is written
   * once for the value and once for the tags.
   *
   * Every kind of expression is listed, so a new kind has to be decided
   * here before the compiler builds.
   */
  isRepeatable(node: AgencyNode): boolean {
    switch (node.type) {
      case "variableName":
      case "number":
      case "unitLiteral":
      case "boolean":
      case "null":
        return true;
      case "string":
      case "multiLineString":
        return node.segments.every(
          (segment) => segment.type === "text" || this.isRepeatable(segment.expression),
        );
      case "valueAccess":
        return (
          this.isRepeatable(node.base) &&
          node.chain.every((element) => this.isRepeatableElement(element))
        );
      case "castExpression":
        // A checked cast validates its value, which is work to do once.
        return !node.checked && this.isRepeatable(node.expression);
      case "binOpExpression":
        return this.isRepeatableOperation(node);
      // A call, or something that builds a new value each time it runs.
      case "functionCall":
      case "agencyArray":
      case "agencyObject":
      case "decoratorCallField":
      case "tryExpression":
      case "newExpression":
      case "regex":
      case "schemaExpression":
      case "interruptStatement":
      case "hole":
      case "codeLiteral":
      case "splice":
      case "blockArgument":
      case "isExpression":
      case "typeTestExpression":
      case "matchBlock":
      case "comprehension":
        return false;
      default:
        // A statement, which is not a value.
        return false;
    }
  }

  private isRepeatableElement(element: AccessChainElement): boolean {
    switch (element.kind) {
      case "property":
        return true;
      case "index":
        return this.isRepeatable(element.index);
      case "slice":
      case "methodCall":
      case "call":
      case "unwrap":
        return false;
    }
  }

  private isRepeatableOperation(node: BinOpExpression): boolean {
    switch (node.operator) {
      case "+":
      case "-":
      case "*":
      case "/":
      case "%":
      case "**":
      case "==":
      case "===":
      case "!=":
      case "!==":
      case "<":
      case ">":
      case "<=":
      case ">=":
      case "&&":
      case "||":
      case "??":
      case "!":
      case "unary-":
      case "typeof":
      case "instanceof":
      case "in":
        return this.isRepeatable(node.left) && this.isRepeatable(node.right);
      // These assign, call, or build a value.
      case "+=":
      case "-=":
      case "*=":
      case "/=":
      case "??=":
      case "||=":
      case "&&=":
      case "++":
      case "--":
      case "void":
      case "=~":
      case "!~":
      case "|>":
      case "catch":
        return false;
    }
  }

  /**
   * Where the value of `node` is held, when `node` names a location: a
   * variable, `record.field` or `list[index]`. Null for anything else.
   */
  locationOf(node: AgencyNode): TagLocation | null {
    if (node.type === "variableName") {
      return this.deps.variableLocation(node);
    }
    if (node.type === "valueAccess") {
      return this.accessLocation(node);
    }
    return null;
  }

  private accessLocation(node: ValueAccess): TagLocation | null {
    if (node.chain.length === 0) {
      return this.locationOf(node.base);
    }
    if (!this.isRepeatable(node)) {
      return null;
    }
    const last = node.chain[node.chain.length - 1];
    const holder: ValueAccess = { ...node, chain: node.chain.slice(0, -1) };
    const container = this.deps.processAssignTarget(holder);
    return this.elementLocation(container, last);
  }

  /** The location `container.name` or `container[index]` names. */
  private elementLocation(container: TsNode, element: AccessChainElement): TagLocation | null {
    switch (element.kind) {
      case "property":
        return { container, key: ts.str(element.name) };
      case "index":
        return { container, key: this.deps.processNode(element.index) };
      case "slice":
      case "methodCall":
      case "call":
      case "unwrap":
        return null;
    }
  }

  /** Where an assignment writes: `x`, `record.field` or `list[index]`.
   *  Null for a slice, and for a target that is not on a frame. */
  targetLocation(target: AssignmentTarget): TagLocation | null {
    const chain = target.accessChain ?? [];
    if (chain.length === 0) {
      return this.deps.targetVariableLocation(target);
    }
    if (!chain.every((element) => this.isRepeatableElement(element))) {
      return null;
    }
    const container = this.deps.targetPrefix(target, chain.slice(0, -1));
    return this.elementLocation(container, chain[chain.length - 1]);
  }

  /**
   * An expression for the tags of the value `node` gives, or null when that
   * value is new and can have none.
   *
   * This covers the expressions whose tags can be read in place. A value
   * that comes from a call is compiled by the builder's `compileValue`,
   * because a call gives its value and tags together.
   */
  tagsOf(node: AgencyNode): TsNode | null {
    switch (node.type) {
      case "variableName":
      case "valueAccess": {
        const location = this.locationOf(node);
        return location === null ? null : tagsAt(location);
      }
      // `value as Type` is `value`: the cast exists only for the type
      // checker. A checked cast is hoisted into a statement of its own.
      case "castExpression":
        return node.checked ? null : this.tagsOf(node.expression);
      case "binOpExpression":
        return this.tagsOfOperation(node);
      // A value from a call. The builder's `compileValue` reads its tags
      // from the call when the value is copied by a statement. Anywhere
      // else, such as an argument of another call, it has none. Most calls
      // never reach those positions: the hoist pass gives each its own
      // statement first (docs/dev/compiler/hoist-calls.md).
      case "functionCall":
      case "tryExpression":
      case "interruptStatement":
      case "matchBlock":
        return null;
      // A new value, built where it is written.
      case "number":
      case "unitLiteral":
      case "boolean":
      case "null":
      case "string":
      case "multiLineString":
      case "agencyArray":
      case "agencyObject":
      case "decoratorCallField":
      case "newExpression":
      case "regex":
      case "schemaExpression":
      case "hole":
      case "codeLiteral":
      case "splice":
      case "blockArgument":
      case "isExpression":
      case "typeTestExpression":
      case "comprehension":
        return null;
      default:
        // A statement, which is not a value.
        return null;
    }
  }

  /** `a ?? b`, `a || b` and `a && b` give one of their operands unchanged,
   *  so the value has the tags of the operand that was taken. */
  private tagsOfOperation(node: BinOpExpression): TsNode | null {
    if (node.operator !== "??" && node.operator !== "||" && node.operator !== "&&") {
      return null;
    }
    const left = this.tagsOf(node.left);
    const right = this.tagsOf(node.right);
    // The test is written a second time, for the tags.
    if ((left === null && right === null) || !this.isRepeatable(node.left)) {
      return null;
    }
    const leftValue = this.deps.processNode(node.left);
    switch (node.operator) {
      case "??":
        return ts.ternary(
          ts.binOp(leftValue, "!=", ts.id("null")),
          left ?? NO_TAGS,
          right ?? NO_TAGS,
        );
      case "||":
        return ts.ternary(leftValue, left ?? NO_TAGS, right ?? NO_TAGS);
      case "&&":
        return ts.ternary(leftValue, right ?? NO_TAGS, left ?? NO_TAGS);
    }
  }

  /** An expression whose tags can be read in place, compiled for a copy. */
  inPlace(node: AgencyNode): CompiledValue {
    return { get: [], value: this.deps.processNode(node), tags: this.tagsOf(node) };
  }

  /**
   * The lines around `target = value` that store the value's tags with it:
   *
   *     const __copyTags = __shadow.on ? <tags> : undefined;   // before
   *     target = value;
   *     if (__shadow.on) __setTagsAt(<target>, __copyTags);     // after
   *
   * The tags are read before the assignment because the value can mention
   * the target: after `current = current.next`, `current.next` is a
   * different location.
   *
   * A value with no tags clears the tags the target had. `heldName` is the
   * name of the constant. The lines in `compiled.get` are not included:
   * the caller puts them first.
   */
  storeLines(
    location: TagLocation,
    compiled: CompiledValue,
    heldName: string,
  ): { before: TsNode[]; after: TsNode } {
    const write = (value: TsNode) =>
      ts.if(ON, ts.call(ts.id("__setTagsAt"), [location.container, location.key, value]));
    if (compiled.tags === null) {
      return { before: [], after: write(NO_TAGS) };
    }
    // A call gave the tags with the value, and `get` holds both already.
    if (compiled.get.length > 0) {
      return { before: [], after: write(compiled.tags) };
    }
    return {
      before: [ts.constDecl(heldName, ts.ternary(ON, compiled.tags, NO_TAGS))],
      after: write(ts.id(heldName)),
    };
  }

  /** A match arm's value leaving the match, with its tags. */
  guarded(tags: TsNode | null): TsNode | undefined {
    return tags === null ? undefined : ts.ternary(ON, tags, NO_TAGS);
  }

  /**
   * A compound assignment with its tags. `assignment` is the expression
   * that does the assigning.
   *
   * `total += price` computes a new value, so the tags at `total` are
   * cleared. `key ??= fallback` copies `fallback` when `key` is null, and
   * then takes its tags; otherwise `key` keeps its own.
   *
   * The runtime helper takes the test and the tags as arguments before the
   * assignment, so they are read before it runs.
   */
  compoundAssign(node: BinOpExpression, assignment: TsNode): TsNode {
    const location = this.locationOf(node.left);
    if (location === null) {
      return assignment;
    }
    const takesRight = this.takesRight(node);
    if (takesRight === null) {
      return ts.call(ts.id("__clearTagsOnAssign"), [location.container, location.key, assignment]);
    }
    const tags = this.tagsOf(node.right);
    return ts.call(ts.id("__copyTagsOnAssign"), [
      ts.binOp(ON, "&&", takesRight, { parenRight: true }),
      tags === null ? NO_TAGS : ts.ternary(ON, tags, NO_TAGS),
      location.container,
      location.key,
      assignment,
    ]);
  }

  /** For `target ??= value` and its kin: the test that says `value` is
   *  taken. Null for an operator that computes a new value. */
  private takesRight(node: BinOpExpression): TsNode | null {
    const read = this.deps.processAssignTarget(node.left);
    switch (node.operator) {
      case "??=":
        return ts.binOp(read, "==", ts.id("null"));
      case "||=":
        return ts.not(read);
      case "&&=":
        return ts.not(ts.not(read));
      default:
        return null;
    }
  }

  /**
   * A record or list literal, with the tags of the variables it was built
   * from put on its fields:
   *
   *     { Authorization: key }
   *
   * becomes
   *
   *     __literalTags({ Authorization: key }, __shadow.on ? (__made) => { … } : undefined)
   *
   * `plain` is the literal as the builder compiled it, with no wrapper on
   * the literals nested in it: this one wrapper tags their fields too. A
   * literal built from no variable is returned as it is.
   */
  literal(node: AgencyObject | AgencyArray, plain: TsNode): TsNode {
    return this.wrapped(plain, this.fieldLines(ts.id("__made"), node));
  }

  /**
   * A record the builder made from named values, such as the data of a
   * node call, which has one field per parameter. Each field gets the tags
   * of the value it was given, as a field of a record literal does.
   */
  record(plain: TsNode, fields: { name: string; value: Expression }[]): TsNode {
    const lines = fields.flatMap((field) =>
      this.valueLines(ts.id("__made"), ts.str(field.name), field.value),
    );
    return this.wrapped(plain, lines);
  }

  private wrapped(plain: TsNode, lines: TsNode[]): TsNode {
    if (lines.length === 0) {
      return plain;
    }
    const apply = ts.arrowFn([{ name: "__made" }], ts.statements(lines));
    return ts.call(ts.id("__literalTags"), [plain, ts.ternary(ON, apply, NO_TAGS)]);
  }

  /** The lines that tag the fields of the literal held in `made`. */
  private fieldLines(made: TsNode, node: AgencyObject | AgencyArray): TsNode[] {
    return node.type === "agencyObject" ? this.recordLines(made, node) : this.listLines(made, node);
  }

  private recordLines(made: TsNode, node: AgencyObject): TsNode[] {
    return node.entries.flatMap((entry) => {
      if (isSpread(entry)) {
        return this.spreadLines(made, entry);
      }
      if (entry.computedKey !== undefined) {
        return this.isRepeatable(entry.computedKey)
          ? this.valueLines(made, this.deps.processNode(entry.computedKey), entry.value)
          : [];
      }
      return this.valueLines(made, ts.str(entry.key), entry.value);
    });
  }

  private listLines(made: TsNode, node: AgencyArray): TsNode[] {
    const lines: TsNode[] = [];
    for (const [index, item] of node.items.entries()) {
      if (item.type === "splat") {
        // What follows a spread has an index only the run knows, so tags
        // stop being followed here. See "Limits" in the dev doc.
        lines.push(...this.spreadLines(made, item, index));
        break;
      }
      lines.push(...this.valueLines(made, ts.num(index), item));
    }
    return lines;
  }

  /** `...source`: the fields of `source` keep their tags in the literal. */
  private spreadLines(made: TsNode, spread: SplatExpression, startIndex?: number): TsNode[] {
    if (!this.isRepeatable(spread.value)) {
      return [];
    }
    const source = this.deps.processNode(spread.value);
    const args = startIndex === undefined ? [made, source] : [made, source, ts.num(startIndex)];
    return [ts.call(ts.id("__copyFieldTags"), args)];
  }

  private valueLines(made: TsNode, key: TsNode, value: Expression): TsNode[] {
    const nested = asLiteral(value);
    if (nested !== null) {
      return this.fieldLines(ts.index(made, key), nested);
    }
    const tags = this.tagsOf(value);
    return tags === null ? [] : [ts.call(ts.id("__setTagsAt"), [made, key, tags])];
  }

  /**
   * The `tags` field of a call's descriptor for these arguments, or null
   * when no argument can have a tag.
   *
   *     send(key, ...rest)
   *
   * The arguments before a spread keep their tags. What a spread adds, and
   * everything after it, has a position only the run knows, so those
   * arguments go without.
   */
  callTags(args: (Expression | SplatExpression | NamedArgument)[]): TsNode | null {
    const entries: Record<string, TsNode> = {};
    const positional: (TsNode | null)[] = [];
    const named: Record<string, TsNode> = {};
    let pastSpread = false;
    for (const arg of args) {
      if (arg.type === "namedArgument") {
        const tags = this.tagsOf(arg.value);
        if (tags !== null) {
          named[arg.name] = tags;
        }
      } else if (arg.type === "splat") {
        pastSpread = true;
      } else if (!pastSpread) {
        positional.push(this.tagsOf(arg));
      }
    }
    if (positional.some((tags) => tags !== null)) {
      entries.args = ts.arr(positional.map((tags) => tags ?? NO_TAGS));
    }
    if (Object.keys(named).length > 0) {
      entries.named = ts.obj(named);
    }
    if (Object.keys(entries).length === 0) {
      return null;
    }
    return ts.ternary(ON, ts.obj(entries), NO_TAGS);
  }

  /**
   * `success(value)`: the Result's `value` field holds `value` unchanged,
   * so it gets the tags of `value`.
   */
  success(call: TsNode, value: Expression | undefined): TsNode {
    const tags = value === undefined ? null : this.tagsOf(value);
    if (tags === null) {
      return call;
    }
    const apply = ts.arrowFn(
      [{ name: "__made" }],
      ts.statements([ts.call(ts.id("__setTagsAt"), [ts.id("__made"), ts.str("value"), tags])]),
    );
    return ts.call(ts.id("__literalTags"), [call, ts.ternary(ON, apply, NO_TAGS)]);
  }

  /** The line before a `return value` that hands the tags of `value` to
   *  the call this body is the body of (`CallRecord.returnTags`). */
  returnLine(tags: TsNode): TsNode {
    return ts.if(ON, ts.call(ts.id("__returnTags"), [ts.raw("__run.callRecord"), tags]));
  }
}
