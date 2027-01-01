import * as path from "path";
import { secretCode } from "./secretEmitter.js";
import { heldTags, splitCallTags, tagsOf } from "./tagEmitter.js";
import type { AgencyNode, AgencyProgram } from "../../types.js";
import type { TsNode } from "../../ir/tsIR.js";
import { ts } from "../../ir/builders.js";
import { moduleIdFor } from "../../config/moduleId.js";

/**
 * The module id for an absolute module path, as the string the generated
 * code uses for registry keys. A path that is already relative is an id
 * a caller supplied, and is returned as it is.
 *
 * `register*Init` and `await*Init` both go through this function. The id
 * depends only on the file's path and the root files above it (see
 * `lib/config/moduleId.ts`), so a module and the modules that wait for it
 * agree on the key even when they were compiled from different folders.
 *
 * The builder also prints the module named in a `__readStatic` call
 * through this function. That id appears only in the error message for
 * a static read before its initializer ran.
 */
export function displayModuleId(abs: string): string {
  if (!path.isAbsolute(abs)) return abs;
  return moduleIdFor(abs);
}

/**
 * Two helpers for the orchestration phase of `TypeScriptBuilder.build()`:
 *
 *   1. {@link partitionProgram} — single pass over the program nodes
 *      that sorts them into the buckets the output assembly cares
 *      about (static-var init, global init, top-level declarations).
 *   2. {@link assembleSections} — concatenates the already-built
 *      pieces (imports, builtins, type aliases, init functions,
 *      generated statements, sourcemap) into the final TsNode in the
 *      correct, fixed order.
 *
 * Both are functions, not classes — they hold no state of their own;
 * the builder still owns all of the shared scratch state. Pulling
 * them out makes `build()` read declaratively as
 * "partition → assemble" rather than ~180 lines of inline glue.
 */

// ── Partition ──

export type PartitionDeps = {
  processNode: (node: AgencyNode) => TsNode;
  processNodeInGlobalInit: (node: AgencyNode) => TsNode;
  buildHandlerArrow: (handlerName: string) => TsNode;
  isTopLevelDeclaration: (node: AgencyNode) => boolean;
  moduleId: string;
  /**
   * Optional per-phase initialization plan from `compileClosure`. When
   * present, local var assignments are emitted in `localOrder` rather
   * than source order, ensuring cross-module dependencies (Example 1
   * from `agent-init-design.md`) resolve before reads. Bare top-level
   * statements stay in source order.
   *
   * When absent (legacy callers that bypass `compileClosure`), partition
   * falls back to source order. The lazy isInitialized guards remain the
   * safety net for that path.
   */
  staticOrder?: string[];
  globalOrder?: string[];
};

export type ProgramPartition = {
  /** Names of `static` variables declared at module level. */
  staticVarNames: Set<string>;
  /** Subset of `staticVarNames` that are `export`-ed. */
  exportedStaticVarNames: Set<string>;
  /** Statements that initialize static variables, run once. */
  staticInitStatements: TsNode[];
  /** Statements that initialize global variables / run top-level code per execution. */
  globalInitStatements: TsNode[];
  /** Top-level declarations (functions, graph nodes, type aliases, classes). */
  topLevelStatements: TsNode[];
  /**
   * Top-level `callback(...)` registration calls. Kept separate from
   * `globalInitStatements` so the codegen can emit them inside a
   * rerunnable `__registerTopLevelCallbacks(__ctx)` helper that fires on
   * every fresh run AND every resume. Globals are checkpointed and
   * restored on resume; the `topLevelCallbacks` array on the runtime
   * context is not — so the callbacks must be re-registered on every
   * resume cycle.
   *
   * Critical ordering: resume paths (`respondToInterrupts`,
   * `rewindFrom`) call `registerTopLevelCallbacks(execCtx)` BEFORE
   * `restoreState(...)`. The `_callbackImpl` stdlib helper routes a
   * registration to `ctx.topLevelCallbacks` only when the state stack is
   * empty (i.e., the call is happening at module-init / top-level
   * position); once `restoreState` has rebuilt a non-empty stack, the
   * same registration call would be misrouted as a scoped callback on
   * the wrong frame. If you change the order of these two calls, every
   * top-level callback registered after the first interrupt cycle will
   * either silently land on a foreign frame or not fire at all.
   */
  topLevelCallbackStatements: TsNode[];
  /** One `const __secret_NAME = ...` per `secret` declaration, in source
   *  order: the declaration's call (secretEmitter.ts). */
  secretCallDeclarations: TsNode[];
  /** The calls a resume makes to read each secret again, in source order. */
  secretRestoreStatements: TsNode[];
};

