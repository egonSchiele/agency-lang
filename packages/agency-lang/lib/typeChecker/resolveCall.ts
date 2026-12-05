import type { FunctionDefinition, GraphNodeDefinition } from "../types.js";
import type { ImportedFunctionSignature } from "../compilationUnit.js";
import type { BuiltinSignature } from "./types.js";
import { BUILTIN_FUNCTION_TYPES } from "./builtins.js";
import { ANY_T, BOOLEAN_T, NUMBER_T, STRING_T } from "./primitives.js";

const stringArray = { type: "arrayType", elementType: STRING_T } as const;
const anyArray = { type: "arrayType", elementType: ANY_T } as const;

/**
 * Names of Agency's *built-in* functions — language primitives with no
 * `def` source. Users cannot redefine these via `def` or `node`. Single
 * source of truth — imported by typeChecker/index.ts.
 *
 * Stdlib functions (print, read, fetch, etc.) are NOT here. They are
 * regular Agency code in stdlib/index.agency and users may shadow them.
 *
 * Built-ins fall into two parse-time categories:
 *
 *   1. Parsed as plain `functionCall`. Their typed signatures live in
 *      BUILTIN_FUNCTION_TYPES, so they resolve as `kind: "builtin"` before
 *      reaching the reserved-name fallback below. Listed here too as
 *      defense-in-depth (if a BUILTIN_FUNCTION_TYPES entry is ever removed,
 *      the reservation still prevents user redefinition).
 *
 *   2. Parsed as their own AST node — never reach functionCall handling:
 *
 *        schema(Type)  → SchemaExpression  — a language primitive that
 *          bridges *type space* and *value space*: the argument is a
 *          VariableType (not a value expression), and at runtime it
 *          constructs a zod schema from that type. Reserved here only so
 *          that `def schema()` can't create parse ambiguity. The typechecker
 *          currently synthesizes its result type as "any" — populating it
 *          with a structured `Schema<T>` type is future work.
 *
 *        interrupt ...  → InterruptStatement
 *        debugger       → DebuggerStatement
 */
export const RESERVED_FUNCTION_NAMES = new Set<string>([
  // The guard construct's desugar target: a user def named `_guard`
  // would be what every `guard(...) { }` in the file binds to —
  // budget metering is safety infrastructure, so the name is reserved.
  // A compile refuses it with the checker off too (compilerHelperNames.ts).
  "_guard",
  // What the compiler's `__callOffered` node calls. A user def of this
  // name would be what every tool another agent calls runs through.
  "_invokeOffered",
  // Category 1 — parsed as `functionCall`, also in BUILTIN_FUNCTION_TYPES.
  "success",
  "failure",
  "isSuccess",
  "isFailure",
  "restore",
  "llm",
  "approve",
  "reject",
  "propagate",
  "checkpoint",
  "getCheckpoint",
  "fork",
  "race",

  // Category 2 — parsed as their own AST node.
  "schema",
  "interrupt",
  "debugger",
  "thread",
  "subthread",

  // Category 3 — auto-imported from `std::index` (see stdlib/index.agency).
  // Redefinition would shadow the import and break compile-time lifting
  // of `callback("onX") { ... }` blocks (see lib/preprocessors/liftCallbacks.ts).
  "callback",
]);

/**
 * Registry of JavaScript / Node.js globals that compiled Agency output
 * is allowed to call. Each entry is either:
 *   - kind: "callable"  — a function (sig is optional; populating it
 *                         later enables type-checking)
 *   - kind: "namespace" — an object with named members, each of which
 *                         is itself a JsRegistryEntry
 *   - kind: "value"     — a plain value such as `Infinity`: a name that
 *                         resolves as a variable and cannot be called
 *
 * Phase 1 uses only the structure (existence checks). Phase 2 will
 * populate `sig` for entries we want type-checked; the typechecker
 * starts enforcing arity/types when `sig` is present.
 *
 * Names already supported natively by Agency (null, undefined) or rare
 * enough to defer (NaN) are intentionally absent.
 */
