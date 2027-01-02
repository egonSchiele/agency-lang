import {
  typeCheckSource,
  getEffectsFromSource,
  getEffectsFromSourceAt,
  TypeCheckReport,
} from "../compiler/compile.js";
import { rootPath } from "../host/roots.js";
import { basename, resolve, sep, join, dirname } from "path";
// The synchronous file operations of nodeHost, not host.files: this file runs a subprocess and is Node-only.
import {
  root,
  fixedRoot,
  resolveUnder,
  readText,
  writeText,
  stat,
  wholePath,
  type Root,
} from "../host/node/nodeFiles.js";
import { parseAgency, replaceBlankLines } from "../parser.js";
import { AgencyGenerator, generateAgency } from "../backends/agencyGenerator.js";
import { TypescriptPreprocessor } from "../preprocessors/typescriptPreprocessor.js";
import { walkNodesArray } from "../utils/node.js";
import { docCommentText, docStringText } from "../utils/docStringText.js";
import { paramDocs } from "../utils/paramDocs.js";
import { isHidden } from "../utils/hiddenTag.js";
import type { Tag } from "../types/tag.js";
import { moduleDescription } from "../utils/moduleDoc.js";
import { patternBinders } from "../runtime/template/hygiene.js";
import { resolveAgencyImportPath, isStdlibImport } from "../importPaths.js";
import type {
  ExportFromStatement,
  FunctionDefinition,
  GraphNodeDefinition,
  NamedExportBody,
  TypeAliasEntry,
} from "../types.js";
import { aliasTableFrom } from "../runtime/template/aliasTable.js";
import { safeResolveType } from "../typeChecker/assignability.js";
import { variableTypeToString } from "../backends/typescriptGenerator/typeToString.js";
import { declaredName } from "../types/hole.js";
import { deepCopy } from "../utils.js";
import { compileSandboxed } from "../compiler/compileSandboxed.js";
import { SANDBOX_NAME_CHECKS } from "../compiler/compileValidatedClosure.js";
import { nanoid } from "nanoid";
import { exactVerdictValue } from "../testFormat/verdict.js";
import { parseTestFileSandbox, type ParsedInterrupt } from "../testFormat/schema.js";
import {
  ClosureValidationError,
  ENTRY_SOURCE,
  openValidatedClosure,
  validateClosure,
  type ClosureEntry,
} from "../compiler/closureValidator.js";
import { diagnostic } from "../typeChecker/diagnostics.js";
import {
  constantBindings,
  docStringWithConstantsWritten,
} from "../typeChecker/docStringConstants.js";
import type { ValueArgBindings } from "../typeChecker/valueParamSubstitution.js";
import { ImportKind, ImportPolicy, isImportAllowed } from "../importPaths.js";
import type { AgencyMultiLineComment, AgencyProgram, AgencyNode } from "../types.js";
import type { ImportStatement } from "../types/importStatement.js";
import { _write } from "./builtins.js";
import { isAgencyOnly } from "../runtime/agencyOnly.js";
import { currentRunOrNone, getRuntimeContext } from "../runtime/asyncContext.js";
import { compiledProgram, type CompiledProgramValue } from "../runtime/compiledProgram.js";
import { startableProgram } from "../runtime/childStart.js";
import { currentHost } from "../runtime/currentHost.js";
import { trustedModulesFor, type TrustedModules } from "../compiler/trustedModules.js";

/** Whether source is checked as `--agency-only` checks a program: when the
 *  caller asks with `strict`, and always when this program is itself under
 *  `--agency-only`, since the source came from a program nobody trusts. */
function needsNameChecks(strict: boolean): boolean {
  return strict || isAgencyOnly();
}

/** The trusted modules a program compiled with `std::agency` may import:
 *  none, unless the run's `hostConfig` names some. With no run current there
 *  is no `hostConfig`. */
export function runTrustedModules(): TrustedModules[] {
  // run-read-ok: with no run current there is no list.
  const run = currentRunOrNone();
  return run === undefined ? [] : trustedModulesFor(run.ctx, "any");
}

