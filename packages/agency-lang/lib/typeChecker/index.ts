import { color } from "@/utils/termcolors.js";
import type { CompilationUnit, ImportedFunctionSignature } from "../compilationUnit.js";
import type { InterruptEffect } from "../symbolTable.js";
import type { Capability } from "../host/host.js";
import {
  GLOBAL_SCOPE_KEY,
  ScopedTypeAliases,
  scopeKey,
  buildCompilationUnit,
} from "../compilationUnit.js";
import { AgencyConfig } from "../config/config.js";
import {
  AgencyProgram,
  FunctionDefinition,
  GraphNodeDefinition,
  TypeAliasEntry,
  VariableType,
  FunctionParameter,
} from "../types.js";
import type { SourceLocation } from "../types/base.js";
import { TypeCheckError, TypeCheckResult, TypeCheckerContext } from "./types.js";
import { validateTypeReferences } from "./validate.js";
import { applySuppressions, parseSuppressions } from "./suppression.js";
import { inferReturnTypes } from "./inference.js";
import { buildScopes } from "./scopes.js";
import { desugarGuardsInBody } from "../preprocessors/guardDesugar.js";
import { decoratorLookup, desugarDecorators } from "../preprocessors/decoratorDesugar.js";
import { checkCastPositions } from "./castPositions.js";
import { checkUnwraps } from "./unwrapChecks.js";
import { asyncRefusals } from "./asyncChecks.js";
import { gotoRefusals } from "./gotoChecks.js";
import { buildFlowGraphs } from "./flowBuilder.js";
import { checkScopes } from "./checker.js";
import { isAssignable as _isAssignable } from "./assignability.js";
import { inferReturnTypeFor } from "./inference.js";
import { effectiveReturnType } from "./validation.js";
import {
  analyzeInterruptsFromScopes,
  analyzeCapabilitiesFromScopes,
  buildInterruptCallGraph,
  checkUnhandledInterruptWarnings,
  checkCallbackBodyInterrupts,
} from "./interruptAnalysis.js";
import { checkFinalizeBlocks } from "./finalizeChecks.js";
import { checkThreadValueReturns } from "./threadValueReturns.js";
import { checkAllRaises } from "./functionTypeRaises.js";
import { checkMatchExhaustiveness } from "./matchExhaustiveness.js";
import { computeMatchExprTypes } from "./matchExprTypes.js";
import { checkDefiniteReturns } from "./definiteReturns.js";
import { checkConflictingMarkers } from "./conflictingMarkers.js";
import { checkPublicNodes } from "./publicNodes.js";
import { checkParamDefaultOrder } from "./paramDefaultOrder.js";
import { checkDecoratorDefs } from "./decoratorDefs.js";
import { checkTemplateHoles } from "./templateHoles.js";
import { checkTemplateNames } from "./templateNames.js";
import { checkTopLevelStatements } from "./topLevelStatements.js";
import { refineInlineHandlerParams } from "./handlerParamTyping.js";
import { declareFinalizeBinders } from "./finalizeBinder.js";
import { checkEffectPayloads, buildEffectRegistry } from "./effectPayloadCheck.js";
import { checkPlatformCapabilities } from "./platformCheck.js";
import { checkCapabilitiesTags } from "./capabilitiesCheck.js";
import type { SymbolTable } from "../symbolTable.js";
import { isNonTemplatedStdlib } from "../importPaths.js";
import * as path from "node:path";
import { checkUndefinedFunctions } from "./undefinedFunctionDiagnostic.js";
import { checkMissingImports } from "./missingImportDiagnostic.js";
import { checkUndefinedVariables } from "./undefinedVariableDiagnostic.js";
import { checkSandboxNames } from "./sandboxNameCheck.js";
import { codeFromStringRefusals } from "./codeFromStrings.js";
import { collectProgramShadowing } from "./shadowing.js";
import { checkToolBlockBindings } from "./toolBlockBinding.js";
import { RESERVED_FUNCTION_NAMES } from "./resolveCall.js";
import { RESERVED_GENERIC_NAMES } from "./builtinGenerics.js";
import { validateStaticInit } from "./validateStaticInit.js";
import { checkParameterRedeclarations } from "./paramRedeclaration.js";
import { checkValueArgReferences } from "./valueArgReferences.js";
import { walkNodes } from "../utils/node.js";
import { diagnostic } from "./diagnostics.js";
import { hostReturnOf } from "./expectedFunctionReturn.js";
import { ANY_T } from "./primitives.js";
import { aliasIsItsOwnMember } from "./selfMemberAliases.js";