export type JsRegistryEntry =
  | { kind: "callable"; sig?: BuiltinSignature }
  | { kind: "value" }
  | {
      kind: "namespace";
      members: Record<string, JsRegistryEntry>;
      /** When set, this namespace is ALSO directly callable (e.g.
       * `String(x)` coerces to string, `Number(x)` to number). */
      callableSig?: BuiltinSignature;
    };

const callable = (sig?: BuiltinSignature): JsRegistryEntry => ({
  kind: "callable",
  sig,
});
const namespace = (
  members: Record<string, JsRegistryEntry>,
  callableSig?: BuiltinSignature,
): JsRegistryEntry => ({
  kind: "namespace",
  members,
  callableSig,
});

// Common single-number-arg, returns-number signature (Math.floor / ceil / round / abs / sqrt / sign / trunc / cbrt etc.).
const numToNum: BuiltinSignature = { params: [NUMBER_T], returnType: NUMBER_T };

export const JS_GLOBALS: Record<string, JsRegistryEntry> = {
  // --- Plain values ---
  Infinity: { kind: "value" },

  // --- Flat callable globals ---
  // `parseInt` accepts an optional radix; we accept a 1-or-2-arg call against
  // (string|number, number) which covers the realistic cases without false
  // positives on numeric inputs (`parseInt(0.5)`, `parseInt(1, 2)`).
  parseInt: callable({
    params: [{ type: "unionType", types: [STRING_T, NUMBER_T] }, NUMBER_T],
    minParams: 1,
    returnType: NUMBER_T,
  }),
  parseFloat: callable({
    params: [{ type: "unionType", types: [STRING_T, NUMBER_T] }],
    returnType: NUMBER_T,
  }),
  isNaN: callable({ params: [ANY_T], returnType: BOOLEAN_T }),
  isFinite: callable({ params: [ANY_T], returnType: BOOLEAN_T }),
  encodeURIComponent: callable({ params: [STRING_T], returnType: STRING_T }),
  decodeURIComponent: callable({ params: [STRING_T], returnType: STRING_T }),
  encodeURI: callable({ params: [STRING_T], returnType: STRING_T }),
  decodeURI: callable({ params: [STRING_T], returnType: STRING_T }),
  setTimeout: callable(),
  setInterval: callable(),
  clearTimeout: callable(),
  clearInterval: callable(),
  queueMicrotask: callable(),
  structuredClone: callable({ params: [ANY_T], returnType: ANY_T }),
  BigInt: callable(),
  Symbol: callable(),

  // --- Namespaces ---
  JSON: namespace({
    parse: callable({ params: [STRING_T], returnType: ANY_T }),
    // JSON.stringify(value, replacer?, space?). Replacer can be many things —
    // type as `any` to avoid false positives.
    stringify: callable({
      params: [ANY_T, ANY_T, { type: "unionType", types: [STRING_T, NUMBER_T] }],
      minParams: 1,
      returnType: STRING_T,
    }),
  }),
  Math: namespace({
    floor: callable(numToNum),
    ceil: callable(numToNum),
    round: callable(numToNum),
    abs: callable(numToNum),
    sqrt: callable(numToNum),
    sign: callable(numToNum),
    trunc: callable(numToNum),
    cbrt: callable(numToNum),
    log: callable(numToNum),
    log2: callable(numToNum),
    log10: callable(numToNum),
    exp: callable(numToNum),
    sin: callable(numToNum),
    cos: callable(numToNum),
    tan: callable(numToNum),
    asin: callable(numToNum),
    acos: callable(numToNum),
    atan: callable(numToNum),
    // Variadic — keep arity loose so `Math.max(1, 2, 3)` doesn't false-positive.
    max: callable({ params: [], restParam: NUMBER_T, returnType: NUMBER_T }),
    min: callable({ params: [], restParam: NUMBER_T, returnType: NUMBER_T }),
    pow: callable({ params: [NUMBER_T, NUMBER_T], returnType: NUMBER_T }),
    atan2: callable({ params: [NUMBER_T, NUMBER_T], returnType: NUMBER_T }),
    hypot: callable({ params: [], restParam: NUMBER_T, returnType: NUMBER_T }),
    random: callable({ params: [], returnType: NUMBER_T }),
  }),
  Object: namespace({
    keys: callable({ params: [ANY_T], returnType: stringArray }),
    values: callable({ params: [ANY_T], returnType: anyArray }),
    entries: callable({ params: [ANY_T], returnType: anyArray }),
    fromEntries: callable({ params: [anyArray], returnType: ANY_T }),
    // `Object.create(proto, props?)` — used e.g. with `null` to make a
    // null-prototype map that's safe against user-controlled keys like
    // "__proto__" (see std::index `groupBy`).
    create: callable({ params: [ANY_T, ANY_T], minParams: 1, returnType: ANY_T }),
    assign: callable(),
    freeze: callable({ params: [ANY_T], returnType: ANY_T }),
    getOwnPropertyNames: callable({ params: [ANY_T], returnType: stringArray }),
    getPrototypeOf: callable({ params: [ANY_T], returnType: ANY_T }),
    setPrototypeOf: callable(),
  }),
  Array: namespace({
    isArray: callable({ params: [ANY_T], returnType: BOOLEAN_T }),
    from: callable(),
    of: callable(),
  }),
  // `String(x)` coerces any value to a string; `String.fromCharCode(...)`
  // and `String.raw` are also members of the same global.
  String: namespace(
    {
      fromCharCode: callable({ params: [], restParam: NUMBER_T, returnType: STRING_T }),
      raw: callable(),
    },
    { params: [ANY_T], minParams: 0, returnType: STRING_T },
  ),
  // `Number(x)` coerces to a number; the rest are member helpers.
  Number: namespace(
    {
      isInteger: callable({ params: [ANY_T], returnType: BOOLEAN_T }),
      isFinite: callable({ params: [ANY_T], returnType: BOOLEAN_T }),
      isNaN: callable({ params: [ANY_T], returnType: BOOLEAN_T }),
      isSafeInteger: callable({ params: [ANY_T], returnType: BOOLEAN_T }),
      parseFloat: callable({
        params: [{ type: "unionType", types: [STRING_T, NUMBER_T] }],
        returnType: NUMBER_T,
      }),
      parseInt: callable({
        params: [{ type: "unionType", types: [STRING_T, NUMBER_T] }, NUMBER_T],
        minParams: 1,
        returnType: NUMBER_T,
      }),
    },
    { params: [ANY_T], minParams: 0, returnType: NUMBER_T },
  ),
  // `Boolean(x)` coerces any value to a boolean.
  Boolean: callable({ params: [ANY_T], minParams: 0, returnType: BOOLEAN_T }),
  Date: namespace({
    now: callable({ params: [], returnType: NUMBER_T }),
    parse: callable({ params: [STRING_T], returnType: NUMBER_T }),
    UTC: callable(),
  }),
  Promise: namespace({
    resolve: callable(),
    reject: callable(),
    all: callable(),
    allSettled: callable(),
    race: callable(),
    any: callable(),
  }),
  // console.* — variadic, intentionally untyped so `console.log(1, 2, 3)` etc.
  // never false-positives.
  console: namespace({
    log: callable(),
    error: callable(),
    warn: callable(),
    info: callable(),
    debug: callable(),
    trace: callable(),
    table: callable(),
    dir: callable(),
    group: callable(),
    groupEnd: callable(),
    time: callable(),
    timeEnd: callable(),
    count: callable(),
  }),
  process: namespace({
    exit: callable(),
    nextTick: callable(),
    cwd: callable(),
    chdir: callable(),
  }),
  Buffer: namespace({
    from: callable(),
    alloc: callable(),
    allocUnsafe: callable(),
    concat: callable(),
    isBuffer: callable(),
    byteLength: callable(),
  }),
  // Error constructors — registered as callables so `Error("msg")` and
  // `TypeError("msg")` (callable form, equivalent to `new Error(...)` in JS)
  // don't false-positive. Phase 2 may add member entries (e.g. Error.captureStackTrace)
  // by promoting these to namespaces with `members` once we need them.
  Error: callable(),
  TypeError: callable(),
  RangeError: callable(),
  ReferenceError: callable(),
  SyntaxError: callable(),
};