/**
 * Walk the program once and route each node into the right bucket:
 *
 *   - `static` assignments (and `with handler { static x = ... }`)
 *     contribute names + frozen init statements.
 *   - `global` assignments (and their `with handler` form) contribute
 *     `__ctx.globals.set(...)` calls.
 *   - Top-level declarations (per `isTopLevelDeclaration`) become
 *     module-scope generated statements.
 *   - Anything else (bare expressions, function calls, …) goes into
 *     `__initializeGlobals` so it can access `__ctx`.
 */
export function partitionProgram(program: AgencyProgram, deps: PartitionDeps): ProgramPartition {
  const staticVarNames = new Set<string>();
  const exportedStaticVarNames = new Set<string>();
  // Tag each init statement with its var name (null = bare/anonymous)
  // so the partition can optionally reorder per the topsort plan
  // without re-walking the AST. Bare statements keep source order
  // because they have no name to key on.
  const staticInitTagged: { varName: string | null; node: TsNode }[] = [];
  const globalInitTagged: { varName: string | null; node: TsNode }[] = [];
  const topLevelStatements: TsNode[] = [];
  const topLevelCallbackStatements: TsNode[] = [];
  const secretNames: string[] = [];
  const secretCallDeclarations: TsNode[] = [];
  const secretRestoreStatements: TsNode[] = [];

  for (const node of program.nodes) {
    if (isTopLevelCallbackCall(node)) {
      topLevelCallbackStatements.push(deps.processNodeInGlobalInit(node));
      continue;
    }

    const staticAssign = unwrapStaticAssignment(node);
    if (staticAssign) {
      const { stmt, handlerName } = staticAssign;
      staticVarNames.add(stmt.variableName);
      if (stmt.exported) exportedStaticVarNames.add(stmt.variableName);

      const valueNode = deps.processNodeInGlobalInit(stmt.value);
      const frozenAssign = ts.assign(
        ts.id(stmt.variableName),
        ts.call(ts.id("__deepFreeze"), [valueNode]),
      );
      staticInitTagged.push({
        varName: stmt.variableName,
        node: handlerName
          ? ts.withHandler(deps.buildHandlerArrow(handlerName), frozenAssign)
          : frozenAssign,
      });
      continue;
    }

    const globalAssign = unwrapGlobalAssignment(node);
    if (globalAssign?.stmt.secret) {
      // `secret KEY = f(args) [with handler]`. The handler wraps the first
      // run, arguments included, and each resume's call (secretEmitter.ts).
      const { stmt, handlerName } = globalAssign;
      const passed = secretNames.find((name) => namesVariable(stmt.value, name));
      if (passed !== undefined) {
        throw new Error(
          `The secret ${stmt.variableName} passes the secret ${passed} to its function. ` +
            `A secret's arguments are saved in every checkpoint as plain text, so a secret cannot be one of them. ` +
            `Read ${passed} inside the function instead.`,
        );
      }
      secretNames.push(stmt.variableName);
      const code = secretCode({
        moduleId: deps.moduleId,
        name: stmt.variableName,
        call: deps.processNodeInGlobalInit(stmt.value),
      });
      const handled = (body: TsNode) =>
        handlerName ? ts.withHandler(deps.buildHandlerArrow(handlerName), body) : body;
      secretCallDeclarations.push(code.callDeclaration);
      secretRestoreStatements.push(handled(code.restore));
      globalInitTagged.push({ varName: stmt.variableName, node: handled(code.declare) });
      continue;
    }
    if (globalAssign) {
      const { stmt, handlerName } = globalAssign;
      const valueNode = deps.processNodeInGlobalInit(stmt.value);
      // These statements are emitted inside `__initializeGlobals(__ctx)`
      // (see buildInitializeGlobalsFn below). The function's `__ctx`
      // parameter exposes the canonical store directly, so pass
      // `__ctx.globals` as the receiver — keeping writes on the
      // canonical store regardless of whether the caller installed an
      // ALS frame whose `globals` slot points at a clone. (Bootstrap
      // is the normal caller and pointer-shares the canonical store
      // anyway; this is just defensive against future callers.)
      const setNode = ts.globalSet(
        deps.moduleId,
        stmt.variableName,
        valueNode,
        ts.prop(ts.id("__ctx"), "globals"),
      );
      // The variable takes the tags of the value, as an assignment inside
      // a function does (tagEmitter.ts).
      const tagged = globalInitTags(
        deps.moduleId,
        stmt.variableName,
        valueNode,
        // One global can be assigned twice at top level, so the name of
        // the constant carries the statement's position.
        globalInitTagged.length,
      );
      const setWithTags = ts.statements([...tagged.before, setNode, tagged.after]);
      globalInitTagged.push({
        varName: stmt.variableName,
        node: handlerName
          ? ts.withHandler(deps.buildHandlerArrow(handlerName), setWithTags)
          : setWithTags,
      });
      continue;
    }

    // Bare top-level `<expr> with handler` (the form not caught by
    // `unwrapStaticAssignment` / `unwrapGlobalAssignment` because the
    // wrapped statement isn't an assignment). Without this branch, the
    // `withModifier` falls through to `processNodeInGlobalInit` →
    // `processNode` → `processWithModifier`, which calls
    // `stepPathTracker.currentId()` against an empty stack and throws
    // the cryptic internal invariant `StepPathTracker: currentId()
    // called with empty path` (issue #229). Emit the same lightweight
    // pushHandler/popHandler wrapper that the static/global assignment
    // cases above use — `withHandler` deliberately doesn't need a step
    // id, and `__initializeGlobals` already runs under
    // `runInBootstrapFrame(...)` so the handler stack is live. Resume
    // semantics match the rest of globalInit: this is a fresh-run
    // side effect, not re-executed on interrupt resume.
    if (node.type === "withModifier") {
      const innerStmt = deps.processNodeInGlobalInit(node.statement);
      globalInitTagged.push({
        varName: null,
        node: ts.withHandler(deps.buildHandlerArrow(node.handlerName), innerStmt),
      });
      continue;
    }

    // `static <expression-statement>` at module top level (PR 3). The
    // wrapper is purely a routing marker — unwrap to the inner
    // statement and route it into `staticInitTagged` so it runs once
    // per process in Phase A instead of once per agent run in Phase
    // B. Downstream codegen never sees the wrapper.
    if (node.type === "staticStatement") {
      staticInitTagged.push({
        varName: null,
        node: deps.processNodeInGlobalInit(node.statement),
      });
      continue;
    }

    if (deps.isTopLevelDeclaration(node)) {
      topLevelStatements.push(deps.processNode(node));
    } else {
      // Top-level statements (function calls, etc.) need __ctx access,
      // so they live inside __initializeGlobals.
      globalInitTagged.push({
        varName: null,
        node: deps.processNodeInGlobalInit(node),
      });
    }
  }

  return {
    staticVarNames,
    exportedStaticVarNames,
    staticInitStatements: reorderTagged(staticInitTagged, deps.staticOrder),
    globalInitStatements: reorderTagged(globalInitTagged, deps.globalOrder),
    topLevelStatements,
    topLevelCallbackStatements,
    secretCallDeclarations,
    secretRestoreStatements,
  };
}

