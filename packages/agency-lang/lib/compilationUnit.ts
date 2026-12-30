import { declaredName } from "./types/hole.js";
import type {
  AgencyProgram,
  FunctionDefinition,
  FunctionMarkers,
  FunctionParameter,
  GraphNodeDefinition,
  Scope,
  Tag,
  TypeAliasEntry,
  TypeParam,
  ValueParam,
  VariableType,
} from "./types.js";
import type { ImportNodeStatement, ImportStatement } from "./types/importStatement.js";
import { getImportedNames } from "./types/importStatement.js";
import type {
  FunctionSymbol,
  InterruptEffect,
  NodeSymbol,
  SymbolInfo,
  SymbolTable,
} from "./symbolTable.js";
import { collectTypeAliasTags } from "./symbolTable.js";
import { returnedRejectionsIn } from "./analysis/effects.js";
import type { Capability } from "./host/host.js";
import type { RequiredHostFunction } from "./runtime/hostFunctions.js";
import { moduleIdFor } from "./config/moduleId.js";
import { walkNodes } from "./utils/node.js";
import { functionContainsDestructiveBlock } from "./backends/functionContainsDestructiveBlock.js";
import { resultTypeForValidation } from "./typeChecker/validation.js";
import { visitTypes } from "./typeChecker/typeWalker.js";

export const GLOBAL_SCOPE_KEY = "global";

/**
 * Type aliases keyed by the scope they were declared in. Lookups via
 * `visibleIn(scopeKey)` see the requested scope plus the global scope
 * (scope-local overrides global).
 */
export class ScopedTypeAliases {
  private readonly byScope: Record<string, Record<string, TypeAliasEntry>>;

  constructor(initial?: Record<string, Record<string, TypeAliasEntry>>) {
    this.byScope = { [GLOBAL_SCOPE_KEY]: {} };
    if (initial) {
      for (const [k, v] of Object.entries(initial)) {
        this.byScope[k] = { ...v };
      }
    }
  }

  add(
    scopeKey: string,
    name: string,
    body: VariableType,
    options: {
      typeParams?: TypeParam[];
      tags?: Tag[];
      valueParams?: ValueParam[];
      isEffectSet?: boolean;
      importedFrom?: string;
      pulledFrom?: string;
    } = {},
  ): void {
    if (!this.byScope[scopeKey]) this.byScope[scopeKey] = {};
    const entry: TypeAliasEntry = { body };
    if (options.typeParams) entry.typeParams = options.typeParams;
    if (options.valueParams) entry.valueParams = options.valueParams;
    if (options.tags && options.tags.length > 0) entry.tags = options.tags;
    if (options.isEffectSet) entry.isEffectSet = true;
    if (options.importedFrom) entry.importedFrom = options.importedFrom;
    if (options.pulledFrom) entry.pulledFrom = options.pulledFrom;
    this.byScope[scopeKey][name] = entry;
  }

  get(scopeKey: string): Record<string, TypeAliasEntry> | undefined {
    return this.byScope[scopeKey];
  }

  /** Flat map of every alias visible in `scopeKey`; scope-local wins. */
  visibleIn(scopeKey: string): Record<string, TypeAliasEntry> {
    return { ...this.byScope[GLOBAL_SCOPE_KEY], ...this.byScope[scopeKey] };
  }

  /** Iterate over every (scopeKey, aliases-in-that-scope) pair. */
  scopes(): [string, Record<string, TypeAliasEntry>][] {
    return Object.entries(this.byScope);
  }

  /** Give the alias `name` in `scopeKey` a new body and keep the rest of
   *  its entry. The entry object is replaced, not changed, so a clone made
   *  earlier still holds the old body. */
  replaceBody(scopeKey: string, name: string, body: VariableType): void {
    this.byScope[scopeKey][name] = { ...this.byScope[scopeKey][name], body };
  }

  clone(): ScopedTypeAliases {
    return new ScopedTypeAliases(this.byScope);
  }
}