export type { TypeCheckError, TypeCheckResult } from "./types.js";

/** Type-alias names that resolve to built-in types. */
const RESERVED_TYPE_NAMES = new Set<string>([
  "Result",
  "Success",
  "Failure",
  // `keyof` is a keyword in type position; an alias with this name would
  // silently change how annotations parse.
  "keyof",
  ...RESERVED_GENERIC_NAMES,
]);

export class TypeChecker {
  private program: AgencyProgram;
  private config: AgencyConfig;
  private scopedTypeAliases: ScopedTypeAliases = new ScopedTypeAliases();
  /** The names of the aliases declared in this file that listed themselves
   *  in their own union. See neutralizeSelfMemberAliases. */
  private selfMemberAliases: string[] = [];
  private currentScopeKey: string = GLOBAL_SCOPE_KEY;
  private functionDefs: Record<string, FunctionDefinition> = {};
  private nodeDefs: Record<string, GraphNodeDefinition> = {};
  private importedFunctions: Record<string, ImportedFunctionSignature> = {};
  private jsImportedNames: Record<string, true> = {};
  private interruptEffectsByFunction: Record<string, InterruptEffect[]> = {};
  private unansweredEffectsByFunction: Record<string, InterruptEffect[]> = {};
  private capabilitiesByFunction: Record<string, Capability[]> = {};
  private symbolTable?: SymbolTable;
  private currentFile?: string;
  private errors: TypeCheckError[] = [];
  private inferredReturnTypes: Record<string, VariableType> = {};
  private inferringReturnType = new Set<string>();
  private sourceText: string | undefined;

  constructor(program: AgencyProgram, config: AgencyConfig = {}, info?: CompilationUnit) {
    // Two lowerings run BEFORE any checking, so every existing rule
    // applies to the lowered shape with no construct-specific cases.
    // Both mutate in place and both are idempotent, because the compile
    // pipeline runs them again in TypescriptPreprocessor.
    //
    // Decorators first: a `@name(...)` tag on a def becomes `return
    // name(...) { body }` (decoratorDesugar.ts). The compilation unit is
    // built before it so the lookup can tell whether the decorator takes
    // the `call` record; the unit holds the same def objects, so the
    // in-place body rewrite is what the checker sees.
    //
    // Guards second: `guard(...) { }` becomes the legacy `_guard(...)`
    // call + block-argument shape, so block return exclusion, saveDraft
    // draft typing, finalize attachment, flow narrowing, and the effect
    // machinery (_guard declares `raises <std::guard>`) all apply. Guards
    // go after decorators so a return-position guard inside a decorated
    // body is met inside a block argument, where it gets no yield stamp;
    // stamped with the def's return type it would be wrong, since inside
    // the block a `return` yields to the decorator, not the def. The
    // synthesizer's `_guard` case restores the construct's Result<T>
    // precision on top of this shape.
    const resolved = info ?? buildCompilationUnit(program);
    desugarDecorators(
      program,
      decoratorLookup(resolved.functionDefinitions, resolved.importedFunctions),
    );
    program.nodes = desugarGuardsInBody(program.nodes) as typeof program.nodes;
    this.program = program;
    this.config = config;
    this.scopedTypeAliases = resolved.typeAliases.clone();
    this.selfMemberAliases = this.neutralizeSelfMemberAliases();
    this.functionDefs = { ...resolved.functionDefinitions };
    this.nodeDefs = Object.fromEntries(resolved.graphNodes.map((n) => [n.nodeName, n]));
    this.importedFunctions = { ...resolved.importedFunctions };
    this.jsImportedNames = { ...resolved.jsImportedNames };
    this.interruptEffectsByFunction = resolved.interruptEffectsByFunction ?? {};
    this.unansweredEffectsByFunction = resolved.unansweredEffectsByFunction ?? {};
    this.capabilitiesByFunction = resolved.capabilitiesByFunction ?? {};
    this.symbolTable = resolved.symbolTable;
    this.currentFile = resolved.fromFile;
    this.sourceText = resolved.sourceText;
  }