/**
 * Apply the topsort plan's `localOrder` to tagged init statements.
 *
 * Bare (unnamed) statements are anchored to their source position —
 * each occupies exactly the slot where it originally appeared. Named
 * statements are placed per the plan, with the k-th name in
 * `localOrder` filling the k-th named slot in source order. This
 * preserves side-effect ordering for patterns like `foo(); const x =
 * ...; bar();` while still letting topsort sequence the named decls.
 *
 * **Invariant (post-Task-4 of the agent-init PR2 stragglers PR):** for
 * user-authored same-file named decls, the plan order is guaranteed by
 * `assertNoIntraFileUseBeforeDef` to match source order — so this loop
 * is a no-op reorder for them. The reorder branch still does real
 * work for re-export wrapper statics synthesized by `resolveReExports`
 * (`static const x = _reexport_x`): wrappers have no user-controlled
 * source position, so the section assembler may freely slot them in
 * dep-first order.
 *
 * No plan → source order, unchanged.
 */
function reorderTagged(
  tagged: { varName: string | null; node: TsNode }[],
  order: string[] | undefined,
): TsNode[] {
  if (!order || order.length === 0) {
    return tagged.map((t) => t.node);
  }
  const byName: Record<string, TsNode> = {};
  for (const { varName, node } of tagged) {
    if (varName) byName[varName] = node;
  }
  // Walk tagged once. Bare slots emit their own node immediately.
  // Named slots are placeholders to be filled from `order` in
  // top-to-bottom order — only names that have a matching tagged
  // node count, so cross-module-only names in `order` are skipped.
  const planNamesInTagged = order.filter((n) => byName[n]);
  const out: TsNode[] = [];
  let namedSlotIdx = 0;
  for (const { varName, node } of tagged) {
    if (varName) {
      const fillName = planNamesInTagged[namedSlotIdx++];
      if (fillName) out.push(byName[fillName]!);
    } else {
      out.push(node);
    }
  }
  return out;
}