/**
 * Signature info collected from a SymbolTable for a name brought in via
 * `import { ... }`. Both fields may be populated lazily — `parameters` is
 * filled by the stitch loop in `buildCompilationUnit`, and `returnType`
 * comes from the imported function/node's declaration.
 */
export type ImportedFunctionSignature = {
  parameters: FunctionParameter[];
  returnType: VariableType | null;
  /** Absolute path of the file the symbol was imported from. Used to
   * resolve type aliases referenced by the signature in the right module
   * (so a type-name collision across files picks the right one). */
  originFile?: string;
  /** Name of the symbol as declared in its origin file, before any
   *  `import { foo as bar }` aliasing rewrote it locally. Used by the
   *  interrupt call-graph analysis to build a stable cross-file identity
   *  (`${originFile}:${originalName}`) for resolved call edges. */
  originalName?: string;
  /** The origin def's markers, so `isDecoratorDef` answers for an import
   *  the way it does for a local def. Markers that describe a call site
   *  (destructive, idempotent) also go into the unit's registries through
   *  `registerMarkers`. */
  markers?: FunctionMarkers;
};

/**
 * Per-compilation aggregate. Holds the rich AST nodes for the entry file's
 * local declarations plus a typechecker-shaped scoped type-alias map. For
 * any cross-file question — what does this name resolve to in another
 * file? — call methods on the SymbolTable directly.
 */
export type CompilationUnit = {
  functionDefinitions: Record<string, FunctionDefinition>;
  typeAliases: ScopedTypeAliases;
  graphNodes: GraphNodeDefinition[];
  importedNodes: ImportNodeStatement[];
  importStatements: ImportStatement[];
  /** The expected functions this file's program cannot run without: its
   *  own and those of every file it imports, each with the module that
   *  declared it. Codegen bakes the list into the module's runtime
   *  context. See docs/dev/language/expected-functions.md. */
  requiredHostFunctions: RequiredHostFunction[];
  /** Local names (defs + imports + re-exports) marked `destructive`. Read
   *  by codegen's `NameClassifier.isDestructiveCall` to track destructive
   *  execution. */
  destructiveFunctions: Record<string, boolean>;
  /** Local names marked `idempotent`. Populated for symmetry with
   *  `destructiveFunctions`, but idempotent has NO codegen role today: the
   *  tool-loop tier reads `handler.markers?.idempotent` off the registered
   *  AgencyFunction (fed from the def's own `markers`), not this registry.
   *  Kept for a future call-site consumer; nothing reads it yet. */
  idempotentFunctions: Record<string, boolean>;
  importedFunctions: Record<string, ImportedFunctionSignature>;
  /**
   * Local names brought in by non-Agency `import { … } from "some.js"`
   * statements. We don't have signatures for these (they're JS), so they
   * live in their own bag and the typechecker treats them as untyped
   * known-callable bindings — enough to keep undefined-function /
   * variable diagnostics quiet without pretending we know their types.
   */
  jsImportedNames: Record<string, true>;
  /** Original source text. Used by the typechecker to locate
   * `// @tc-nocheck` / `// @tc-ignore` directives. Optional because
   * many callers (including most tests) construct the AST directly. */
  sourceText?: string;
  /** Transitive interrupt effects per function/node, populated from the symbol table. */
  interruptEffectsByFunction?: Record<string, InterruptEffect[]>;
  /** Same keys, but only the effects nothing inside the callable answers. */
  unansweredEffectsByFunction?: Record<string, InterruptEffect[]>;
  /** For each function, not node, that the file can call: the effects it can
   *  hand back to its caller as a failure when they are rejected. Always
   *  filled, because AG3032 would refuse nothing without it. Built without a
   *  symbol table, it holds the file's own functions and no imported ones. */
  returnedRejectionsByFunction: Record<string, InterruptEffect[]>;
  /** Same keys: what each callable needs from the host, its own
   *  `@capabilities` tag unioned over everything it calls. */
  capabilitiesByFunction?: Record<string, Capability[]>;
  /** Symbol table used to build this unit. Forwarded so downstream
   *  consumers (e.g. the typechecker) can use it for cross-file lookups
   *  like resolving the file a function/node lives in. Optional because
   *  in-process callers that build a unit from a raw program (no entry
   *  file) don't have one. */
  symbolTable?: SymbolTable;
  /** Absolute path of the file this compilation unit was built from.
   *  Forwarded so downstream consumers (e.g. the typechecker) can tag
   *  scopes with the file they came from without re-running a name
   *  lookup against the symbol table. Undefined when callers build a
   *  unit from a raw program with no entry file. */
  fromFile?: string;
};