  private get typeAliases(): Record<string, TypeAliasEntry> {
    return this.scopedTypeAliases.visibleIn(this.currentScopeKey);
  }

  private withScope<T>(key: string, fn: () => T): T {
    const prev = this.currentScopeKey;
    this.currentScopeKey = key;
    try {
      return fn();
    } finally {
      this.currentScopeKey = prev;
    }
  }

  private makeContext(): TypeCheckerContext {
    const ctx: TypeCheckerContext = {
      programNodes: this.program.nodes,
      scopedTypeAliases: this.scopedTypeAliases,
      currentScopeKey: this.currentScopeKey,
      functionDefs: this.functionDefs,
      nodeDefs: this.nodeDefs,
      importedFunctions: this.importedFunctions,
      jsImportedNames: this.jsImportedNames,
      interruptEffectsByFunction: this.interruptEffectsByFunction,
      capabilitiesByFunction: this.capabilitiesByFunction,
      symbolTable: this.symbolTable,
      currentFile: this.currentFile,
      errors: this.errors,
      inferredReturnTypes: this.inferredReturnTypes,
      inferringReturnType: this.inferringReturnType,
      matchExprTypes: {},
      matchExprYieldTypes: {},
      config: this.config,
      getTypeAliases: () => this.typeAliases,
      withScope: <T>(key: string, fn: () => T): T => this.withScope(key, fn),
      inferReturnTypeFor: (name, def) => inferReturnTypeFor(name, def, ctx),
    };
    return ctx;
  }