/**
 * Detect a top-level statement that registers a callback via the stdlib
 * `callback(name, fn)` function. After the `liftCallbackBlocks`
 * preprocessor runs, block-form callbacks have already been rewritten
 * into named-fn calls of this shape, so this single shape covers both
 * source forms.
 *
 * Handler-wrapped top-level forms — `callback(...) with myHandler` and a
 * `handle { callback(...) } with (...)` block at module scope — are NOT
 * matched here. The `with`-modifier form is rejected at compile time by
 * `assertNoWrappedTopLevelCallbacks` in `liftCallbackBlocks` (it would
 * silently drop on resume). The `handle { ... }` form at module scope
 * is a pre-existing top-level-handle limitation that crashes the
 * typescriptBuilder via `StepPathTracker: currentId() called with empty
 * path`. Until top-level `handle` is supported, register top-level
 * callbacks at module scope without a wrapping handler, or move the
 * registration into a node body where the handle machinery works.
 */
function isTopLevelCallbackCall(node: AgencyNode): boolean {
  return node.type === "functionCall" && node.functionName === "callback";
}

/** If `node` is a `static x = ...` (optionally wrapped in `with handler`), return its parts. */
function unwrapStaticAssignment(
  node: AgencyNode,
): { stmt: Extract<AgencyNode, { type: "assignment" }>; handlerName?: string } | null {
  if (node.type === "assignment" && node.scope === "static") {
    return { stmt: node };
  }
  if (
    node.type === "withModifier" &&
    node.statement.type === "assignment" &&
    node.statement.scope === "static"
  ) {
    return { stmt: node.statement, handlerName: node.handlerName };
  }
  return null;
}

/** If `node` is a `global x = ...` (optionally wrapped in `with handler`), return its parts. */
function unwrapGlobalAssignment(
  node: AgencyNode,
): { stmt: Extract<AgencyNode, { type: "assignment" }>; handlerName?: string } | null {
  if (node.type === "assignment" && node.scope === "global") {
    return { stmt: node };
  }
  if (
    node.type === "withModifier" &&
    node.statement.type === "assignment" &&
    node.statement.scope === "global"
  ) {
    return { stmt: node.statement, handlerName: node.handlerName };
  }
  return null;
}

// ── Assemble ──