export function scopeKey(scope: Scope): string {
  switch (scope.type) {
    case "global":
      return GLOBAL_SCOPE_KEY;
    case "function":
      return `function:${scope.functionName}`;
    case "node":
      return `node:${scope.nodeName}`;
    case "local":
      return `local`;
    case "imported":
      return "imported";
    case "static":
      return "static";
    case "block":
      return `block:${scope.blockName}`;
  }
}

/** Record a local name's retry-safety markers into the unit's registries.
 *  One chokepoint for all three feed paths (local defs, destructive
 *  imports, resolved Agency imports) so a future marker that describes a
 *  call site is a one-field change here rather than another
 *  parallel-mirror pass. A marker that describes the signature itself
 *  (`decorator`) rides on `ImportedFunctionSignature.markers` instead. */
function registerMarkers(
  unit: CompilationUnit,
  localName: string,
  markers: FunctionMarkers | undefined,
  containsDestructiveBlock = false,
): void {
  // A function is destructive for the registry (Rule 2 caller propagation) if it
  // is marked `destructive def` OR contains a `destructive { }` region.
  if (markers?.destructive || containsDestructiveBlock) {
    unit.destructiveFunctions[localName] = true;
  }
  if (markers?.idempotent) {
    unit.idempotentFunctions[localName] = true;
  }
}

/** Every required expected function among `declared`, as the runtime
 *  reports a missing one. */
function requiredFrom(
  declared: { name: string; requiredFromHost?: boolean }[],
  file: string,
): RequiredHostFunction[] {
  return declared
    .filter((entry) => entry.requiredFromHost === true)
    .map((entry) => ({ name: entry.name, file }));
}

/** The required expected functions of `fromFile` and of every file it
 *  imports. The closure is taken from `fromFile` itself, because a table
 *  handed down from an importing file holds that file's functions too. */
function requiredHostFunctionsOf(
  program: AgencyProgram,
  symbolTable: SymbolTable | undefined,
  fromFile: string | undefined,
): RequiredHostFunction[] {
  const closure = fromFile === undefined ? null : (symbolTable?.viewFrom(fromFile) ?? null);
  if (closure === null) {
    const own = program.nodes
      .filter((node): node is FunctionDefinition => node.type === "function")
      .map((node) => ({
        name: declaredName(node.functionName),
        requiredFromHost: node.requiredFromHost,
      }));
    return requiredFrom(own, fromFile === undefined ? "this file" : moduleIdFor(fromFile));
  }
  return closure.filePaths().flatMap((file) => {
    const symbols = Object.values(closure.getFile(file) ?? {});
    const functions = symbols.filter(
      (symbol): symbol is FunctionSymbol =>
        symbol.kind === "function" && symbol.reExportedFrom === undefined,
    );
    return requiredFrom(functions, moduleIdFor(file));
  });
}