  check(): TypeCheckResult {
    this.errors = [];
    const ctx = this.makeContext();

    const aliasDeclLocs = this.collectAliasDeclLocs();

    for (const alias of this.selfMemberAliases) {
      this.errors.push(
        diagnostic("typeAliasIsItsOwnMember", { alias }, aliasDeclLocs[alias] ?? null),
      );
    }

    // Validate type alias references
    for (const [sk, scopeAliases] of this.scopedTypeAliases.scopes()) {
      this.withScope(sk, () => {
        for (const [name, entry] of Object.entries(scopeAliases)) {
          // An alias that came through an import was checked in the module
          // that declares it, against that module's imports, not this one's.
          if (entry.importedFrom !== undefined || entry.pulledFrom !== undefined) {
            continue;
          }
          // Type parameters declared on a generic alias are in scope inside
          // its own body. Add them to the visible alias set as opaque entries
          // so references like `T` don't get flagged as undefined.
          const localAliases: Record<string, TypeAliasEntry> = {
            ...this.typeAliases,
          };
          if (entry.typeParams) {
            for (const p of entry.typeParams) {
              localAliases[p.name] = {
                body: { type: "typeAliasVariable", aliasName: p.name },
              };
            }
            // Defaults must come after all required parameters.
            let seenDefault = false;
            for (const p of entry.typeParams) {
              if (p.default) {
                seenDefault = true;
              } else if (seenDefault) {
                this.errors.push(
                  diagnostic(
                    "typeParamDefaultOrder",
                    { param: p.name, alias: name },
                    aliasDeclLocs[name] ?? null,
                  ),
                );
              }
            }
          }
          validateTypeReferences(entry.body, name, localAliases, this.errors);
        }
      });
    }

    // Warn on local definitions that shadow imported functions/nodes.
    // functionDefs and nodeDefs are mutually exclusive by construction
    // (a name is parsed as one or the other, never both).
    const shadowWarning = (name: string, loc: SourceLocation | undefined) =>
      this.errors.push(diagnostic("shadowsImportedFunction", { name }, loc ?? null));
    for (const [name, def] of Object.entries(this.functionDefs)) {
      if (this.importedFunctions[name]) shadowWarning(name, def.loc);
    }
    for (const [name, def] of Object.entries(this.nodeDefs)) {
      if (this.importedFunctions[name]) shadowWarning(name, def.loc);
    }

    // Reserve names baked into the language. The synth pipeline relies
    // on `success(x)` and `failure(msg)` parameterizing ResultType, and on
    // `Result` being the built-in type. Allowing user definitions of these
    // names would silently change semantics.
    //
    // Exempt the non-templated stdlib prelude (`std::index`): it is the
    // canonical *definition* site of these built-ins (e.g. `export def
    // callback(...)`), so its own declarations must be allowed. Without this,
    // typechecking the prelude reports AG4002 against its own `callback`, and
    // because the prelude is auto-imported everywhere that failure cascades
    // into every file's typecheck step.
    const isPreludeSource = this.currentFile
      ? isNonTemplatedStdlib(path.resolve(this.currentFile))
      : false;
    const reservedFn = (name: string, loc: SourceLocation | undefined) =>
      this.errors.push(diagnostic("reservedBuiltinRedefined", { name }, loc ?? null));
    if (!isPreludeSource) {
      for (const [name, def] of Object.entries(this.functionDefs)) {
        if (RESERVED_FUNCTION_NAMES.has(name)) reservedFn(name, def.loc);
      }
      for (const [name, def] of Object.entries(this.nodeDefs)) {
        if (RESERVED_FUNCTION_NAMES.has(name)) reservedFn(name, def.loc);
      }
    }
    for (const [, aliases] of this.scopedTypeAliases.scopes()) {
      for (const name of Object.keys(aliases)) {
        if (RESERVED_TYPE_NAMES.has(name)) {
          this.errors.push(
            diagnostic("reservedBuiltinTypeRedefined", { name }, aliasDeclLocs[name] ?? null),
          );
        }
      }
    }

    // Reserved names cannot be `let`/`const` / `static const` declared
    // either. The variable would be unusable as a function (e.g. `schema(X)`
    // always parses as a SchemaExpression regardless of scope), and shadowing
    // primitives like `success`/`failure` silently changes semantics.
    // Walk every assignment in the program — top-level and inside function /
    // graphNode bodies — and check the variable name. Only fires on actual
    // declarations (where `declKind` is set), not reassignments.
    for (const { node } of walkNodes(this.program.nodes)) {
      if (isPreludeSource) break;
      if (node.type !== "assignment") continue;
      if (!node.declKind) continue;
      if (RESERVED_FUNCTION_NAMES.has(node.variableName)) {
        this.errors.push(
          diagnostic("reservedBuiltinRedefined", { name: node.variableName }, node.loc ?? null),
        );
      }
    }

    this.checkValidatedParamReturns();
    this.checkExpectedFunctionReturns();
    this.checkParameterAliases();
    this.checkDocStringParams();

    // Infer return types
    inferReturnTypes(ctx);

    // Build scopes (collects variable types and checks assignments)
    const scopes = buildScopes(ctx);

    // Analyze interrupts (pure — returns transitive effect sets and pushes
    // no diagnostics; the ctx.errors sites in interruptAnalysis.ts belong to the
    // consumer passes below). Moved ahead of flow/checkScopes so the handler-param
    // refinement can run before field-access checking.
    const interruptEffectsByFunction = analyzeInterruptsFromScopes(scopes, ctx);
    // The same walk for what each callable needs from the host, seeded from
    // its own @capabilities tag instead of its raises.
    const capabilitiesByFunction = analyzeCapabilitiesFromScopes(scopes, ctx);

    // Build the ambient effect→payload registry ONCE and share it with both
    // the handler-param refinement (below) and checkEffectPayloads below. Building
    // it once avoids double-reporting payload conflicts.
    const effectRegistry = buildEffectRegistry(ctx);

    // H3: re-type each eligible inline handler param `e` as a per-effect
    // discriminated union carrying that effect's declared payload as `data`.
    // MUST run before checkScopes so `e.data` usage sites narrow correctly.
    refineInlineHandlerParams(scopes, interruptEffectsByFunction, ctx, effectRegistry);

    // Declare `finalize as <name>` binders (typed T | null) before the flow
    // build, for the same reason as the handler-param retype above.
    declareFinalizeBinders(scopes, ctx);

    // Build the flow graph AFTER the param retype so the oracle is seeded with
    // the refined `e` from the start. (Ordering kept for oracle-seeding
    // quality; since the generation counter, a post-flow retype would also be
    // sound — the declare would bump the generation and the memo would
    // self-invalidate.)
    buildFlowGraphs(scopes, ctx);

    // Compute the value type of every expression-position `match` (union of
    // its matchYield types). Runs AFTER buildFlowGraphs so yield synthesis sees
    // flow-narrowed bindings (e.g. `"a" => e.val` under a discriminant match),
    // and before checkScopes so the `__matchval_<id>` synth hook and the
    // `matchExprSource` assignment check can read the results. Patches each
    // consumer variable's scope entry AND its eagerly-snapshotted `assign` flow
    // node with the computed union.
    computeMatchExprTypes(scopes, ctx);

    // Check function calls, return types, and expressions. `e.data` is now
    // payload-typed → narrowing on `e.effect` makes `e.data` concrete here.
    checkScopes(scopes, ctx);

    // Build the per-function interrupt call graph used by
    // `agency interrupts` for static handler-set analysis. The
    // existing analyzeInterruptsFromScopes pass continues to compute
    // transitive kinds; this is purely additive structural info.
    const interruptCallGraph = buildInterruptCallGraph(scopes, ctx);

    // Check for unhandled interrupt warnings (uses transitive results)
    checkUnhandledInterruptWarnings(scopes, interruptEffectsByFunction, ctx);

    // Reject `interrupt` inside any callback body. Callbacks fire as
    // side effects; their body cannot pause execution.
    checkCallbackBodyInterrupts(scopes, interruptEffectsByFunction, ctx);
    checkFinalizeBlocks(scopes, interruptEffectsByFunction, ctx);
    checkThreadValueReturns(scopes, ctx);

    // Verify declared `raises` clauses (on def/node and on function types) are
    // not exceeded by the values' inferred effect sets.
    checkAllRaises(scopes, interruptEffectsByFunction, ctx);

    // Check interrupt payloads against `effect` declarations (shared registry).
    checkEffectPayloads(scopes, ctx, effectRegistry);

    // The @capabilities tag: known names, once, on a def or a node.
    checkCapabilitiesTags(ctx);

    // Every node and exported function against the platform's capabilities
    // (config.platform). Nothing to do for Node, which has all of them.
    if ((this.config.platform ?? "node") !== "node") {
      checkPlatformCapabilities(scopes, capabilitiesByFunction, interruptCallGraph, ctx);
    }

    // Match exhaustiveness over closed value types.
    checkMatchExhaustiveness(scopes, ctx);

    // Definite-return: a function with a non-void return type must `return`
    // on every path. Reads the per-scope terminal flow node from buildFlowGraphs.
    checkDefiniteReturns(scopes, ctx);

    // A function cannot be both destructive and idempotent.
    checkConflictingMarkers(ctx);
    // Only `tools` and `chat` may be public, with fixed parameters.
    checkPublicNodes(ctx);
    checkCastPositions(ctx);
    checkUnwraps(scopes, ctx);
    // Where `async f()` cannot go (AG1026 to AG1033). Tree-only, like the
    // unwrap refusals, and called from the compile path too.
    ctx.errors.push(...asyncRefusals(ctx.programNodes));
    // A `goto` inside a block (AG1036). Tree-only too.
    ctx.errors.push(...gotoRefusals(ctx.programNodes));

    // Defaulted parameters must come last (positional binding makes a
    // required-after-defaulted parameter silently unfillable).
    checkParamDefaultOrder(ctx);
    checkDecoratorDefs(ctx);

    // Template holes: an expression hole in a position that supplies no
    // type must carry an inline annotation (AG8002).
    checkTemplateHoles(ctx);

    // A template can only use names it declares or imports itself (AG8015).
    checkTemplateNames(ctx);

    // Top-level code is initialization: it may establish something but not
    // control anything (AG3017, AG3018).
    checkTopLevelStatements(ctx);

    // Check for undefined function calls (config-controlled severity).
    checkUndefinedFunctions(scopes, ctx);

    // Error on plain imports that don't resolve to a real export.
    checkMissingImports(ctx);

    // Check for undefined variable references (config-controlled severity).
    checkUndefinedVariables(scopes, ctx);

    // --agency-only: refuse the capability positions the two general passes
    // do not reach (new-expression callees, the constructor/prototype walk,
    // and names in tag arguments / default parameter values).
    checkSandboxNames(ctx);

    // `eval` and `Function` are refused in every program, flag or no flag.
    ctx.errors.push(
      ...codeFromStringRefusals(ctx.programNodes, [
        ...Object.keys(ctx.functionDefs),
        ...Object.keys(ctx.nodeDefs),
        ...Object.keys(ctx.importedFunctions),
        ...Object.keys(ctx.jsImportedNames ?? {}),
        ...collectProgramShadowing(ctx.programNodes).importedNodeNames,
      ]),
    );

    // Tool-position binding validator: at every llm(...) call site
    // with a statically-known tools array, require every function-typed
    // parameter to be bound (error) or warn when an optional one is left
    // dropped. See lib/typeChecker/toolBlockBinding.ts for the helpers
    // and docs/superpowers/specs/2026-06-03-tool-params-blocks-and-variadics-design.md §4.2(e).
    checkToolBlockBindings(this.program, ctx);

    // Validate static initializers + `static <bare>` statements.
    // Direct-only checks against the Phase A surface — per-run-only
    // primitive calls (e.g. `llm()`, `interrupt()`) and obvious
    // post-declaration mutations of statics. Cross-module global
    // reads from statics are caught earlier by `compileClosure`'s
    // `rejectStaticReferencesGlobal`, which has access to the full
    // import closure.
    validateStaticInit(this.program, this.errors, this.unansweredEffectsByFunction);

    // A `let`/`const` may not reuse a parameter name: the generated code
    // would keep reading the parameter slot (issue #717).
    checkParameterRedeclarations(ctx);

    // A value argument to a value-parameterized type must be a name the
    // generated validator can reach (issue #441).
    checkValueArgReferences(scopes, ctx);

    this.stampFileOnErrors();

    return {
      errors: this.applySuppressions(this.deduplicateErrors()),
      scopes,
      interruptEffectsByFunction,
      capabilitiesByFunction,
      interruptCallGraph,
      flowEnv: ctx.flowEnv,
    };
  }