export type AssembleSectionsOpts = {
  moduleId: string;
  preprocess: TsNode[];
  importStatements: TsNode[];
  /** Raw string output of `generateImports()`. Already-rendered template. */
  generatedImports: string;
  /** Raw string output of `generateBuiltins()`. Already-rendered template. */
  generatedBuiltins: string;
  toolRegistrations: TsNode[];
  typeAliases: TsNode[];
  staticVarNames: Set<string>;
  exportedStaticVarNames: Set<string>;
  staticInitStatements: TsNode[];
  globalInitStatements: TsNode[];
  topLevelCallbackStatements: TsNode[];
  secretCallDeclarations: TsNode[];
  secretRestoreStatements: TsNode[];
  generatedStatements: TsNode[];
  /** `__registerAlwaysScope(...)` calls, one per tagged effect declaration. */
  alwaysScopeRegistrations: TsNode[];
  postprocess: TsNode[];
  /** JSON-stringified source map, embedded into the generated module. */
  sourceMapJson: string;
  /**
   * Per-phase cross-module dependencies sourced from the topsort plan.
   * For each entry, the generated `__initializeStatic` /
   * `__initializeGlobals` body awaits the corresponding function on
   * that source module before running its own assignments. Together with
   * `reorderTagged` (which orders local statements by topsort) this is
   * what makes Example 1 (`fooStatic = barStatic + "!"`) yield "hello!"
   * instead of throwing the read-before-init trap.
   *
   * Empty / absent when the legacy callers bypass `compileClosure`.
   */
  staticAwaitModules?: { localImport: string; sourceModuleId: string }[];
  globalAwaitModules?: { localImport: string; sourceModuleId: string }[];
  /**
   * Absolute moduleId used as the registry key for
   * `__registerStaticInit` / `__registerGlobalsInit`. Falls back to
   * `moduleId` when the plan didn't supply one (legacy callers); in
   * that case cross-module awaits won't find this module's init in the
   * registry, but the lazy isInitialized guard still keeps things
   * correct for same-module flows.
   */
  registryModuleId?: string;
  /**
   * Plan-driven local init orders. Used purely for the human-readable
   * banner comments above `__initializeStatic` / `__initializeGlobals`
   * — the actual order is already baked into `staticInitStatements` /
   * `globalInitStatements` by `reorderTagged` during partition.
   */
  staticLocalOrder?: string[];
  globalLocalOrder?: string[];
  moduleFingerprint?: { moduleId: string; hash: string };
};

/**
 * Concatenate the per-section outputs into the final generated module,
 * in the canonical order:
 *
 *   preprocess
 *   importStatements
 *   generated imports (template)
 *   generated builtins (template)
 *   tool registrations
 *   type aliases
 *   static-var declarations + __initializeStatic + __getStaticVars (if any)
 *   __initializeGlobals
 *   generated statements
 *   postprocess
 *   __sourceMap export
 */
/** True when `node`, or anything inside it, reads the variable `name`. */
function namesVariable(node: unknown, name: string): boolean {
  if (Array.isArray(node)) {
    return node.some((item) => namesVariable(item, name));
  }
  if (typeof node !== "object" || node === null) {
    return false;
  }
  const record = node as Record<string, unknown>;
  if (record.type === "variableName" && record.value === name) {
    return true;
  }
  return Object.keys(record).some((key) => key !== "loc" && namesVariable(record[key], name));
}

/**
 * The lines around a top-level `name = value` that give the global the
 * tags of `value`, or clear them. `value` is changed in place when it is a
 * call, so build the assignment after calling this.
 */
function globalInitTags(
  moduleId: string,
  name: string,
  value: TsNode,
  position: number,
): { before: TsNode[]; after: TsNode } {
  const record = ts.raw(`__ctx.globals.moduleRecord(${JSON.stringify(moduleId)})`);
  const write = (tags: TsNode) =>
    ts.if(ts.raw("__shadow.on"), ts.call(ts.id("__setTagsAt"), [record, ts.str(name), tags]));
  const call = splitCallTags(value, `__callTags_${position}`);
  if (call !== null) {
    return { before: [call.before], after: write(call.resultTags) };
  }
  const tags = tagsOf(value);
  if (tags === null) {
    return { before: [], after: write(ts.id("undefined")) };
  }
  const held = `__copyTags_${position}`;
  return { before: [heldTags(held, tags)], after: write(ts.id(held)) };
}

