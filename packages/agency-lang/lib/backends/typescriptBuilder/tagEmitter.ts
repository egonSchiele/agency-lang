import type {
  TsCall,
  TsIdentifier,
  TsNode,
  TsObjectEntry,
  TsObjectLiteral,
  TsPropertyAccess,
  TsScopedVar,
} from "../../ir/tsIR.js";
import { printTs } from "../../ir/prettyPrint.js";
import { ts } from "../../ir/builders.js";

/**
 * The generated code that makes tags follow copies
 * (lib/runtime/state/shadowMetadata.ts).
 *
 *     const copy = first
 *
 * compiles to the assignment and one more line:
 *
 *     __stack.locals.copy = __stack.locals.first;
 *     if (__shadow.on) __setTagsAt(__stack.locals, "copy", __tagsAt(__stack.locals, "first"));
 *
 * Everything here reads the TypeScript the builder already made for an
 * expression, so a variable is resolved to its frame once, by the builder,
 * and never a second time here.
 *
 * A tag follows a value only where the value is moved unchanged: a
 * variable, a field, an item, or a choice between those (`a ?? b`,
 * `c ? a : b`). Anything computed, such as `"Bearer ${key}"`, is a new
 * value with no tags, and an assignment of one clears the tags its target
 * had.
 */

/** The guard every emitted line starts with. */
const ON = ts.raw("__shadow.on");

/** A location in generated code: the object that holds a value, and its key. */
export type TagLocation = { container: TsNode; key: TsNode };

const NO_TAGS = ts.id("undefined");

function frameRecord(node: TsScopedVar): TsNode | null {
  switch (node.scope) {
    case "function":
    case "node":
    case "local":
      return ts.raw("__stack.locals");
    case "args":
      return ts.raw("__stack.args");
    case "block":
      return ts.raw(`${node.blockFrameVar ?? "__bstack"}.locals`);
    case "blockArgs":
      return ts.raw(`${node.blockFrameVar ?? "__bstack"}.args`);
    case "global":
      return node.moduleId === undefined
        ? null
        : ts.raw(`__run.globals.moduleRecord(${JSON.stringify(node.moduleId)})`);
    // A static is one binding for the whole process, and an imported name
    // or a function reference is not a variable of this program.
    case "static":
    case "imported":
    case "functionRef":
      return null;
  }
}

/**
 * The value inside a wrapper that returns it unchanged. `__nn(value)` is
 * how a read that can come back `undefined` is turned into `null`.
 */
function unwrapped(node: TsNode): TsNode {
  const isPassThrough =
    node.kind === "call" &&
    node.callee.kind === "identifier" &&
    node.callee.name === "__nn" &&
    node.arguments.length === 1;
  return isPassThrough ? unwrapped(node.arguments[0]) : node;
}