  /** Validated params let a function short-circuit with a failure before
   *  the body runs. An explicit non-Result return type contradicts that.
   *  (Unannotated returns are auto-wrapped during inference instead.) */
  private checkValidatedParamReturns(): void {
    const checkOne = (name: string, def: FunctionDefinition | GraphNodeDefinition) => {
      if (!def.parameters.some((p) => p.validated)) return;
      if (!def.returnType) return;
      const effective = effectiveReturnType(def);
      if (effective && effective.type !== "resultType") {
        const kind = def.type === "function" ? "Function" : "Node";
        // {kind} is a closed enum value (Function | Node), not phrasing —
        // allowed as a param per the sweep recipe.
        this.errors.push(
          diagnostic("validatedParamsRequireResult", { kind, name }, def.loc ?? null),
        );
      }
    };
    for (const [name, def] of Object.entries(this.functionDefs)) {
      checkOne(name, def);
    }
    for (const [name, def] of Object.entries(this.nodeDefs)) {
      checkOne(name, def);
    }
  }

  /** The host returns a plain value, which is wrapped when the declaration
   *  returns a `Result`. A union with a `Result` in it leaves that open. */
  private checkExpectedFunctionReturns(): void {
    for (const [name, def] of Object.entries(this.functionDefs)) {
      if (def.markers?.expected !== true) continue;
      if (hostReturnOf(def.returnType, this.typeAliases) !== "mixed") continue;
      this.errors.push(diagnostic("expectedReturnMixesResult", { name }, def.loc ?? null));
    }
  }