export function assembleSections(opts: AssembleSectionsOpts): TsNode {
  const sections: TsNode[] = [];

  sections.push(...opts.preprocess);

  if (opts.importStatements.length > 0) {
    sections.push(ts.statements(opts.importStatements));
  }

  if (opts.generatedImports.trim() !== "") {
    sections.push(ts.raw(opts.generatedImports));
  }

  if (opts.generatedBuiltins.trim() !== "") {
    sections.push(ts.raw(opts.generatedBuiltins));
  }

  if (opts.moduleFingerprint !== undefined) {
    sections.push(
      ts.call(ts.id("__registerModuleFingerprint"), [
        ts.str(opts.moduleFingerprint.moduleId),
        ts.str(opts.moduleFingerprint.hash),
      ]),
    );
  }

  if (opts.toolRegistrations.length > 0) {
    sections.push(ts.statements(opts.toolRegistrations));
  }

  for (const alias of opts.typeAliases) {
    sections.push(alias);
  }

  // Registry id is the absolute path; matches the `sourceModuleId`
  // other modules' `awaitModules` carry. Fall back to `opts.moduleId`
  // (cwd-relative) when no plan provided — that path won't get
  // cross-module awaits, but local init still works.
  const registryId = opts.registryModuleId ?? opts.moduleId;

  // Emit `__initializeStatic` whenever this module has either named
  // static vars OR bare `static <expr>` statements (PR 3). Bare static
  // statements need the same Promise-based once-per-process guard, and
  // other modules whose globals depend on this module's statics still
  // need an `__awaitStaticInit(...)` entry to wait on — even if the
  // dependency is only a side effect, not a value.
  // Effect scopes register at JS-load, before any handler can exist and
  // with no runtime context needed.
  sections.push(...opts.alwaysScopeRegistrations);
  if (opts.staticVarNames.size > 0 || opts.staticInitStatements.length > 0) {
    sections.push(...buildStaticVarSetup(opts));
    sections.push(
      ts.raw(
        `__registerStaticInit(${JSON.stringify(displayModuleId(registryId))}, __initializeStatic);`,
      ),
    );
  }

  // A file that declares secrets: each declaration's call, and the
  // function a resume runs to make those calls again.
  if (opts.secretRestoreStatements.length > 0) {
    sections.push(...opts.secretCallDeclarations);
    sections.push(
      ts.functionDecl(
        "__restoreSecrets",
        [{ name: "__run" }],
        ts.statements(opts.secretRestoreStatements),
        { async: true },
      ),
    );
    sections.push(
      ts.raw(
        `__registerSecretsRestore(${JSON.stringify(displayModuleId(registryId))}, __restoreSecrets);`,
      ),
    );
  }

  sections.push(buildInitializeGlobalsFn(opts));
  // Same idea for globals init.
  sections.push(
    ts.raw(
      `__registerGlobalsInit(${JSON.stringify(displayModuleId(registryId))}, __initializeGlobals);`,
    ),
  );

  sections.push(buildRegisterTopLevelCallbacksFn(opts));
  // And for top-level callbacks, so imported modules' registrations
  // run too (the runtime driver iterates this registry).
  sections.push(
    ts.raw(
      `__registerCallbacksInit(${JSON.stringify(displayModuleId(registryId))}, __registerTopLevelCallbacks);`,
    ),
  );

  sections.push(ts.statements(opts.generatedStatements));

  if (opts.postprocess.length > 0) {
    sections.push(ts.statements(opts.postprocess));
  }

  sections.push(ts.raw(`export const __sourceMap = ${opts.sourceMapJson};`));

  return ts.statements(sections);
}

/**
 * Build the leading banner-comment block for `__initializeStatic` /
 * `__initializeGlobals`. Surfaces, in two human-readable lines, the
 * plan-driven decisions baked into the function body: which other
 * modules' init must complete before this one (cross-module awaits),
 * and the order this module's own decls are assigned in (local
 * order). Both lists are shown cwd-relative for readability.
 *
 * Lets a reviewer skim a generated module and see exactly what the
 * topsort decided without re-deriving it from the body.
 */