export function buildCompilationUnit(
  program: AgencyProgram,
  symbolTable?: SymbolTable,
  fromFile?: string,
  sourceText?: string,
): CompilationUnit {
  const unit: CompilationUnit = {
    functionDefinitions: {},
    typeAliases: new ScopedTypeAliases(),
    graphNodes: [],
    importedNodes: [],
    importStatements: [],
    importedFunctions: {},
    jsImportedNames: {},
    requiredHostFunctions: [],
    destructiveFunctions: {},
    idempotentFunctions: {},
    returnedRejectionsByFunction: {},
    sourceText,
  };

  unit.requiredHostFunctions = requiredHostFunctionsOf(program, symbolTable, fromFile);
  // Without a symbol table there are no imported functions to add. The branch
  // below replaces this when there is one.
  unit.returnedRejectionsByFunction = returnedRejectionsIn(program, {});

  // Top-level pass: collect functions, graph nodes, imports.
  for (const node of program.nodes) {
    switch (node.type) {
      case "function":
        unit.functionDefinitions[declaredName(node.functionName)] = node;
        registerMarkers(
          unit,
          declaredName(node.functionName),
          node.markers,
          functionContainsDestructiveBlock(node.body),
        );
        break;
      case "graphNode":
        unit.graphNodes.push(node);
        break;
      case "importNodeStatement":
        unit.importedNodes.push(node);
        break;
      case "importStatement":
        unit.importStatements.push(node);
        for (const nameType of node.importedNames) {
          if (nameType.type !== "namedImport") continue;
          for (const destructiveName of nameType.destructiveNames ?? []) {
            const local = nameType.aliases[destructiveName] ?? destructiveName;
            registerMarkers(unit, local, { destructive: true });
          }
        }
        // JS imports (`import { foo } from "./helpers.js"`) don't have
        // typed signatures the way Agency imports do — symbolTable.resolveImport
        // skips them — but the names ARE bound at runtime, so the typechecker
        // shouldn't flag them as undefined. Track them here so resolveCall /
        // resolveVariable can recognize them.
        if (!node.isAgencyImport) {
          for (const nameType of node.importedNames) {
            for (const local of getImportedNames(nameType)) {
              unit.jsImportedNames[local] = true;
            }
          }
        }
        break;
    }
  }

  // Tags on local typeAlias nodes are only attached after the preprocessor
  // runs (which happens AFTER buildCompilationUnit). Pre-collect them here
  // so cross-module annotation propagation works in the first pass.
  const localAliasTags = collectTypeAliasTags(program);

  // Deep walk: collect every type alias keyed by its enclosing scope.
  for (const { node, scopes } of walkNodes(program.nodes)) {
    const key = scopeKey(scopes[scopes.length - 1]);
    if (node.type === "typeAlias") {
      const tags = node.tags && node.tags.length > 0 ? node.tags : localAliasTags[node.aliasName];
      unit.typeAliases.add(key, node.aliasName, node.aliasedType, {
        typeParams: node.typeParams,
        tags,
        valueParams: node.valueParams,
        isEffectSet: node.isEffectSet,
      });
    }
  }

  // Stitch in cross-file information from imports. Entries are only added
  // to importedFunctions when the SymbolTable actually resolves them — an
  // unresolved import (no SymbolTable, missing file, etc.) falls through
  // to the typechecker's builtin/any path instead of being treated as a
  // bogus 0-arg signature.
  if (symbolTable && fromFile) {
    // Type-alias seeds gathered from imports — both directly imported
    // aliases and the types referenced by imported function/node
    // signatures. Each seed remembers the file it came from so transitive
    // resolution can prefer that module on name collisions.
    type AliasSeed = { type: VariableType; preferFile: string };
    const aliasSeeds: AliasSeed[] = [];
    for (const stmt of unit.importStatements) {
      for (const r of symbolTable.resolveImport(stmt, fromFile)) {
        if (r.symbol.kind === "function" || r.symbol.kind === "node") {
          // Pre-wrap the imported return type so consumers see the same
          // caller-visible shape they would for a local def. The runtime
          // validation lives inside the imported function's body, so by
          // the time a value crosses the import boundary it really is a
          // Result<T, string> — the typechecker just needs to agree.
          const returnType = r.symbol.returnType
            ? resultTypeForValidation(r.symbol.returnType, r.symbol.returnTypeValidated)
            : r.symbol.returnType;
          unit.importedFunctions[r.localName] = {
            parameters: r.symbol.parameters,
            returnType,
            originFile: r.file,
            originalName: r.originalName,
            markers: r.symbol.kind === "function" ? r.symbol.markers : undefined,
          };
          for (const p of r.symbol.parameters) {
            // eslint-disable-next-line max-depth -- collecting alias seeds from imported function params
            if (p.typeHint) aliasSeeds.push({ type: p.typeHint, preferFile: r.file });
          }
          if (returnType) aliasSeeds.push({ type: returnType, preferFile: r.file });
        }
        if (r.symbol.kind === "function") {
          registerMarkers(unit, r.localName, r.symbol.markers);
        }
        if (r.symbol.kind === "type") {
          unit.typeAliases.add(GLOBAL_SCOPE_KEY, r.localName, r.symbol.aliasedType, {
            typeParams: r.symbol.typeParams,
            tags: r.symbol.tags,
            valueParams: r.symbol.valueParams,
            isEffectSet: r.symbol.isEffectSet,
            importedFrom: r.file,
          });
          // Imported type's body may reference other aliases from its
          // module — pull those transitively too.
          aliasSeeds.push({ type: r.symbol.aliasedType, preferFile: r.file });
        }
      }
    }
    // Pull in any type aliases referenced by imports so property access
    // on those values resolves correctly. Without this, `let r = exec(...);
    // r.exitCode` errors with "Property 'exitCode' does not exist on type
    // 'ExecResult'" because the alias body lives in the source module and
    // was never imported.
    pullTransitiveAliases(unit, symbolTable, aliasSeeds);

    const callables = callablesVisibleFrom(unit, symbolTable, fromFile);
    unit.interruptEffectsByFunction = fieldTable(callables, "interruptEffects");
    unit.unansweredEffectsByFunction = fieldTable(callables, "unansweredEffects");
    unit.capabilitiesByFunction = fieldTable(callables, "capabilities");
    unit.returnedRejectionsByFunction = returnedRejectionsIn(
      program,
      fieldTable(callables.filter(isVisibleFunction), "returnedRejections"),
    );
    unit.symbolTable = symbolTable;
  }

  // The unit's file identity does not depend on cross-file resolution:
  // diagnostics stamp `file` from it (TypeChecker.currentFile), so keep it
  // whenever the caller supplied one, symbol table or not.
  if (fromFile) {
    unit.fromFile = fromFile;
  }

  return unit;
}

