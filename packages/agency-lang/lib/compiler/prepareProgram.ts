/**
 * The one pipeline from Agency source text to a `CompilationUnit`.
 *
 * Every path that checks names goes through here, so a new step is added
 * once. Callers differ only through `PrepareOptions`; see
 * docs/dev/compiler/prepare-program.md.
 */
import type { AgencyConfig } from "@/config/config.js";
import type { AgencyProgram } from "@/types.js";
import type { ImportStatement } from "@/types/importStatement.js";
import type { SourceLocation } from "@/types/base.js";
import { buildCompilationUnit, type CompilationUnit } from "@/compilationUnit.js";
import { formatImportResolutionError, ImportResolutionError } from "@/importResolutionError.js";
import { isNonTemplatedStdlib, resolveAgencyImportPath } from "@/importPaths.js";
import { parseAgency, type ParseAgencyErrorData } from "@/parser.js";
import { PRELUDE_NAMES } from "@/prelude.js";
import { expandSplices } from "@/preprocessors/expandSplices.js";
import { resolveImports } from "@/preprocessors/importResolver.js";
import { CallbackLiftError, liftCallbackBlocks } from "@/preprocessors/liftCallbacks.js";
import { addOfferedCallNode } from "@/preprocessors/addOfferedCallNode.js";
import { decoratorProblems } from "@/preprocessors/decoratorDesugar.js";
import { prunePreludeShadows } from "@/preprocessors/prunePreludeShadows.js";
import { resolveReExports } from "@/preprocessors/resolveReExports.js";
import { SymbolTable } from "@/symbolTable.js";
import { formatSpliceDiagnostic } from "./splice/report.js";
import type { SpliceDiagnostic } from "./splice/types.js";

export type ParseFailure = {
  stage: "parse";
  message: string;
  errorData?: ParseAgencyErrorData;
};

/** `vet` refused the program. */
export type VetFailure = { stage: "vet"; message: string };

export type SpliceFailure = { stage: "splice"; splice: SpliceDiagnostic };

/** A splice whose generator the caller or the config declined to run. */
export type SpliceRefusal = SpliceFailure & { splice: { diagnostic: "spliceRefused" } };

/** A failed symbol table build, re-export, or import. `error` is whatever
 *  was thrown, which is not always an ImportResolutionError. */
export type ImportFailure = { stage: "imports"; error: unknown };

/** A `callback("onX") { ... }` block the lifting pass refuses. */
export type LiftFailure = { stage: "lift"; message: string; loc?: SourceLocation };

/** A decorator tag that cannot lower: an unknown name, a def decorating
 *  itself, or a tag on anything but a top-level def. */
export type DecoratorFailure = { stage: "decorators"; message: string; loc?: SourceLocation };

export type PipelineDiagnostic =
  ParseFailure | VetFailure | SpliceFailure | ImportFailure | LiftFailure | DecoratorFailure;

export type PrepareOptions = {
  /** Prepend the prelude import to the text before parsing. The editor
   *  passes false so positions match the buffer; the prelude import is then
   *  added to the parsed program instead. Default true. */
  applyTemplate?: boolean;
  /** Honor `import test { ... }`. Only the editor and the test runner may;
   *  anything that compiles code to run it must not. Default false. */
  allowTestImports?: boolean;
  /** Continue past a splice that will not expand or an import that will not
   *  resolve, so the rest of the file is still checked. An editor and the
   *  analysis commands want this. A build does not. Default false. */
  keepGoing?: boolean;
  /** Refuse a splice instead of running its generator. Default true. Pass
   *  false to let the `refuseSplices` config setting decide. */
  refuseSplices?: boolean;
  /** The editor uses a shorter limit than the build. */
  spliceWallClockMs?: number;
  /** Leave a relative import alone instead of resolving it. For source
   *  checked at a made-up path, where `./helper.agency` cannot resolve and
   *  saying so would blame the user for the caller's own limitation.
   *  Default false. */
  ignoreRelativeImports?: boolean;
  /** A table the caller already built, for example one shared across files. */
  symbolTable?: SymbolTable;
  /** Reasons to refuse this program, or none. Runs on the program as written,
   *  before any generator does, and again once splices have expanded,
   *  because a generator can emit imports of its own. */
  vet?: (program: AgencyProgram) => string[];
};

export type PreparedProgram = {
  ok: true;
  program: AgencyProgram;
  info: CompilationUnit;
  symbolTable: SymbolTable;
  /** The parse as written, before any step rewrote it. The linter reads this. */
  parsed: AgencyProgram;
  /** Empty unless `keepGoing` let the pipeline past a failure. */
  diagnostics: PipelineDiagnostic[];
};