  /** Every name and alias in a def's signature must be distinct, so a key
   *  a caller writes names one parameter. Only defs can carry aliases (the
   *  parser refuses them on nodes), so only defs are checked. */
  private checkParameterAliases(): void {
    for (const [fn, def] of Object.entries(this.functionDefs)) {
      type Taken = { key: string; param: FunctionParameter; alias?: string };
      const taken: Taken[] = def.parameters.flatMap((param) => [
        { key: param.name, param },
        ...(param.aliases ?? []).map((alias) => ({ key: alias, param, alias })),
      ]);
      // The first key that appears twice where at least one of the two is
      // an alias. Two parameters with the same name are someone else's
      // error.
      const repeat = taken.find((entry, index) =>
        taken
          .slice(0, index)
          .some(
            (earlier) =>
              earlier.key === entry.key &&
              (earlier.alias !== undefined || entry.alias !== undefined),
          ),
      );
      if (!repeat) continue;
      const earlier = taken.find((entry) => entry.key === repeat.key)!;
      const aliasEntry = repeat.alias !== undefined ? repeat : earlier;
      const otherEntry = aliasEntry === repeat ? earlier : repeat;
      this.errors.push(
        diagnostic(
          "parameterAliasCollision",
          {
            param: aliasEntry.param.name,
            fn,
            alias: aliasEntry.key,
            other: otherEntry.param.name,
          },
          def.loc ?? null,
        ),
      );
    }
  }