/**
 * Walk every alias-seed type (from imported function/node signatures and
 * directly imported type aliases) and recursively pull any referenced
 * aliases into the unit's global scope, so the typechecker can resolve
 * property access through them. Walks transitively (an alias whose body
 * references another alias pulls that one too) and tracks visited names
 * to terminate on cycles.
 */
function pullTransitiveAliases(
  unit: CompilationUnit,
  symbolTable: SymbolTable,
  seeds: { type: VariableType; preferFile: string }[],
): void {
  const globalAliases = unit.typeAliases.get(GLOBAL_SCOPE_KEY) ?? {};
  // Each pending alias remembers the file it was referenced from, so
  // resolution prefers the originating module's symbols when a name
  // collides across files.
  const queue: { name: string; preferFile?: string }[] = [];

  for (const seed of seeds) {
    const names: string[] = [];
    collectAliasNames(seed.type, names);
    for (const name of names) queue.push({ name, preferFile: seed.preferFile });
  }

  while (queue.length > 0) {
    const { name, preferFile } = queue.shift()!;
    if (globalAliases[name] !== undefined) continue; // already known
    const found = resolveTypeFromFile(symbolTable, name, preferFile);
    if (!found) continue;
    unit.typeAliases.add(GLOBAL_SCOPE_KEY, name, found.aliasedType, {
      typeParams: found.typeParams,
      tags: found.tags,
      valueParams: found.valueParams,
      pulledFrom: found.file,
    });
    // Nested aliases referenced by this type should resolve in the file
    // the type was actually found in (not the original preferFile) — the
    // body's references are scoped to that module.
    const nested: string[] = [];
    collectAliasNames(found.aliasedType, nested);
    for (const n of nested) queue.push({ name: n, preferFile: found.file });
  }
}