function buildInitBanner(
  phase: "static" | "global",
  localOrder: string[],
  awaitModules: string[],
): TsNode[] {
  if (localOrder.length === 0 && awaitModules.length === 0) return [];
  const awaitsLine =
    awaitModules.length > 0 ? awaitModules.map(displayModuleId).join(", ") : "(none)";
  const localLine = localOrder.length > 0 ? localOrder.join(" → ") : "(none)";
  return [
    ts.comment(`Init plan (${phase} phase):`),
    ts.comment(`  awaits (cross-module): ${awaitsLine}`),
    ts.comment(`  local order:           ${localLine}`),
  ];
}

/**
 * Emit:
 *   let __staticInitPromise = null
 *   [export] let x        ←─── one per static var
 *   async function __initializeStatic(__ctx) {
 *     if (__staticInitPromise) return __staticInitPromise
 *     __staticInitPromise = (async () => { …staticInitStatements })()
 *     return __staticInitPromise
 *   }
 *   function __getStaticVars() { return { x, … } }
 *   __globalCtx.getStaticVars = __getStaticVars;
 */
function buildStaticVarSetup(opts: AssembleSectionsOpts): TsNode[] {
  const out: TsNode[] = [];
  // Initialize each static `let` to the sentinel `__UNINIT_STATIC`
  // so that any read of the variable before its initializer has run
  // is caught by the `__readStatic` wrapper (emitted around static
  // reads by the pretty-printer). Without this initializer the
  // binding would be `undefined`, which collides with legitimate user
  // values and produced silent bugs like `fooStatic = barStatic + "!"`
  // evaluating to `"undefined!"` when bar's init had not yet run.
  const sentinel = ts.id("__UNINIT_STATIC");
  const staticLetDecls = [...opts.staticVarNames].map((name) =>
    opts.exportedStaticVarNames.has(name)
      ? ts.export(ts.letDecl(name, sentinel))
      : ts.letDecl(name, sentinel),
  );

  out.push(ts.statements([ts.letDecl("__staticInitPromise", ts.raw("null")), ...staticLetDecls]));

  // Promise-based guard: concurrent callers await the same init promise.
  // Body starts with awaits on any modules whose statics are
  // referenced by this module's static initializers — topsort guarantees
  // those dependencies have no cycles, so the await chain terminates.
  // Local assignments then run in topsort-order (sectionAssembler's
  // `reorderTagged` did that ordering during partition).
  const awaitPrelude = (opts.staticAwaitModules ?? []).map((m) =>
    ts.raw(`await __awaitStaticInit(${JSON.stringify(displayModuleId(m.sourceModuleId))}, __run);`),
  );
  out.push(
    ts.functionDecl(
      "__initializeStatic",
      [{ name: "__run" }],
      ts.statements([
        ts.raw("const __ctx = __run.ctx;"),
        ...buildInitBanner(
          "static",
          opts.staticLocalOrder ?? [],
          (opts.staticAwaitModules ?? []).map((m) => m.sourceModuleId),
        ),
        ts.if(ts.id("__staticInitPromise"), ts.return(ts.id("__staticInitPromise"))),
        ts.assign(
          ts.id("__staticInitPromise"),
          ts.iife({
            async: true,
            body: [...awaitPrelude, ...opts.staticInitStatements],
          }),
        ),
        ts.return(ts.id("__staticInitPromise")),
      ]),
      { async: true },
    ),
  );

  const staticVarObj = ts.obj([...opts.staticVarNames].map((n) => ts.set(n, ts.id(n))));
  out.push(
    ts.statements([
      ts.functionDecl("__getStaticVars", [], ts.return(staticVarObj)),
      ts.assign(ts.prop(ts.runtime.globalCtx, "getStaticVars"), ts.id("__getStaticVars")),
    ]),
  );

  return out;
}

/**
 * Emit:
 *   async function __initializeGlobals(__ctx) {
 *     __ctx.globals.markInitialized(moduleId)
 *     [await __initializeStatic(__ctx)]  ← only if there are static vars
 *     [await __ctx.writeStaticStateToTrace(__globalCtx.getStaticVars())]
 *     …globalInitStatements
 *   }
 */
