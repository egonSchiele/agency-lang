import { declaredName } from "../../types/hole.js";
import type { AgencyNode } from "../../types.js";
import type { CompilationUnit } from "../../compilationUnit.js";
import { getImportedNames, type ImportNameType } from "../../types/importStatement.js";

/**
 * Plain JS functions that bypass the `__call` dispatcher and are invoked
 * directly. These are NOT AgencyFunction instances and do not participate in
 * the interrupt-checking machinery.
 */
export const DIRECT_CALL_FUNCTIONS: ReadonlySet<string> = new Set([
  "approve",
  "reject",
  "propagate",
  "success",
  "failure",
  "isInterrupt",
  "hasInterrupts",
  "isDebugger",
  "isRejected",
  "isApproved",
  "isSuccess",
  "isFailure",
  "setLLMClient",
  "registerTools",
]);

/**
 * The functions of `std::tag` that change the tags of the variable passed
 * as their first argument. A call to one sends that variable's location
 * (tagEmitter.ts).
 */
const STD_TAG_FUNCTIONS: readonly string[] = [
  "tag",
  "setTags",
  "getTags",
  "redact",
  "removeTag",
  "removeAllTags",
];

/** True for the module path of `std::tag`, as written or as resolved. */
function isStdTagModule(modulePath: string): boolean {
  return modulePath === "std::tag" || /(^|[\\/])stdlib[\\/]tag\.(agency|js)$/.test(modulePath);
}

/**
 * AST node types that the builder emits at module top level rather than
 * inside `__initializeGlobals`. Anything else (function calls, bare
 * expressions, …) goes into the per-execution init function so it has
 * access to `__ctx`.
 */
export const TOP_LEVEL_DECLARATION_TYPES: ReadonlySet<string> = new Set([
  "graphNode",
  "function",
  "typeAlias",
  "importStatement",
  "importNodeStatement",
  "comment",
  "multiLineComment",
  "newLine",
]);

/** The local names of the `std::tag` functions an import brings in. */
function stdTagLocalNames(importedNames: ImportNameType[]): string[] {
  return importedNames.flatMap((nameType) => {
    if (nameType.type !== "namedImport") {
      return [];
    }
    return nameType.importedNames
      .filter((name): name is string => typeof name === "string")
      .filter((name) => STD_TAG_FUNCTIONS.includes(name))
      .map((name) => (Object.hasOwn(nameType.aliases, name) ? nameType.aliases[name] : name));
  });
}

/**
 * Answers "what kind of name is this?" questions for the TypeScriptBuilder.
 *
 * The builder repeatedly needs to ask whether a given identifier names a
 * graph node, an imported function, an impure call, a top-level
 * declaration, etc. Previously each question was implemented as an ad-hoc
 * method on the builder, with its own lazily-built caches sprinkled
 * through the file. This class collects them in one place, builds the
 * caches eagerly in its constructor, and exposes a small predicate API.
 *
 * Pure — depends only on the `CompilationUnit` it is constructed with.
 */
export class NameClassifier {
  private readonly plainTsImportNames: Set<string>;
  private readonly agencyImportNames: Set<string>;
  private readonly graphNodeNames: Set<string>;
  private readonly stdTagNames: string[] = [];

  constructor(private readonly compilationUnit: CompilationUnit) {
    this.plainTsImportNames = new Set<string>();
    this.agencyImportNames = new Set<string>();
    for (const stmt of compilationUnit.importStatements) {
      if (isStdTagModule(stmt.modulePath)) {
        this.stdTagNames.push(...stdTagLocalNames(stmt.importedNames));
      }
      const targetSet = stmt.isAgencyImport ? this.agencyImportNames : this.plainTsImportNames;
      for (const nameType of stmt.importedNames) {
        for (const name of getImportedNames(nameType)) {
          targetSet.add(name);
        }
      }
    }

    this.graphNodeNames = new Set<string>();
    for (const n of compilationUnit.graphNodes) {
      this.graphNodeNames.add(declaredName(n.nodeName));
    }
    for (const group of compilationUnit.importedNodes) {
      for (const name of group.importedNodes) {
        this.graphNodeNames.add(name);
      }
    }
  }

  /** True if `name` is a function of `std::tag` in this module, under the
   *  name it was imported as. */
  isStdTagFunction(name: string): boolean {
    return this.stdTagNames.includes(name);
  }

  /** True if `functionName` names a graph node defined in or imported into this module. */
  isGraphNode(functionName: string): boolean {
    return this.graphNodeNames.has(functionName);
  }

  /**
   * True if `name` was brought in by an `import { … } from "<some>.agency"`
   * statement (as opposed to a `.js`/`.ts` import). Used by the codegen to
   * decide whether a read of `name` in user code should be wrapped with
   * `__readStatic` — agency imports could be `static const` values which
   * hold the `__UNINIT_STATIC` sentinel before their initializer runs.
   * Non-static agency imports (functions, nodes) will never equal the
   * sentinel, so the wrap is a no-op for them.
   */
  isAgencyImport(name: string): boolean {
    return this.agencyImportNames.has(name);
  }

  /**
   * True if `functionName` is one of the plain-JS helpers that bypass the
   * `__call` dispatcher (`approve`, `reject`, `success`, `failure`, …).
   */
  isDirectCallFunction(functionName: string): boolean {
    return DIRECT_CALL_FUNCTIONS.has(functionName);
  }

  /**
   * AST nodes that should be emitted at module top level (function
   * declarations, type aliases, classes, imports, comments, blank lines,
   * and static-scoped assignments). Anything else belongs inside the
   * per-execution `__initializeGlobals` body.
   */
  isTopLevelDeclaration(node: AgencyNode): boolean {
    if (TOP_LEVEL_DECLARATION_TYPES.has(node.type)) return true;
    if (node.type === "assignment" && (node as any).scope === "static") return true;
    return false;
  }

  /** The function name a call-bearing node targets, if any. Handles a plain
   *  `functionCall` and the `try f()` case. `walkNodes` yields the
   *  tryExpression and then its `.call`, so a `try` call matches twice. */
  private callTarget(subNode: AgencyNode): string | undefined {
    if (subNode.type === "functionCall") {
      return subNode.functionName;
    }
    if (
      subNode.type === "tryExpression" &&
      (subNode as { call?: { type?: string; functionName?: string } }).call?.type === "functionCall"
    ) {
      return (subNode as { call: { functionName: string } }).call.functionName;
    }
    return undefined;
  }

  /** True if `node` is a call (or a `try` call) to a function marked
   *  `destructive`; reads the destructiveFunctions registry. */
  isDestructiveCall(node: AgencyNode): boolean {
    const name = this.callTarget(node);
    // Object.hasOwn, not a truthy index: a call to a function named
    // `toString`/`constructor` would otherwise match an inherited prototype
    // member on the plain destructiveFunctions object.
    return name !== undefined && Object.hasOwn(this.compilationUnit.destructiveFunctions, name);
  }

  /**
   * True if a call to `functionName` should be wrapped in the
   * interrupt-checking boilerplate. Everything gets it EXCEPT known
   * non-Agency direct-call helpers, compiler-internal `__` names, and
   * graph nodes (which handle their own interrupts).
   */
  shouldHandleInterrupts(functionName: string): boolean {
    if (functionName.startsWith("__")) return false;
    if (DIRECT_CALL_FUNCTIONS.has(functionName)) return false;
    if (this.isGraphNode(functionName)) return false;
    return true;
  }
}