/**
 * Allowlist of JavaScript globals a program may reference under
 * `--agency-only` (`typechecker.jsGlobals: "sandbox"`). An entry here is a
 * PROMISE that the name cannot reach the host. Review every addition against
 * that promise — this list is a reviewed security boundary, not a
 * convenience registry like `JS_GLOBALS`.
 *
 * It is written out in full rather than filtered from `JS_GLOBALS`, so a
 * name added to `JS_GLOBALS` for interop never silently becomes allowed
 * here. It is NOT a subset of `JS_GLOBALS`: it adds constructor names
 * (`Set`, `Map`, `RegExp`, `Intl`) that `new X()` resolves against but that
 * `JS_GLOBALS` never listed.
 *
 * Deliberately EXCLUDED (each reaches or names the host): `process`,
 * `console`, `Buffer`, `globalThis`, `eval`, `Function`, `fetch`, `Reflect`,
 * `Proxy`, `Symbol`, `require`, `import`, `setTimeout`/`setInterval` (run
 * code after the frame returns, outside the runtime's bookkeeping), and
 * `Object.create`/`getPrototypeOf`/`setPrototypeOf`/`getOwnPropertyNames`
 * (prototype and descriptor access).
 */
export const SANDBOX_JS_GLOBALS: Record<string, JsRegistryEntry> = {
  // A numeric constant: the usual seed for a running minimum or maximum.
  Infinity: JS_GLOBALS.Infinity,
  // Pure conversions.
  parseInt: JS_GLOBALS.parseInt,
  parseFloat: JS_GLOBALS.parseFloat,
  isNaN: JS_GLOBALS.isNaN,
  isFinite: JS_GLOBALS.isFinite,
  encodeURIComponent: JS_GLOBALS.encodeURIComponent,
  decodeURIComponent: JS_GLOBALS.decodeURIComponent,
  encodeURI: JS_GLOBALS.encodeURI,
  decodeURI: JS_GLOBALS.decodeURI,
  // Deep-copies plain data; throws on functions, so it yields no capability.
  structuredClone: JS_GLOBALS.structuredClone,
  Boolean: JS_GLOBALS.Boolean,
  // Pure namespaces reused verbatim from JS_GLOBALS.
  JSON: JS_GLOBALS.JSON,
  Math: JS_GLOBALS.Math,
  String: JS_GLOBALS.String,
  Number: JS_GLOBALS.Number,
  Promise: JS_GLOBALS.Promise,
  Array: JS_GLOBALS.Array,
  // Object minus the prototype/descriptor members (create, getPrototypeOf,
  // setPrototypeOf, getOwnPropertyNames stay out).
  Object: namespace({
    keys: callable({ params: [ANY_T], returnType: stringArray }),
    values: callable({ params: [ANY_T], returnType: anyArray }),
    entries: callable({ params: [ANY_T], returnType: anyArray }),
    fromEntries: callable({ params: [anyArray], returnType: ANY_T }),
    assign: callable(),
    freeze: callable({ params: [ANY_T], returnType: ANY_T }),
    hasOwn: callable({ params: [ANY_T, STRING_T], returnType: BOOLEAN_T }),
  }),
  // Constructors reached via `new X()`; also valid as value references.
  Set: callable(),
  Map: callable(),
  RegExp: callable(),
  Date: JS_GLOBALS.Date,
  Error: JS_GLOBALS.Error,
  TypeError: JS_GLOBALS.TypeError,
  RangeError: JS_GLOBALS.RangeError,
  // Formatting and collation only.
  Intl: namespace({
    NumberFormat: callable(),
    DateTimeFormat: callable(),
    Collator: callable(),
    PluralRules: callable(),
    RelativeTimeFormat: callable(),
    ListFormat: callable(),
    Segmenter: callable(),
  }),
};