function buildInitializeGlobalsFn(opts: AssembleSectionsOpts): TsNode {
  // Inside this function body `__ctx` is the parameter (no ALS frame
  // installed by the caller), so every receiver must be `ts.id("__ctx")`
  // — NOT `ts.runtime.ctx` (which is now the `__ctx()` accessor and
  // would read from ALS instead of the parameter).
  const ctxParam = ts.id("__ctx");
  const body: TsNode[] = [
    ts.raw("const __ctx = __run.ctx;"),
    ...buildInitBanner(
      "global",
      opts.globalLocalOrder ?? [],
      (opts.globalAwaitModules ?? []).map((m) => m.sourceModuleId),
    ),
    // Idempotence guard: Phase B runs once per execCtx. The closure-
    // wide bootstrap loop in `runNode` iterates every registered
    // module, and other modules' `__initializeGlobals` prelude also
    // `await __awaitGlobalsInit(...)` for any module they depend on
    // — without this guard those overlapping calls would each re-run
    // the body, double-executing top-level globals and bare
    // statements. Same per-execCtx flag that the per-function lazy
    // guard already checks; safe and cheap.
    ts.if(
      ts.methodCall(ts.prop(ctxParam, "globals"), "isInitialized", [ts.str(opts.moduleId)]),
      ts.return(),
    ),
    // Mark this module as initialized BEFORE running init statements.
    // This prevents infinite recursion when a global init expression
    // calls a function defined in the same module (which would trigger
    // __initializeGlobals again via the isInitialized check).
    ts.methodCall(ts.prop(ctxParam, "globals"), "markInitialized", [ts.str(opts.moduleId)]),
  ];

  // Always run this module's static init before its global init when
  // the module emitted an `__initializeStatic` at all (named static
  // vars OR bare `static <expr>` statements). The Promise-based guard
  // in `__initializeStatic` makes the call cheap on the second-plus
  // run; the first run is what bare static statements rely on for
  // their once-per-process semantics.
  if (opts.staticVarNames.size > 0 || opts.staticInitStatements.length > 0) {
    body.push(ts.awaitCall(ts.id("__initializeStatic"), [ts.id("__run")]));
  }
  if (opts.staticVarNames.size > 0) {
    body.push(
      ts.awaitMethodCall(ctxParam, "writeStaticStateToTrace", [
        ts.methodCall(ts.runtime.globalCtx, "getStaticVars"),
      ]),
    );
  }

  // Await per-phase imported modules' globals init. Same logic as the
  // static prelude — topsort guarantees no cycles among the awaits.
  for (const m of opts.globalAwaitModules ?? []) {
    body.push(
      ts.raw(
        `await __awaitGlobalsInit(${JSON.stringify(displayModuleId(m.sourceModuleId))}, __run);`,
      ),
    );
  }

  body.push(...opts.globalInitStatements);

  return ts.functionDecl("__initializeGlobals", [{ name: "__run" }], ts.statements(body), {
    async: true,
  });
}

/**
 * Emit:
 *   async function __registerTopLevelCallbacks(__ctx) {
 *     …topLevelCallbackStatements
 *   }
 *
 * The body is append-only: the single `__ctx.topLevelCallbacks = []`
 * reset lives in the runtime driver `__initAllRegisteredCallbacks`,
 * which clears once and then runs every registered module's function.
 * Resetting here would make each imported module wipe the previous
 * module's registrations. Always emitted (even when empty) so every
 * module has a registry entry and the driver needs no no-callbacks
 * special case.
 */
function buildRegisterTopLevelCallbacksFn(opts: AssembleSectionsOpts): TsNode {
  // Same parameter-context rule as buildInitializeGlobalsFn — `__ctx`
  // here is the function parameter, not an ALS-installed value.
  const body: TsNode[] = [ts.raw("const __ctx = __run.ctx;"), ...opts.topLevelCallbackStatements];
  return ts.functionDecl("__registerTopLevelCallbacks", [{ name: "__run" }], ts.statements(body), {
    async: true,
  });
}