function compileToProgram(
  entry: ClosureEntry,
  dir: string,
  strict: boolean,
  trustedModules: TrustedModules[],
): CompiledProgramValue {
  const host = currentHost();
  // Sandboxed compile: the closure validator enforces the pure-Agency
  // invariant (std:: + dir-local .agency; no TS/JS, node builtins, pkg::,
  // or splices) and compilation reads only the validated mirror.
  // The name checks are those `--agency-only` compiles with. A trusted
  // caller's program may name a JS global outside the sandbox allowlist, so
  // they are off unless the caller asks for them.
  const enforceJsGlobals = needsNameChecks(strict);
  const result = compileSandboxed({ entry, dir, enforceJsGlobals, trustedModules });

  if (!result.success) {
    throw new Error(result.errors.join("\n"));
  }

  // The compiled JS travels IN the CompiledProgram value so that any
  // checkpoint containing it is fully self-contained — the code is
  // generated at runtime and cannot be assumed present on disk at resume
  // time. `_run` materializes it under the Agency home at fork time; `modules`
  // carries the rest of a multi-file closure, materialized beside it. The
  // one exception is a trusted module: the program imports the host's
  // compiled file by its absolute path, and `trustedModules` names each one.
  return compiledProgram(result, host);
}

/** `compile` with a trusted-modules list, for std::workflow
 *  (`_compileTrusted` in lib/stdlib/workflow/trusted.ts). The public
 *  `compile` takes `runTrustedModules()`. See
 *  docs/dev/runtime/trusted-modules.md. */
export function compileWithTrustedModules(
  source: string,
  dir: string,
  strict: boolean,
  trustedModules: TrustedModules[],
): CompiledProgramValue {
  return compileToProgram({ source }, dir, strict, trustedModules);
}

export function _compile(
  source: string,
  dir: string = "",
  strict: boolean = false,
): CompiledProgramValue {
  return compileToProgram({ source }, dir, strict, runTrustedModules());
}

/** The local files `source` imports from `dir`, and the files those import,
 *  for the question `compile` asks about each. Throws when the program could
 *  not be compiled for what it imports. */
export function _importedFiles(source: string, dir: string): { dir: string; filename: string }[] {
  const trustedModules = runTrustedModules();
  const closure = openValidatedClosure(validateClosure({ entry: { source }, dir, trustedModules }));
  return Object.keys(closure.modules)
    .filter((moduleId) => moduleId !== closure.entryModuleId)
    .map((moduleId) => ({ dir: dirname(moduleId), filename: basename(moduleId) }));
}

// Resolve `filename` against `dir`, the sandbox. An absolute filename, a
// `..` escape, or a symlink at any component below `dir` is refused. Used
// by _compileFile, _typecheckFile, _formatFile, and _readTestFileSandbox
// so they share one boundary and one error message. `sandbox` picks how
// `dir` itself is read: `root` resolves a caller's spelling, and is right
// before any interrupt; `fixedRoot` holds the spelling an approver saw.
export function resolveInSandbox(
  dir: string,
  filename: string,
  sandbox: (dir: string) => Root = fixedRoot,
): string {
  try {
    return resolveUnder(sandbox(dir), filename);
  } catch (error) {
    throw new Error(`Sandbox violation: ${(error as Error).message}`);
  }
}

// Read an agency source file from disk and compile it under the same
// stdlib-only restriction as _compile. The (dir, filename) split mirrors
// std::read / std::write so callers can use partial application to bind
// `dir` to a sandbox path: `runFile.bind(dir: "/safe/dir")`.
export function _compileFile(dir: string, filename: string): CompiledProgramValue {
  // Containment + existence check up front for a precise error; the
  // sandboxed compile then reads the file itself as part of validation.
  // No interrupt precedes this, so the caller's spelling resolves.
  resolveInSandbox(dir, filename, root);
  return compileToProgram({ file: filename }, dir, false, runTrustedModules());
}

/** Backs the check `run` makes before it asks: nobody is asked about a
 *  program that can't start. `run` shows and starts the copy this returns,
 *  so a handler that changes the caller's record while the question is open
 *  changes nothing. */
export function _startableProgram(compiled: unknown): CompiledProgramValue {
  return startableProgram(getRuntimeContext().ctx, compiled);
}

/** The current process's subprocess nesting depth (0 = root). Backs the
 * `depth` field in std::run gate interrupt data — `run()` reports the
 * PROSPECTIVE child depth as `_subprocessDepth() + 1` so handlers can
 * reject by depth. Also readable from TS via `agency.ctx().subprocessDepth`. */
export function _subprocessDepth(): number {
  return getRuntimeContext().ctx.subprocessDepth ?? 0;
}

/** Whether this program sends on what its child processes ask and it has
 *  no answer for (`sandbox.unansweredChildInterrupts` at "propagate"). In
 *  such a program `test()` gives no approval from a case's scripted
 *  answers: whoever wrote the cases could be the code under test. */
export function _sendsOnChildInterrupts(): boolean {
  return getRuntimeContext().ctx.unansweredChildInterrupts === "propagate";
}