/**
 * Walk a namespace path through a registry. Returns the leaf entry if
 * the full chain resolves, otherwise null. Defaults to `JS_GLOBALS`;
 * pass `SANDBOX_JS_GLOBALS` for the `--agency-only` allowlist.
 *
 * Examples:
 *   lookupJsMember(["JSON", "parse"])     → { kind: "callable", sig: undefined }
 *   lookupJsMember(["JSON", "banana"])    → null
 *   lookupJsMember(["NotAGlobal", "x"])   → null
 */
export function lookupJsMember(
  path: string[],
  registry: Record<string, JsRegistryEntry> = JS_GLOBALS,
): JsRegistryEntry | null {
  if (path.length === 0) return null;
  if (!Object.prototype.hasOwnProperty.call(registry, path[0])) return null;
  let current: JsRegistryEntry | undefined = registry[path[0]];
  for (let i = 1; i < path.length; i++) {
    if (!current || current.kind !== "namespace") return null;
    if (!Object.prototype.hasOwnProperty.call(current.members, path[i])) {
      return null;
    }
    current = current.members[path[i]];
  }
  return current ?? null;
}

type ResolveCallInput = {
  functionDefs: Record<string, FunctionDefinition>;
  nodeDefs: Record<string, GraphNodeDefinition>;
  importedFunctions: Record<string, ImportedFunctionSignature>;
  /** Names imported via `import node { ... } from "..."`. */
  importedNodeNames: readonly string[];
  /** Names imported via `import { foo } from "./helpers.js"` (non-Agency). */
  jsImportedNames?: object;
  scopeHas: (name: string) => boolean;
  /** JS-global registry to resolve against. Defaults to `JS_GLOBALS`; the
   *  `--agency-only` sandbox passes `SANDBOX_JS_GLOBALS`. */
  registry?: Record<string, JsRegistryEntry>;
};