/**
 * Look up a type alias by name. Prefers the originating module's symbols
 * (so cross-file name collisions pick the file the import actually came
 * from), then falls back to the global cross-file search. Returns the
 * file the type was found in alongside its body, so callers can resolve
 * nested alias references in that same module.
 */
function resolveTypeFromFile(
  symbolTable: SymbolTable,
  name: string,
  preferFile: string | undefined,
):
  | {
      aliasedType: VariableType;
      typeParams?: TypeParam[];
      valueParams?: ValueParam[];
      tags?: Tag[];
      file: string;
    }
  | undefined {
  if (preferFile) {
    const fileSym = symbolTable.getFile(preferFile)?.[name];
    if (fileSym?.kind === "type") {
      return {
        aliasedType: fileSym.aliasedType,
        typeParams: fileSym.typeParams,
        valueParams: fileSym.valueParams,
        tags: fileSym.tags,
        file: preferFile,
      };
    }
  }
  for (const file of symbolTable.filePaths()) {
    const sym = symbolTable.getFile(file)?.[name];
    if (sym?.kind === "type") {
      return {
        aliasedType: sym.aliasedType,
        typeParams: sym.typeParams,
        valueParams: sym.valueParams,
        tags: sym.tags,
        file,
      };
    }
  }
  return undefined;
}

/** Every alias `t` names, at any depth, in order of appearance. */
export function collectAliasNames(t: VariableType, out: string[]): void {
  visitTypes(t, (n) => {
    if (n.type === "typeAliasVariable") out.push(n.aliasName);
  });
}

type Visible<S extends FunctionSymbol | NodeSymbol> = { localName: string; symbol: S };
type VisibleCallable = Visible<FunctionSymbol | NodeSymbol>;

const isVisibleFunction = (entry: VisibleCallable): entry is Visible<FunctionSymbol> =>
  entry.symbol.kind === "function";

const isCallableSymbol = (symbol: SymbolInfo): symbol is FunctionSymbol | NodeSymbol =>
  symbol.kind === "function" || symbol.kind === "node";

/** Every function and node a file can call by name. The file's own come last,
 *  so in `effectTable` a local definition wins over an import of the same name,
 *  which is how the type checker resolves the call. */
function callablesVisibleFrom(
  unit: CompilationUnit,
  symbolTable: SymbolTable,
  fromFile: string,
): VisibleCallable[] {
  const own = Object.entries(symbolTable.getFile(fromFile) ?? {}).map(([localName, symbol]) => ({
    localName,
    symbol,
  }));
  const imported = unit.importStatements.flatMap((stmt) =>
    symbolTable.resolveImport(stmt, fromFile),
  );
  const importedNodes = unit.importedNodes
    .flatMap((stmt) => symbolTable.resolveImportedNodes(stmt, fromFile))
    .filter((resolved) => resolved.symbol.kind === "node");
  return [...imported, ...importedNodes, ...own]
    .filter((entry): entry is VisibleCallable => isCallableSymbol(entry.symbol))
    .map((entry) => ({ localName: entry.localName, symbol: entry.symbol }));
}

/** One field of every visible callable's symbol, keyed by the name the
 *  file calls it. A callable whose symbol lacks the field is left out. */
function fieldTable<S extends FunctionSymbol | NodeSymbol, K extends keyof S>(
  callables: Visible<S>[],
  field: K,
): Record<string, NonNullable<S[K]>> {
  // Null prototype: keys are names the user wrote, and readers index the
  // table with a called name such as `hasOwnProperty`.
  const table: Record<string, NonNullable<S[K]>> = Object.create(null);
  for (const { localName, symbol } of callables) {
    const value = symbol[field];
    if (value) {
      table[localName] = value;
    }
  }
  return table;
}