/** A path of names, fields and simple indexes, written as text. */
const PLAIN_PATH = /^[\w$.]+(\[[\w$."']+\])*$/;

/**
 * True when the expression can be written a second time at no cost and
 * with no effect: reading it twice is the same as reading it once. Calls
 * are hoisted into their own statements before codegen, so what is left in
 * an expression is nearly always this.
 */
export function isRepeatable(wrapped: TsNode): boolean {
  const node = unwrapped(wrapped);
  switch (node.kind) {
    case "scopedVar":
    case "identifier":
    case "stringLiteral":
    case "numericLiteral":
    case "booleanLiteral":
      return true;
    case "raw":
      return PLAIN_PATH.test(node.code);
    case "templateLit":
      return node.parts.every((part) => part.expr === undefined || isRepeatable(part.expr));
    case "propertyAccess":
      return (
        isRepeatable(node.object) &&
        (typeof node.property === "string" || isRepeatable(node.property))
      );
    case "binOp":
      return isRepeatable(node.left) && isRepeatable(node.right);
    case "unaryOp":
    case "not":
      return isRepeatable(node.operand);
    case "ternary":
      return (
        isRepeatable(node.condition) && isRepeatable(node.trueExpr) && isRepeatable(node.falseExpr)
      );
    default:
      return false;
  }
}

function propertyLocation(node: TsPropertyAccess): TagLocation | null {
  if (!isRepeatable(node)) {
    return null;
  }
  const key = typeof node.property === "string" ? ts.str(node.property) : node.property;
  return { container: node.object, key };
}

/** Where the value of `node` is held, when `node` names a place: a
 *  variable, `record.field` or `list[index]`. */
export function tagLocation(wrapped: TsNode): TagLocation | null {
  const node = unwrapped(wrapped);
  if (node.kind === "identifier" && node.tagsHeldAt !== undefined) {
    return { container: ts.raw(node.tagsHeldAt.container), key: ts.str(node.tagsHeldAt.key) };
  }
  if (node.kind === "scopedVar") {
    const container = frameRecord(node);
    return container === null ? null : { container, key: ts.str(node.name) };
  }
  if (node.kind === "propertyAccess") {
    return propertyLocation(node);
  }
  return null;
}

function choice(
  condition: TsNode,
  whenTrue: TsNode | null,
  whenFalse: TsNode | null,
): TsNode | null {
  if ((whenTrue === null && whenFalse === null) || !isRepeatable(condition)) {
    return null;
  }
  return ts.ternary(condition, whenTrue ?? NO_TAGS, whenFalse ?? NO_TAGS);
}

/**
 * An expression for the tags of the value `node` gives, or null when that
 * value is new and can have none.
 */
export function tagsOf(wrapped: TsNode): TsNode | null {
  const node = unwrapped(wrapped);
  const location = tagLocation(node);
  if (location !== null) {
    return ts.call(ts.id("__tagsAt"), [location.container, location.key]);
  }
  if (node.kind === "ternary") {
    return choice(node.condition, tagsOf(node.trueExpr), tagsOf(node.falseExpr));
  }
  if (node.kind === "binOp") {
    const left = tagsOf(node.left);
    const right = tagsOf(node.right);
    if (node.op === "??") {
      return choice(ts.binOp(node.left, "!=", ts.id("null")), left, right);
    }
    if (node.op === "||") {
      return choice(node.left, left, right);
    }
    if (node.op === "&&") {
      return choice(node.left, right, left);
    }
  }
  return null;
}

/**
 * The line after `target = value` that writes `tags` at `target`, or
 * clears the tags there when `tags` is null. Null when `target` is not a
 * place tags are kept for.
 */
export function writeTags(target: TsNode, tags: TsNode | null): TsNode | null {
  const location = tagLocation(target);
  if (location === null) {
    return null;
  }
  return ts.if(
    ON,
    ts.call(ts.id("__setTagsAt"), [location.container, location.key, tags ?? NO_TAGS]),
  );
}

/**
 * The line before an assignment that reads the tags its value has now:
 *
 *     const __copyTags = __shadow.on ? __tagsAt(__stack.locals, "first") : undefined;
 */
export function heldTags(constantName: string, tags: TsNode): TsNode {
  return ts.constDecl(constantName, ts.ternary(ON, tags, NO_TAGS));
}

/** For `target ??= value` and its kin: the test that says `value` is taken. */
const TAKES_RIGHT: Record<string, (target: string) => string> = {
  "??=": (target) => `${target} == null`,
  "||=": (target) => `!${target}`,
  "&&=": (target) => `!!${target}`,
};

/**
 * A compound assignment with its tags. `assignment` is the expression
 * that does the assigning; `read` reads the target.
 *
 * `total += price` computes a new value, so the tags at `total` are
 * cleared. `key ??= fallback` copies `fallback` when `key` is null, and
 * then takes its tags; otherwise `key` keeps its own.
 *
 * The test and the tags are arguments of the wrapper, so they are read
 * before the assignment, and the assignment stays outside the arrow
 * function, where it may use `await`.
 */
export function compoundAssignWithTags(opts: {
  target: TsNode;
  read: string;
  operator: string;
  right: TsNode;
  assignment: string;
}): TsNode | null {
  const location = tagLocation(opts.target);
  if (location === null) {
    return null;
  }
  const print = (node: TsNode) => printTs(node);
  const place = `${print(location.container)}, ${print(location.key)}`;
  const takesRight = TAKES_RIGHT[opts.operator];
  if (takesRight === undefined) {
    return ts.raw(
      `((__v) => (__shadow.on && __setTagsAt(${place}, undefined), __v))(${opts.assignment})`,
    );
  }
  const tags = tagsOf(opts.right);
  const held = tags === null ? "undefined" : `__shadow.on ? ${print(tags)} : undefined`;
  return ts.raw(
    `((__take, __tags, __v) => (__shadow.on && __take && __setTagsAt(${place}, __tags), __v))(${takesRight(opts.read)}, ${held}, ${opts.assignment})`,
  );
}

/** The lines that tag the fields of a record or list literal held in `made`. */
function fieldLines(made: TsNode, literal: TsNode): TsNode[] {
  if (literal.kind === "objectLiteral") {
    return literal.entries.flatMap((entry) => objectEntryLines(made, entry));
  }
  if (literal.kind !== "arrayLiteral") {
    return [];
  }
  const lines: TsNode[] = [];
  for (const [index, item] of literal.items.entries()) {
    if (item.kind === "spread") {
      // What follows a spread has an index only the run knows, so tags
      // stop being followed here. See "Limits" in the dev doc.
      if (isRepeatable(item.expr)) {
        lines.push(ts.call(ts.id("__copyFieldTags"), [made, item.expr, ts.num(index)]));
      }
      break;
    }
    lines.push(...valueLines(made, ts.num(index), item));
  }
  return lines;
}

function objectEntryLines(made: TsNode, entry: TsObjectEntry): TsNode[] {
  if (entry.spread) {
    return isRepeatable(entry.expr) ? [ts.call(ts.id("__copyFieldTags"), [made, entry.expr])] : [];
  }
  if (entry.computed) {
    return isRepeatable(entry.key) ? valueLines(made, entry.key, entry.value) : [];
  }
  // A key from Agency source is stored as written, quotes included. A key
  // the builder wrote is a bare name.
  const key = /^["'`]/.test(entry.key) ? ts.raw(entry.key) : ts.str(entry.key);
  return valueLines(made, key, entry.value);
}

function valueLines(made: TsNode, key: TsNode, value: TsNode): TsNode[] {
  const inner = unwrapLiteral(value);
  if (inner !== null) {
    return fieldLines(ts.index(made, key), inner);
  }
  const tags = tagsOf(value);
  return tags === null ? [] : [ts.call(ts.id("__setTagsAt"), [made, key, tags])];
}

/** The literal inside a `__literalTags(...)` wrapper this file made. */
function unwrapLiteral(node: TsNode): TsNode | null {
  if (node.kind === "objectLiteral" || node.kind === "arrayLiteral") {
    return node;
  }
  if (
    node.kind === "call" &&
    node.callee.kind === "identifier" &&
    node.callee.name === "__literalTags"
  ) {
    return node.arguments[0];
  }
  return null;
}

/**
 * A record or list literal, with the tags of the variables it was built
 * from put on its fields:
 *
 *     { Authorization: key }
 *
 * becomes
 *
 *     __literalTags({ Authorization: key }, __shadow.on ? (made) => { … } : undefined)
 *
 * A literal built from no variable is returned as it is.
 */
export function literalWithFieldTags(literal: TsNode): TsNode {
  const lines = fieldLines(ts.id("__made"), literal);
  if (lines.length === 0) {
    return literal;
  }
  // Nested literals are tagged by this one's lines, so their own wrappers
  // are dropped.
  const plain = withoutInnerWrappers(literal);
  const apply = ts.arrowFn([{ name: "__made" }], ts.statements(lines));
  return ts.call(ts.id("__literalTags"), [plain, ts.ternary(ON, apply, NO_TAGS)]);
}

function withoutInnerWrappers(literal: TsNode): TsNode {
  const strip = (value: TsNode): TsNode => {
    const inner = unwrapLiteral(value);
    return inner === null ? value : withoutInnerWrappers(inner);
  };
  if (literal.kind === "objectLiteral") {
    return {
      ...literal,
      entries: literal.entries.map((entry) =>
        entry.spread ? entry : { ...entry, value: strip(entry.value) },
      ),
    };
  }
  if (literal.kind === "arrayLiteral") {
    return { ...literal, items: literal.items.map(strip) };
  }
  return literal;
}

/** The `tags` field of a call's descriptor for these arguments, or null
 *  when no argument can have a tag. */
export function callTags(opts: {
  positional: TsNode[];
  named: Record<string, TsNode>;
  /** Set for a call to a function of `std::tag`: its first argument. */
  subject?: TsNode;
}): TsNode | null {
  const entries: Record<string, TsNode> = {};
  const hasSpread = opts.positional.some((arg) => arg.kind === "spread");
  const positional = hasSpread ? [] : opts.positional.map(tagsOf);
  if (positional.some((tags) => tags !== null)) {
    entries.args = ts.arr(positional.map((tags) => tags ?? NO_TAGS));
  }
  const named: Record<string, TsNode> = {};
  for (const name of Object.keys(opts.named)) {
    const tags = tagsOf(opts.named[name]);
    if (tags !== null) {
      named[name] = tags;
    }
  }
  if (Object.keys(named).length > 0) {
    entries.named = ts.obj(named);
  }
  const location = opts.subject === undefined ? null : tagLocation(opts.subject);
  if (location !== null) {
    // Not behind the guard: the first `tag()` of a run is what turns it on.
    entries.subject = ts.arr([location.container, location.key]);
    return ts.obj(entries);
  }
  if (Object.keys(entries).length === 0) {
    return null;
  }
  return ts.ternary(ON, ts.obj(entries), NO_TAGS);
}

/** The call in `await f(...)` when `f` is one of `names`. */
function awaitedCallTo(value: TsNode, names: string[]): TsCall | null {
  if (value.kind !== "await" || value.expr.kind !== "call") {
    return null;
  }
  const callee = value.expr.callee;
  return callee.kind === "identifier" && names.includes(callee.name) ? value.expr : null;
}

/** The descriptor of a call to an Agency function: `{ type, args, … }`. */
export function descriptorOf(value: TsNode): TsObjectLiteral | null {
  const call = awaitedCallTo(value, ["__call", "__callMethod"]);
  if (call === null) {
    return null;
  }
  const callee = call.callee as TsIdentifier;
  const descriptor = call.arguments[callee.name === "__call" ? 2 : 3];
  return descriptor?.kind === "objectLiteral" ? descriptor : null;
}

type PlainEntry = Extract<TsObjectEntry, { spread: false; computed?: false }>;

function tagsEntryOf(descriptor: TsObjectLiteral): PlainEntry | undefined {
  return descriptor.entries.find(
    (entry): entry is PlainEntry => !entry.spread && !entry.computed && entry.key === "tags",
  );
}

/**
 * For `target = f(args)`: the call's tags are kept in a constant, so the
 * line after the assignment can read the tags of what `f` returned.
 *
 *     const __callTags = __shadow.on ? { args: […] } : undefined;
 *     target = await __call(__run, f, { type: "positional", args: […], tags: __callTags });
 *     if (__shadow.on) __setTagsAt(…, __callTags?.result);
 *
 * `target = r catch fallback` is read the same way: the helper that
 * unwraps `r` leaves the tags of its `value` in the constant.
 *
 * Null when `value` is neither.
 */
export function splitCallTags(
  value: TsNode,
  constantName: string,
): { before: TsNode; resultTags: TsNode } | null {
  const constant = ts.id(constantName);
  const resultTags = ts.raw(`${constantName}?.result`);
  const catchCall = awaitedCallTo(value, ["__catchResult"]);
  if (catchCall !== null && catchCall.arguments.length === 2) {
    catchCall.arguments.push(constant);
    return {
      before: ts.constDecl(constantName, ts.ternary(ON, ts.obj({}), NO_TAGS)),
      resultTags,
    };
  }
  const descriptor = descriptorOf(value);
  if (descriptor === null) {
    return null;
  }
  const existing = tagsEntryOf(descriptor);
  const initial = existing?.value ?? ts.ternary(ON, ts.obj({}), NO_TAGS);
  if (existing !== undefined) {
    existing.value = constant;
  } else {
    descriptor.entries.push(ts.set("tags", constant));
  }
  return { before: ts.constDecl(constantName, initial), resultTags };
}

/** `tags` with one more field, whichever of its three forms it has. */
function withTagsField(tags: TsNode | undefined, key: string, value: TsNode): TsNode {
  if (tags === undefined) {
    return ts.ternary(ON, ts.obj({ [key]: value }), NO_TAGS);
  }
  if (tags.kind === "objectLiteral") {
    return { ...tags, entries: [...tags.entries, ts.set(key, value)] };
  }
  if (tags.kind === "ternary" && tags.trueExpr.kind === "objectLiteral") {
    return { ...tags, trueExpr: withTagsField(tags.trueExpr, key, value) };
  }
  return tags;
}

/**
 * The line before a `return value`, which hands the tags of `value` to the
 * function's caller.
 *
 * `return f(args)` has no line. The call is told to leave the tags of what
 * it returns where this function's caller reads them (`CallTags.forward`).
 */
export function returnTagsLine(value: TsNode): TsNode | null {
  const descriptor = descriptorOf(value);
  if (descriptor !== null) {
    const existing = tagsEntryOf(descriptor);
    const forwarded = withTagsField(existing?.value, "forward", ts.raw("__run.tagPass"));
    if (existing !== undefined) {
      existing.value = forwarded;
    } else {
      descriptor.entries.push(ts.set("tags", forwarded));
    }
    return null;
  }
  const tags = tagsOf(value);
  if (tags === null) {
    return null;
  }
  return ts.if(ON, ts.call(ts.id("__returnTags"), [ts.raw("__run.tagPass"), tags]));
}

/** A match arm's value leaving the match, with its tags. */
export function matchExitTags(value: TsNode): TsNode | undefined {
  const tags = tagsOf(value);
  return tags === null ? undefined : ts.ternary(ON, tags, NO_TAGS);
}

/**
 * `success(value)`: the Result's `value` field holds `value` unchanged, so
 * it gets the tags of `value`.
 */
export function successWithValueTags(call: TsNode, value: TsNode | undefined): TsNode {
  const tags = value === undefined ? null : tagsOf(value);
  if (tags === null) {
    return call;
  }
  const apply = ts.arrowFn(
    [{ name: "__made" }],
    ts.statements([ts.call(ts.id("__setTagsAt"), [ts.id("__made"), ts.str("value"), tags])]),
  );
  return ts.call(ts.id("__literalTags"), [call, ts.ternary(ON, apply, NO_TAGS)]);
}