export function _typecheck(
  source: string,
  dir: string = "",
  strict: boolean = false,
): TypeCheckReport {
  return typecheckWithTrustedModules(source, dir, strict, runTrustedModules());
}

/** `typecheck` with a trusted-modules list, which only the strict import
 *  check reads. */
export function typecheckWithTrustedModules(
  source: string,
  dir: string,
  strict: boolean,
  trustedModules: TrustedModules[],
): TypeCheckReport {
  const checkNames = needsNameChecks(strict);
  if (checkNames) {
    const refused = sandboxImportErrors(source, dir, trustedModules);
    if (refused.length > 0) {
      return { errors: refused, warnings: [] };
    }
  }
  const config = checkNames ? { typechecker: SANDBOX_NAME_CHECKS } : {};
  if (dir === "") {
    return typeCheckSource(source, undefined, config);
  }
  // The draft is given a path inside dir, so its relative imports resolve
  // against dir's files (as typecheckFile's do), and its own text comes from
  // the override: nothing is written to dir.
  const draftPath = join(rootPath(root(dir)), `agency_draft_${nanoid()}.agency`);
  try {
    return typeCheckSource(source, draftPath, config, { [draftPath]: source });
  } catch (error) {
    throw namingEntrySource(error, draftPath);
  }
}

/** The draft's file name is made up, so it means nothing to the caller. An
 *  error that names it is thrown again naming the source the way a
 *  sandboxed compile does. Any other error comes back as it is. */
function namingEntrySource(error: unknown, draftPath: string): unknown {
  const draftName = basename(draftPath);
  if (!(error instanceof Error) || !error.message.includes(draftName)) {
    return error;
  }
  return new Error(
    error.message.replaceAll(draftPath, ENTRY_SOURCE).replaceAll(draftName, ENTRY_SOURCE),
  );
}

/**
 * What a sandboxed compile would refuse about this source's imports, as type
 * errors. Strict code is code that will run sandboxed, and a clean report for
 * it must not cover an import `compile` refuses (issue #959).
 *
 * Runs before the type check, so strict source with a splice gets the
 * sandbox's refusal as a type error in the report. The type check also
 * refuses a splice, and it throws.
 *
 * Source that does not parse is left to the type check, which reports it the
 * way it always has.
 */
function sandboxImportErrors(
  source: string,
  dir: string,
  trustedModules: TrustedModules[],
): TypeCheckReport["errors"] {
  if (!parseAgency(source, {}, false).success) {
    return [];
  }
  try {
    validateClosure({ entry: { source }, dir, trustedModules });
    return [];
  } catch (error) {
    if (!(error instanceof ClosureValidationError)) {
      throw error;
    }
    return error.violations.map((violation) => {
      const refused = diagnostic("sandboxImportRefused", { violation }, null);
      return {
        code: refused.code,
        severity: "error",
        message: refused.message,
        params: { violation },
      };
    });
  }
}

export function _getEffects(source: string): Record<string, string[]> {
  return getEffectsFromSource(source);
}

// ---------------------------------------------------------------------------
// Reify: describe a module's exports as data
// ---------------------------------------------------------------------------

export type ExportKind = "def" | "node" | "type" | "const" | "reexport";

/** One parameter of an exported def or node. `type` and `default` are
 *  Agency text, printed the way the signature prints them, and null when
 *  absent. `description` is the text of the docstring's `@param` entry. */
export type ExportParam = {
  name: string;
  type: string | null;
  default: string | null;
  description: string | null;
};

export type ExportInfo = {
  name: string;
  kind: ExportKind;
  signature: string;
  /** The declared return type of a def or node, else null. */
  returnType: string | null;
  /** True when a def or node returns a `Result`, with aliases resolved. */
  returnsResult: boolean;
  docstring: string | null;
  effects: string[];
  destructive: boolean;
  idempotent: boolean;
  handoff: boolean;
  /** The module path this export was re-exported from, else null. */
  reexportedFrom: string | null;
  /** Each parameter of a def or node. Empty for every other kind, and for
   *  a re-export that cannot be read from a source string. */
  params: ExportParam[];
};

export type ModuleInfo = {
  description: string | null;
  exports: ExportInfo[];
};

/** The `agency doc` visibility rule, applied here for the same reason:
 *  underscore-prefixed exports are lowering targets (`_guard`) and
 *  compiler plumbing, exported for the compiler's sake, not for callers
 *  — so they are not part of the surface describe reports. */
function isInternalExport(name: string): boolean {
  return name.startsWith("_");
}