/**
 * Tagged union describing where a call name resolved to. The diagnostic
 * only cares whether `kind === "unresolved"`; the other kinds are
 * informational so future analyses can distinguish "user code" from
 * "language built-in" from "JS interop" without re-running the lookup.
 *
 *   def           — locally-defined `def` or `node` in this file.
 *   imported      — function or node imported from another `.agency` file
 *                   (`import { foo } from "./other.agency"` or
 *                   `import node { foo } from "./other.agency"`).
 *   builtin       — has a typed signature in `BUILTIN_FUNCTION_TYPES`.
 *                   True language primitives only: `success`, `failure`,
 *                   `llm`, `approve`, `reject`, `propagate`, `checkpoint`,
 *                   `getCheckpoint`, `restore`, `isSuccess`, `isFailure`.
 *                   Stdlib functions (`print`, `fetch`, `read`, etc.)
 *                   resolve as `imported` instead, via the auto-injected
 *                   `import { ... } from "std::index"` statement.
 *   scopeBinding  — bound in the local scope (lambda, `partial`,
 *                   `for` variable, etc.).
 *   jsGlobal      — flat callable JS global (`parseInt`, `setTimeout`).
 *                   Namespace member calls like `JSON.parse(...)` are
 *                   handled separately via `lookupJsMember`.
 *   unresolved    — none of the above. The diagnostic emits.
 *
 * The other RESERVED_FUNCTION_NAMES entries (`schema` → SchemaExpression,
 * `interrupt` → InterruptStatement, `debugger` → DebuggerStatement) are
 * parsed into their own AST node type and never reach `resolveCall` as a
 * `functionCall`, so there's no `kind: "reserved"` here.
 */