export type PrepareFailure = { ok: false; diagnostics: PipelineDiagnostic[] };

export type PrepareResult = PreparedProgram | PrepareFailure;

/** The import the parser template prepends, as a node. Both render
 *  PRELUDE_NAMES, so the editor and the compiler agree on what is in scope.
 *  Added next to any `std::index` import the user wrote, since theirs may
 *  name only a subset. Skipped when the table has no std::index loaded:
 *  every prelude name would then report as undefined. Skipped too for the
 *  two stdlib files the build itself leaves un-templated, which would
 *  otherwise import the very names they declare. */
function withPreludeImport(
  program: AgencyProgram,
  symbolTable: SymbolTable,
  filePath: string,
): AgencyProgram {
  if (isNonTemplatedStdlib(filePath)) {
    return program;
  }
  let stdlibPath: string;
  try {
    stdlibPath = resolveAgencyImportPath("std::index", filePath);
  } catch {
    // No stdlib to resolve against, so there is no prelude to import.
    return program;
  }
  if (!symbolTable.has(stdlibPath)) {
    return program;
  }
  const prelude: ImportStatement = {
    type: "importStatement",
    importedNames: [{ type: "namedImport", importedNames: [...PRELUDE_NAMES], aliases: {} }],
    modulePath: "std::index",
    isAgencyImport: true,
  };
  return { ...program, nodes: [prelude, ...program.nodes] };
}

/** prunePreludeShadows edits `std::index` imports in place, including ones
 *  the user wrote. Copying those few nodes keeps `parsed` as written. */
function withOwnPreludeImports(program: AgencyProgram): AgencyProgram {
  const nodes = program.nodes.map((node) =>
    node.type === "importStatement" && node.modulePath === "std::index"
      ? structuredClone(node)
      : node,
  );
  return { ...program, nodes };
}

/** A bug in the pipeline, as opposed to a mistake in the program being
 *  prepared. Import machinery raises a plain `Error` for plenty of real user
 *  mistakes (an uninstalled `pkg::`, a re-export cycle), so the class is what
 *  separates them: nothing here raises these deliberately. Reporting one as
 *  an import error would hide the stack in the one case that needs it.
 *  `SyntaxError` is left out on purpose — `JSON.parse` on a malformed
 *  package.json raises one, and that is the user's file, not our bug. */
function isInternalBug(error: unknown): boolean {
  return (
    error instanceof TypeError || error instanceof RangeError || error instanceof ReferenceError
  );
}