/** One ExportInfo per EXPORTED top-level def, node, type alias, const,
 *  and re-exported name, in source order. Effects come from the same
 *  transitive analysis as _getEffects, sentinel included. Re-exports
 *  from std:: modules resolve by describing the source module; other
 *  re-exports (relative paths cannot resolve from a bare source string)
 *  come back as thin "reexport" entries whose effects carry the
 *  "unknown" sentinel — never a silent omission. */
export function _describe(source: string, dir: string = "", filename: string = ""): ModuleInfo {
  return describeWithTrustedModules(source, dir, filename, runTrustedModules());
}

/** `describe` with a trusted-modules list, so a trusted module's imports of
 *  TypeScript do not refuse it. */
export function describeWithTrustedModules(
  source: string,
  dir: string,
  filename: string,
  trustedModules: TrustedModules[],
): ModuleInfo {
  if ((dir === "") !== (filename === "")) {
    throw new Error(
      "describe needs both dir and filename to resolve a module's imports, or neither",
    );
  }
  if (dir === "") {
    return describeSource(source, []).info;
  }
  return describeSource(source, [], describedFilePath(source, dir, filename, trustedModules)).info;
}

/** The real path of the module `describe` was told `source` came from,
 *  after the checks a sandboxed compile makes. Its imports are read from
 *  disk, so they are checked the way `compile` checks them, before
 *  anything runs: a TypeScript file, an escape from `dir`, a symlink, or a
 *  splice is refused. `source` must be the file's text, or the check would
 *  cover one set of imports while describe resolved another. */
function describedFilePath(
  source: string,
  dir: string,
  filename: string,
  trustedModules: TrustedModules[],
): string {
  const realPath = resolveInSandbox(dir, filename, root);
  if (readText(root(dir), filename) !== source) {
    throw new Error(`describe was given text that is not the contents of ${filename}`);
  }
  try {
    validateClosure({ entry: { file: filename }, dir, trustedModules });
  } catch (error) {
    if (error instanceof ClosureValidationError) {
      throw new Error(`describe refused ${filename}: ${error.violations.join("; ")}`);
    }
    throw error;
  }
  return realPath;
}

/** True when the re-export's source module can be read from a bare
 *  source string: std:: paths resolve without an importing file;
 *  relative and pkg:: paths do not. */
function isResolvableReExport(node: ExportFromStatement): boolean {
  return node.isAgencyImport && isStdlibImport(node.modulePath);
}

/** A module's surface plus the names `@hidden` removed from it. A caller
 *  re-exporting by name needs the second list to tell "hidden" from "not
 *  exported at all", which take opposite paths. */
type DescribeResult = { info: ModuleInfo; hiddenNames: string[] };

export function parseDescribedProgram(source: string): AgencyProgram {
  const program = parseSource(source);
  // Doc comments live as loose comment nodes until attachment — the same
  // pass `agency doc` runs. It hoists the @module comment onto
  // program.docComment and pins each doc comment to its declaration.
  const preprocessor = new TypescriptPreprocessor(program, {});
  preprocessor.attachDocComments();
  // `@hidden` is read off attached tags, so run the same pass doc runs.
  preprocessor.attachTags();
  return program;
}

/** With `sourcePath`, the module's relative imports resolve from its file,
 *  so effects that come through a local helper are counted. The caller has
 *  checked those imports (`describedFilePath`). */
function describeSource(source: string, visited: string[], sourcePath?: string): DescribeResult {
  const program = parseDescribedProgram(source);
  // The effects pipeline REQUIRES every re-export to resolve, and
  // relative/pkg paths cannot resolve from a bare string — so effects
  // run on a copy with unresolvable re-exports stripped. They are
  // surface plumbing, not behavior; a local call to a stripped name
  // degrades to the "unknown" sentinel, which is the honest answer.
  const unresolvable = program.nodes.some(
    (node) => node.type === "exportFromStatement" && !isResolvableReExport(node),
  );
  const effectsSource = unresolvable
    ? generateAgency({
        ...deepCopy(program),
        nodes: deepCopy(program).nodes.filter(
          (node) => node.type !== "exportFromStatement" || isResolvableReExport(node),
        ),
      })
    : source;
  const effects =
    sourcePath === undefined
      ? getEffectsFromSource(effectsSource)
      : getEffectsFromSourceAt(effectsSource, sourcePath);
  const generator = new AgencyGenerator();
  const aliases = aliasTableFrom(program.nodes);
  // A docstring shows a constant's text, as the tool description does.
  const constants = constantBindings(program.nodes);
  const exports: ExportInfo[] = [];
  const hiddenNames: string[] = [];
  for (const node of program.nodes) {
    if (node.type === "exportFromStatement") {
      const reExported = reExportInfos(node, visited);
      exports.push(...reExported.infos);
      // Hiding travels with the name: a module that re-exports someone
      // else's hidden name hides it in turn, or the next module out sees
      // "absent" and resurrects it as a thin entry.
      hiddenNames.push(...reExported.hiddenNames);
      continue;
    }
    if (isHidden((node as { tags?: Tag[] }).tags)) {
      hiddenNames.push(...exportedNamesOf(node));
    }
    exports.push(...localExportInfos(node, generator, effects, aliases, constants));
  }
  return {
    info: { description: moduleDescription(program.docComment), exports },
    hiddenNames,
  };
}