  /** Doc strings must not interpolate function/node parameters. The
   *  description is built when the tool object is constructed at module
   *  load time — long before the function is ever called — so parameter
   *  values are simply not bound yet. Catch the obvious case here:
   *  `${param}` as a top-level interpolation expression. */
  private checkDocStringParams(): void {
    const checkOne = (def: FunctionDefinition | GraphNodeDefinition) => {
      if (!def.docString) return;
      const paramNames = def.parameters.map((p) => p.name);
      for (const seg of def.docString.segments) {
        if (
          seg.type === "interpolation" &&
          seg.expression.type === "variableName" &&
          paramNames.includes(seg.expression.value)
        ) {
          this.errors.push(
            diagnostic(
              "docStringParamInterpolation",
              { param: seg.expression.value },
              seg.loc ?? def.docString.loc ?? null,
            ),
          );
        }
      }
    };
    for (const def of Object.values(this.functionDefs)) {
      checkOne(def);
    }
    for (const def of Object.values(this.nodeDefs)) {
      checkOne(def);
    }
  }

  /** Locations of locally-declared type aliases, for diagnostics raised
   *  from the alias TABLE (which carries no locs). Imported aliases are not
   *  in program.nodes and resolve to null (file-level diagnostic). Keyed by
   *  bare name: a same-named alias in another scope wins last-visited, so a
   *  diagnostic can anchor on the wrong (same-file) declaration — accepted
   *  imprecision, still strictly better than no location. */
  /**
   * Find every alias that lists itself as a member of its own union, such
   * as `type A = number | A`, and make its body `any` in this checker's
   * copy of the alias table. Resolving such an alias never ends, so this
   * runs before anything resolves a type, and every later walk is safe
   * without a cycle guard of its own. Returns the names declared in this
   * file, which `check` reports. An imported one is reported by the file
   * that declares it.
   */
  private neutralizeSelfMemberAliases(): string[] {
    const found: { scopeKey: string; name: string; declaredHere: boolean }[] = [];
    for (const [scopeKey, scopeAliases] of this.scopedTypeAliases.scopes()) {
      const visible = this.scopedTypeAliases.visibleIn(scopeKey);
      for (const [name, entry] of Object.entries(scopeAliases)) {
        if (aliasIsItsOwnMember(name, visible)) {
          const declaredHere = entry.importedFrom === undefined && entry.pulledFrom === undefined;
          found.push({ scopeKey, name, declaredHere });
        }
      }
    }
    for (const { scopeKey, name } of found) {
      this.scopedTypeAliases.replaceBody(scopeKey, name, ANY_T);
    }
    return found.filter((alias) => alias.declaredHere).map((alias) => alias.name);
  }