export function prepareProgram(
  source: string,
  filePath: string,
  config: AgencyConfig,
  options: PrepareOptions = {},
): PrepareResult {
  const applyTemplate = options.applyTemplate ?? true;
  const keepGoing = options.keepGoing ?? false;
  const vet = options.vet ?? (() => []);
  const diagnostics: PipelineDiagnostic[] = [];
  const failed = (diagnostic: PipelineDiagnostic): PrepareFailure => ({
    ok: false,
    diagnostics: [...diagnostics, diagnostic],
  });
  const refusals = (program: AgencyProgram): VetFailure[] =>
    vet(program).map((message) => ({ stage: "vet", message }));

  const parseResult = parseAgency(source, config, applyTemplate);
  if (!parseResult.success) {
    return failed({
      stage: "parse",
      message: parseResult.message ?? "Failed to parse Agency source",
      errorData: parseResult.errorData,
    });
  }
  const parsed = parseResult.result;

  const refusedAsWritten = refusals(parsed);
  if (refusedAsWritten.length > 0) {
    return { ok: false, diagnostics: refusedAsWritten };
  }

  let symbolTable: SymbolTable;
  try {
    symbolTable = options.symbolTable ?? SymbolTable.build(filePath, config);
  } catch (error) {
    if (isInternalBug(error)) {
      throw error;
    }
    return failed({ stage: "imports", error });
  }

  // Splices first: the declarations a generator returns must be in the
  // program before anything looks names up in it.
  const spliced = expandSplices(parsed, filePath, config, {
    symbolTable,
    refuseSplices: options.refuseSplices,
    wallClockMs: options.spliceWallClockMs,
  });
  if (!spliced.ok) {
    const failure: SpliceFailure = { stage: "splice", splice: spliced.diagnostic };
    if (!keepGoing) {
      return failed(failure);
    }
    diagnostics.push(failure);
  }
  const expanded = spliced.ok ? spliced.value : parsed;

  const refusedExpanded = refusals(expanded);
  if (refusedExpanded.length > 0) {
    return { ok: false, diagnostics: [...diagnostics, ...refusedExpanded] };
  }

  const withPrelude = applyTemplate ? expanded : withPreludeImport(expanded, symbolTable, filePath);
  // A file may declare its own `map` or `print`. The build drops that name
  // from the prelude import; doing it here keeps the checker from reporting
  // a clash the build has already settled.
  const pruned = withOwnPreludeImports(withPrelude);
  prunePreludeShadows(pruned);

  let reExported: AgencyProgram;
  try {
    reExported = resolveReExports(pruned, symbolTable, filePath);
  } catch (error) {
    if (isInternalBug(error)) {
      throw error;
    }
    // A bad re-export (a cycle, say) leaves no usable module graph, so this
    // stops even under keepGoing.
    return failed({ stage: "imports", error });
  }

  let resolved = reExported;
  try {
    resolved = resolveImports(reExported, symbolTable, filePath, {
      allowTestImports: options.allowTestImports ?? false,
      ignoreRelativeImports: options.ignoreRelativeImports ?? false,
      onUnresolvable: keepGoing
        ? (error) => diagnostics.push({ stage: "imports", error })
        : undefined,
    });
  } catch (error) {
    if (isInternalBug(error)) {
      throw error;
    }
    if (!keepGoing) {
      return failed({ stage: "imports", error });
    }
    // Keep the program with its imports unresolved: one bad import must
    // not blank every other diagnostic in the file.
    diagnostics.push({ stage: "imports", error });
  }

  // Lifting makes each `callback("onX") { ... }` body a top-level def, so it
  // lands in the compilation unit and is checked like any other function.
  // A refused block is reported like any other mistake: the editor runs this
  // on every keystroke, and a half-typed callback must not take the server
  // down. The unlifted program still checks, minus the lifted bodies.
  let program = resolved;
  try {
    program = liftCallbackBlocks(resolved);
  } catch (error) {
    if (!(error instanceof CallbackLiftError)) {
      throw error;
    }
    const failure: LiftFailure = { stage: "lift", message: error.message, loc: error.loc };
    if (!keepGoing) {
      return failed(failure);
    }
    diagnostics.push(failure);
  }
  program = addOfferedCallNode(program);
  const info = buildCompilationUnit(program, symbolTable, filePath, source);

  // A decorator is reported here, not by the type checker, because the
  // checker is off by default and a typo in a decorator name would
  // otherwise surface as an undefined function at runtime. The lowering
  // itself happens later (TypeChecker constructor, TypescriptPreprocessor)
  // and lowers whatever it is given; this is the check that the names are
  // real and the tags are on defs.
  const decoratorFailures: DecoratorFailure[] = decoratorProblems(program, info).map((problem) => ({
    stage: "decorators",
    message: problem.message,
    loc: problem.loc,
  }));
  if (decoratorFailures.length > 0 && !keepGoing) {
    return failed(decoratorFailures[0]);
  }
  diagnostics.push(...decoratorFailures);
  return { ok: true, program, info, symbolTable, parsed, diagnostics };
}

/** Whether a splice was refused, as opposed to one that failed to expand.
 *  The names it would have generated are missing from the program, so type
 *  errors about them are false. */
export function isSpliceRefusal(found: PipelineDiagnostic): found is SpliceRefusal {
  return found.stage === "splice" && found.splice.diagnostic === "spliceRefused";
}

/** Rethrow what an "imports" failure caught. For callers whose contract is
 *  that a bad import throws. */
export function throwImportFailures(diagnostics: PipelineDiagnostic[]): void {
  for (const diagnostic of diagnostics) {
    if (diagnostic.stage === "imports") {
      throw diagnostic.error;
    }
  }
}

/** One failure as a line of text that names its file, for callers that
 *  report errors as strings. Leave `filePath` out when the path means nothing
 *  to the reader, such as a temporary file. */
export function describeDiagnostic(found: PipelineDiagnostic, filePath?: string): string {
  if (found.stage === "splice") {
    return formatSpliceDiagnostic(found.splice, filePath);
  }
  if (found.stage === "imports") {
    const error = asImportResolutionError(found.error);
    return formatImportResolutionError(error, filePath);
  }
  if (filePath === undefined) {
    return found.message;
  }
  // A lift or decorator failure knows where it is; say so the way a type
  // error does (1-indexed, from the 0-indexed loc).
  const loc = "loc" in found ? found.loc : undefined;
  const where = loc === undefined ? filePath : `${filePath}:${loc.line + 1}:${loc.col + 1}`;
  return `${where} - error: ${found.message}`;
}

function asImportResolutionError(error: unknown): ImportResolutionError {
  if (error instanceof ImportResolutionError) {
    return error;
  }
  return new ImportResolutionError(error instanceof Error ? error.message : String(error));
}