/** The names a declaration binds for importers, or none if it is not
 *  exported. Only used to tell a re-export that a name was hidden. */
function exportedNamesOf(node: AgencyNode): string[] {
  if (node.type === "function" && node.exported) return [declaredName(node.functionName)];
  if (node.type === "graphNode" && node.exported) return [declaredName(node.nodeName)];
  if (node.type === "typeAlias" && node.exported) return [node.aliasName];
  if (node.type === "assignment" && node.exported && node.declKind) {
    return node.pattern ? patternBinders(node.pattern) : [node.variableName];
  }
  return [];
}

/** True when a declared return type is a `Result`, through the module's own
 *  aliases: `def f(): NoteResult` with `type NoteResult = Result<Note>`. */
function returnsResult(
  node: FunctionDefinition | GraphNodeDefinition,
  aliases: Record<string, TypeAliasEntry>,
): boolean {
  return node.returnType != null && safeResolveType(node.returnType, aliases).type === "resultType";
}

/** Each parameter of a def or node, with its type and default printed the
 *  way the signature prints them and the text of its `@param` entry. */
function exportParams(
  node: FunctionDefinition | GraphNodeDefinition,
  generator: AgencyGenerator,
  docstring: string | null,
): ExportParam[] {
  const docs = docstring === null ? [] : paramDocs(docstring);
  return node.parameters.map((param) => ({
    name: param.name,
    type: generator.paramTypeOf(param),
    default: generator.paramDefaultOf(param),
    description: docs.find((doc) => doc.name === param.name)?.text || null,
  }));
}

function localExportInfos(
  node: AgencyNode,
  generator: AgencyGenerator,
  effects: Record<string, string[]>,
  aliases: Record<string, TypeAliasEntry>,
  constants: ValueArgBindings,
): ExportInfo[] {
  // Deliberate, unlike the throw below: that guards unknown KINDS.
  if (isHidden((node as { tags?: Tag[] }).tags)) return [];
  if (node.type === "function" && node.exported) {
    const name = declaredName(node.functionName);
    if (isInternalExport(name)) return [];
    const docstring = node.docString
      ? docStringText(docStringWithConstantsWritten(node.docString, constants))
      : null;
    return [
      {
        name,
        kind: "def",
        signature: generator.signatureOf(node),
        returnType: generator.returnTypeOf(node),
        returnsResult: returnsResult(node, aliases),
        docstring,
        params: exportParams(node, generator, docstring),
        effects: effects[name] ?? [],
        destructive: node.markers?.destructive === true,
        idempotent: node.markers?.idempotent === true,
        handoff: node.markers?.handoff === true,
        reexportedFrom: null,
      },
    ];
  }
  if (node.type === "graphNode" && node.exported) {
    const name = declaredName(node.nodeName);
    if (isInternalExport(name)) return [];
    const docstring = node.docString
      ? docStringText(docStringWithConstantsWritten(node.docString, constants))
      : null;
    return [
      {
        name,
        kind: "node",
        signature: generator.signatureOf(node),
        returnType: generator.returnTypeOf(node),
        returnsResult: returnsResult(node, aliases),
        docstring,
        params: exportParams(node, generator, docstring),
        effects: effects[name] ?? [],
        // Nodes carry no tool markers; only defs can be declared
        // destructive or idempotent.
        destructive: false,
        idempotent: false,
        handoff: false,
        reexportedFrom: null,
      },
    ];
  }
  if (node.type === "typeAlias" && node.exported) {
    if (isInternalExport(node.aliasName)) return [];
    return [
      {
        name: node.aliasName,
        kind: "type",
        signature: generator.signatureOf(node),
        returnType: null,
        returnsResult: false,
        docstring: node.docComment ? docCommentText(node.docComment) : null,
        params: [],
        effects: [],
        destructive: false,
        idempotent: false,
        handoff: false,
        reexportedFrom: null,
      },
    ];
  }
  if (node.type === "assignment" && node.exported && node.declKind) {
    // `export const version: string = ...` — one entry per bound name
    // (destructuring exports bind several). The signature stays to the
    // declaration shape (`const name: type`); values can be arbitrarily
    // large and belong to the source, not the surface.
    const names = node.pattern ? patternBinders(node.pattern) : [node.variableName];
    const typeStr = node.typeHint ? `: ${variableTypeToString(node.typeHint, {}, true)}` : "";
    return names
      .filter((name) => !isInternalExport(name))
      .map((name) => ({
        name,
        kind: "const" as const,
        signature: `${node.declKind} ${name}${node.pattern ? "" : typeStr}`,
        returnType: null,
        returnsResult: false,
        docstring: null,
        params: [],
        effects: [],
        destructive: false,
        idempotent: false,
        handoff: false,
        reexportedFrom: null,
      }));
  }
  // Fail LOUDLY on any exported declaration kind this dispatch does not
  // know: a silent `return []` here is how a whole class of exports
  // vanishes from the reported surface without any test noticing (the
  // exact failure mode re-exports had before they were handled). The
  // throw surfaces through `try _describe(...)` as a Result failure.
  if ((node as { exported?: boolean }).exported === true) {
    throw new Error(
      `describe does not handle exported "${node.type}" declarations yet — add a branch to localExportInfos`,
    );
  }
  return [];
}