  private collectAliasDeclLocs(): Record<string, SourceLocation> {
    const aliasDeclLocs: Record<string, SourceLocation> = Object.create(null);
    for (const { node } of walkNodes(this.program.nodes)) {
      if (node.type === "typeAlias" && node.loc) {
        aliasDeclLocs[node.aliasName] = node.loc;
      }
    }
    return aliasDeclLocs;
  }

  /** Stamp the source file onto every diagnostic, once. One checker instance
   *  checks exactly one file (ctx.currentFile), so a single pass here beats
   *  threading the file through every push site. */
  private stampFileOnErrors(): void {
    const file = this.currentFile;
    if (file === undefined) {
      return;
    }
    for (const err of this.errors) {
      err.file = file;
    }
  }

  private applySuppressions(errors: TypeCheckError[]): TypeCheckError[] {
    if (this.sourceText === undefined) return errors;
    return applySuppressions(errors, parseSuppressions(this.sourceText));
  }

  private deduplicateErrors(): TypeCheckError[] {
    return dedupeErrors(this.errors);
  }

  /** Delegating method preserved for test compatibility. */
  isAssignable(source: VariableType, target: VariableType): boolean {
    return _isAssignable(source, target, this.typeAliases);
  }
}

export function typeCheck(
  program: AgencyProgram,
  config: AgencyConfig = {},
  info?: CompilationUnit,
): TypeCheckResult {
  const checker = new TypeChecker(program, config, info);
  return checker.check();
}

/**
 * Drop exact duplicates: same code, same rendered message, and same position.
 * The message stays in the key deliberately — one code can render different
 * params at one position (e.g. two assignability checks against different
 * expected types), and both must survive. This is the emit-once band-aid
 * until synth becomes pure (issue: emit-once follow-up); the key just must
 * never be LOSSIER than code+message+position.
 */
export function dedupeErrors(errors: TypeCheckError[]): TypeCheckError[] {
  const seen = new Set<string>();
  return errors.filter((err) => {
    const key = `${err.code}:${err.message}:${err.loc?.start ?? -1}`;
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
}

export function formatErrors(errors: TypeCheckError[]): string {
  return errors
    .map((err) => {
      const colorFunc = err.severity === "warning" ? color.yellow : color.red;
      // Display line/col are 1-indexed; loc stores 0-indexed values
      // (docs/dev/compiler/locations.md). loc null = file-level diagnostic.
      let where = "";
      if (err.file && err.loc) {
        where = `${err.file}:${err.loc.line + 1}:${err.loc.col + 1} - `;
      } else if (err.file) {
        where = `${err.file} - `;
      }
      return `${where}${colorFunc(err.severity)} ${err.code}: ${err.message}${originSuffix(err)}`;
    })
    .join("\n");
}

/**
 * Name the generator when the offending code was pasted in rather than
 * written by hand. Otherwise the user reads a type error pointing at code
 * they never wrote, with nothing saying where it came from.
 *
 * Best-effort. A diagnostic anchored at a node with no position of its own
 * has no stamp to read.
 */
function originSuffix(err: TypeCheckError): string {
  const origin = err.loc?.origin;
  if (origin?.kind !== "splice") return "";
  return ` (in code generated by \`${origin.name}\`)`;
}

/**
 * One-line discovery hint printed AFTER the error block, naming the first
 * error-severity diagnostic. Returns null when no error-severity diagnostic
 * is present (warnings-only output gets no hint). Kept OUT of formatErrors
 * so programmatic consumers (compile.ts, serve.ts) are untouched — only the
 * human/agent-facing print sites append it.
 */
export function formatDiagnosticsHint(errors: TypeCheckError[]): string | null {
  const first = errors.find((e) => e.severity === "error");
  if (!first) return null;
  return `Run 'agency explain ${first.code}' for an explanation.`;
}