export type CallResolution =
  | { kind: "def" }
  | { kind: "imported" }
  | { kind: "jsImported" }
  | { kind: "builtin" }
  | { kind: "scopeBinding" }
  | { kind: "jsGlobal" }
  | { kind: "unresolved" };

/**
 * Own-property check — `name in obj` walks the prototype chain, so names
 * like "toString" / "constructor" would falsely resolve against any
 * Record. Use this for the registries below (which are plain objects).
 */
const has = (obj: object, name: string): boolean => Object.prototype.hasOwnProperty.call(obj, name);

/**
 * Resolution order matters:
 *
 *   1. Local `def`/`node`             — user code wins.
 *   2. Imported from another file     — cross-file `def`/`node`. Stdlib
 *                                       functions (print, fetch, read,
 *                                       …) resolve here via the
 *                                       auto-injected std::index import.
 *   3. JS-imported name               — `import { foo } from "./helpers.js"`.
 *   4. `BUILTIN_FUNCTION_TYPES`       — Agency language primitives.
 *   5. Local scope binding            — lambdas, `partial`, `for` vars.
 *   6. Flat JS global callable        — parseInt, setTimeout, etc.
 *   7. Otherwise: unresolved.
 */
/**
 * Inputs for {@link isJsGlobalBase}. The shape mirrors {@link ResolveCallInput}
 * but adds import-node bookkeeping so user definitions of `JSON` / `Math` /
 * etc. (via `node`, `import node`, or a `let`) cleanly opt out of
 * JS_GLOBALS validation.
 */
export type ShadowingInput = {
  scope: { has(name: string): boolean };
  functionDefs: object;
  nodeDefs: object;
  importedFunctions: object;
  importedNodeNames: readonly string[];
  jsImportedNames?: object;
};

/**
 * `true` only when `name` resolves to a JS global *and* nothing user-defined
 * shadows it. Use this to gate JS-namespace member validation (e.g.
 * `JSON.parse(...)`) and avoid checking against `JS_GLOBALS` when the user
 * has their own `node JSON()` / `let JSON = …`.
 */
export function isJsGlobalBase(
  name: string,
  input: ShadowingInput,
  registry: Record<string, JsRegistryEntry> = JS_GLOBALS,
): boolean {
  if (!has(registry, name)) return false;
  if (input.scope.has(name)) return false;
  if (has(input.functionDefs, name)) return false;
  if (has(input.nodeDefs, name)) return false;
  if (has(input.importedFunctions, name)) return false;
  if (input.importedNodeNames.includes(name)) return false;
  if (input.jsImportedNames && has(input.jsImportedNames, name)) return false;
  return true;
}

export function resolveCall(name: string, input: ResolveCallInput): CallResolution {
  if (has(input.functionDefs, name) || has(input.nodeDefs, name)) return { kind: "def" };
  if (has(input.importedFunctions, name)) return { kind: "imported" };
  if (input.importedNodeNames.includes(name)) return { kind: "imported" };
  if (input.jsImportedNames && has(input.jsImportedNames, name)) return { kind: "jsImported" };
  if (has(BUILTIN_FUNCTION_TYPES, name)) return { kind: "builtin" };
  if (input.scopeHas(name)) return { kind: "scopeBinding" };
  const registry = input.registry ?? JS_GLOBALS;
  if (has(registry, name)) {
    const jsEntry = registry[name];
    if (jsEntry.kind === "callable") return { kind: "jsGlobal" };
    // Some namespaces are also directly callable (e.g. `String(x)`).
    if (jsEntry.kind === "namespace" && jsEntry.callableSig) return { kind: "jsGlobal" };
  }
  return { kind: "unresolved" };
}