/** What a re-export contributes: the entries it exposes, and the names it
 *  passes on as hidden. */
type ReExportResult = { infos: ExportInfo[]; hiddenNames: string[] };

function reExportInfos(node: ExportFromStatement, visited: string[]): ReExportResult {
  const from = node.modulePath;
  if (isResolvableReExport(node)) {
    const abs = resolveAgencyImportPath(from, "");
    const located = wholePath(abs);
    if (!visited.includes(abs) && stat(located.root, located.target) !== null) {
      const inner = describeSource(readText(located.root, located.target), [...visited, abs]);
      if (node.body.kind === "starExport") {
        return {
          infos: inner.info.exports.map((info) => ({ ...info, reexportedFrom: from })),
          // A star re-exposes the whole surface, so it re-exposes the
          // whole hidden set with it.
          hiddenNames: inner.hiddenNames,
        };
      }
      const byName: Record<string, ExportInfo> = Object.create(null);
      for (const info of inner.info.exports) byName[info.name] = info;
      return {
        infos: resolveNamedReExports(node.body, from, byName, inner.hiddenNames),
        hiddenNames: reExportedHiddenNames(node.body, inner.hiddenNames),
      };
    }
  }
  // Unresolvable: we cannot read the source module, so we cannot know
  // what it hides. Reporting nothing hidden is the honest answer.
  if (node.body.kind === "starExport") {
    return { infos: [thinReExport("*", "*", from)], hiddenNames: [] };
  }
  return {
    infos: resolveNamedReExports(node.body, from, Object.create(null), []),
    hiddenNames: [],
  };
}

/** The local names this module exposes for names the source module hides
 *  — under the local alias, since that is what the next module out asks
 *  for. Exported for tests: a re-export chain deep enough to exercise it
 *  cannot be built from the stdlib as it stands. */
export function reExportedHiddenNames(body: NamedExportBody, innerHidden: string[]): string[] {
  return body.names
    .filter((sourceName) => innerHidden.includes(sourceName))
    .map((sourceName) => body.aliases[sourceName] ?? sourceName);
}

function resolveNamedReExports(
  body: NamedExportBody,
  from: string,
  byName: Record<string, ExportInfo>,
  hiddenNames: string[],
): ExportInfo[] {
  return body.names.flatMap((sourceName) => {
    const localName = body.aliases[sourceName] ?? sourceName;
    if (isInternalExport(localName)) return [];
    // Otherwise a hidden name looks merely absent and falls through to
    // thinReExport, reappearing as a bogus "reexport" entry.
    if (hiddenNames.includes(sourceName)) return [];
    const found = Object.hasOwn(byName, sourceName) ? byName[sourceName] : null;
    const base = found ?? thinReExport(sourceName, localName, from);
    return [
      {
        ...base,
        name: localName,
        reexportedFrom: from,
        // Re-export sites may add tool markers the source did not have.
        destructive: base.destructive || (body.destructiveNames ?? []).includes(sourceName),
        idempotent: base.idempotent || (body.idempotentNames ?? []).includes(sourceName),
        // A re-export cannot add handoff; it comes only from the def.
        handoff: base.handoff,
      },
    ];
  });
}

/** What is reportable about a re-export whose source module cannot be
 *  read here. Effects carry the "unknown" sentinel — same philosophy as
 *  getEffects: never silently under-report what code might do. */
function thinReExport(sourceName: string, localName: string, from: string): ExportInfo {
  const spelled =
    sourceName === "*"
      ? `export * from "${from}"`
      : sourceName === localName
        ? `export { ${sourceName} } from "${from}"`
        : `export { ${sourceName} as ${localName} } from "${from}"`;
  return {
    name: localName,
    kind: "reexport",
    signature: spelled,
    returnType: null,
    returnsResult: false,
    docstring: null,
    params: [],
    effects: ["unknown"],
    destructive: false,
    idempotent: false,
    handoff: false,
    reexportedFrom: from,
  };
}

// The real file path is handed to the type-checker so relative imports in
// `source` resolve against `dir` (transitive imports may still walk outside
// `dir` — typechecking is read-only so this is intentional).
//
// No import policy applies here, unlike _compileFile. The coding agent runs
// this over the user's own project, which may import TypeScript and npm
// packages. `_typecheck(strict: true)` is the check that applies the policy.
export function _typecheckFile(dir: string, filename: string): TypeCheckReport {
  const target = resolveInSandbox(dir, filename);
  return typeCheckSource(readText(fixedRoot(dir), filename), target);
}

// ---------------------------------------------------------------------------
// AST + formatter primitives
// ---------------------------------------------------------------------------
//
// _parseAST / _writeAST / _format / _formatFile / _walkAST and friends are
// all centered on a single principle: there is exactly one AST → source
// path (`generateAgency`) and exactly one source → AST path
// (`parseAgency` with `applyTemplate: false, lower: false`). That
// combination matches what `pnpm run fmt` does and is what makes
// round-tripping work: patterns aren't lowered to their desugared form,
// so the generator can print them back as patterns.

function parseSource(source: string): AgencyProgram {
  // Match the format path: don't apply the template (we want source line
  // numbers untouched) and don't lower patterns (the generator needs to
  // print them back as patterns). `replaceBlankLines` preserves blank
  // lines through the parser as it does in the CLI format command.
  const result = parseAgency(replaceBlankLines(source), {}, false, false);
  if (!result.success) {
    throw new Error(result.message ?? "Failed to parse Agency source");
  }
  return result.result;
}

export function _parseAST(source: string): AgencyProgram {
  return parseSource(source);
}

export async function _writeAST(
  ast: AgencyProgram,
  dir: string,
  filename: string,
  overwrite: boolean,
): Promise<boolean> {
  // Delegate to _write so all writes share path resolution, sandbox
  // containment, and existence checks. `overwrite: false` maps to
  // create-only mode. Missing folders are created, as `write` creates
  // them: the path was checked and approved with its folders missing.
  const source = generateAgency(ast);
  const mode = overwrite ? "overwrite" : "create-only";
  return _write(dir, filename, source, mode, true);
}

export function _format(source: string): string {
  return generateAgency(_parseAST(source));
}

export function _formatFile(dir: string, filename: string): boolean {
  resolveInSandbox(dir, filename);
  const sandbox = fixedRoot(dir);
  const source = readText(sandbox, filename);
  const formatted = generateAgency(_parseAST(source));
  // Skip the write if formatting is a no-op — avoids touching mtime
  // when nothing actually changed. Matches Prettier / rustfmt behavior.
  if (formatted !== source) {
    writeText(sandbox, filename, formatted);
  }
  return true;
}

// ---------------------------------------------------------------------------
// walkAST
// ---------------------------------------------------------------------------

export type WalkASTVisit = {
  node: AgencyNode;
  ancestors: AgencyNode[];
};

// Deep-clone the AST, enumerate every visit (pre-order) into a flat array,
// and hand both back. The Agency wrapper iterates `visits` calling the
// user's visitor; the visits hold references into `clone`, so in-place
// mutation in the visitor lands in `clone` and is returned. We reuse the
// existing `walkNodesArray` from lib/utils/node.ts as the single source
// of truth for traversal — when the parser learns a new node kind, this
// picks it up for free.
//
// SEMANTICS: The visit list is built BEFORE the visitor runs. If the
// visitor mutates a parent during the walk, the children that were
// already buffered into the visit list are still walked (against the
// pre-mutation state). This is documented in walkAST's docstring.
export function _walkAST(ast: AgencyProgram): {
  clone: AgencyProgram;
  visits: WalkASTVisit[];
} {
  const clone = deepCopy(ast);
  const visits: WalkASTVisit[] = [];
  for (const { node, ancestors } of walkNodesArray(clone.nodes)) {
    visits.push({ node, ancestors: ancestors as AgencyNode[] });
  }
  return { clone, visits };
}

// ---------------------------------------------------------------------------
// Convenience queries on source
// ---------------------------------------------------------------------------
//
// Source-string-in helpers for the common "I just want the imports / the
// function definitions / etc. out of this file" case. All three
// convenience wrappers delegate to _getNodesOfType — do NOT reimplement
// the parse-and-walk dance per wrapper.

export function _getNodesOfType(source: string, types: string[]): AgencyNode[] {
  const ast = _parseAST(source);
  const wanted = new Set(types);
  return walkNodesArray(ast.nodes)
    .map((v) => v.node)
    .filter((n) => wanted.has(n.type));
}

// _getImports / _getFunctions / _getGraphNodes are convenience wrappers
// around _getNodesOfType. They live in stdlib/agency.agency as Agency
// functions that call getNodesOfType directly — no need for TS stubs.

// ---------------------------------------------------------------------------
// filterImports
// ---------------------------------------------------------------------------

export function _filterImports(
  source: string,
  allowedPackages: string[],
  excludedPackages: string[],
  allowKinds: string[],
  excludeKinds: string[],
): { source: string; filtered: boolean } {
  const ast = _parseAST(source);
  // Unknown kind strings in allowKinds/excludeKinds are silently ignored —
  // `importKind` only ever returns one of the four canonical strings, so
  // a bogus entry like "fish" can never match. The cast just satisfies
  // the type system.
  const policy: ImportPolicy = {
    allowedPackages,
    excludedPackages,
    allowKinds: allowKinds as ImportKind[],
    excludeKinds: excludeKinds as ImportKind[],
  };
  const originalCount = ast.nodes.length;
  ast.nodes = ast.nodes.filter(
    (n) =>
      !(n.type === "importStatement") || isImportAllowed((n as ImportStatement).modulePath, policy),
  );
  const filtered = ast.nodes.length !== originalCount;
  return { source: generateAgency(ast), filtered };
}

/** Deterministic text for a run failure carried into case feedback: the
 *  message, followed by the failure's data as stable JSON when it has any. */
export function _failureFeedback(message: string, data: Record<string, unknown>): string {
  if (Object.keys(data).length === 0) return message;
  try {
    return `${message} ${JSON.stringify(data)}`;
  } catch {
    return message;
  }
}

/** "" = pass; otherwise the failing diff. Backs std::agency's test():
 *  the one exact-match verdict shared with the CLI runner. */
export function _exactVerdictFeedback(actual: unknown, expected: unknown): string {
  const verdict = exactVerdictValue(actual, expected);
  return verdict.pass ? "" : verdict.feedback;
}

// ---------------------------------------------------------------------------
// testFile() seam. It performs its read ONLY when called, so the Agency
// layer gates it with a std::read interrupt first.
// ---------------------------------------------------------------------------

export type TestFileCaseWire = {
  node: string;
  args: Record<string, unknown>;
  expected: unknown;
  interrupts: ParsedInterrupt[];
  wallClock?: number;
  description?: string;
};

export type ParsedTestFileWire = {
  sourceFile: string;
  defaultTimeoutMs?: number;
  cases: TestFileCaseWire[];
};

/** Reads and validates a sandbox-profile .test.json. Every case is
 *  converted up front, so a bad file is a whole-call failure before
 *  test() can launch anything. An escaping filename is refused by
 *  resolveInSandbox BEFORE any read. */
export function _readTestFileSandbox(dir: string, filename: string): ParsedTestFileWire {
  resolveInSandbox(dir, filename);
  const parsed = parseTestFileSandbox(readText(fixedRoot(dir), filename), filename);
  const wire: ParsedTestFileWire = {
    // sourceFile is declared relative to the .test.json, so a nested
    // suite ("sub/suite.test.json") tests "sub/<source>", not "<source>".
    sourceFile: join(dirname(filename), parsed.sourceFile),
    cases: parsed.cases.map((c) => {
      const wireCase: TestFileCaseWire = {
        node: c.nodeName,
        args: c.args,
        expected: c.expected,
        interrupts: c.interrupts,
      };
      if (c.timeoutMs !== undefined) wireCase.wallClock = c.timeoutMs;
      if (c.description !== undefined) wireCase.description = c.description;
      return wireCase;
    }),
  };
  if (parsed.defaultTimeoutMs !== undefined) wire.defaultTimeoutMs = parsed.defaultTimeoutMs;
  return wire;
}
