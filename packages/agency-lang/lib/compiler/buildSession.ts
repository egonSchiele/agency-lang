/**
 * The single owner of compile-pipeline caching and orchestration.
 *
 * Before this module, "how does compilation caching work" required reading
 * four places: parseCache.ts (parse memo), commands.ts (three module
 * globals + compileMany + ensureCompiledClosure), precompile.ts (config
 * grouping + cross-config assert), and the directory branch of compile().
 * A BuildSession now owns all of that state and logic; defaultSession.ts
 * keeps the module-level entry points.
 *
 * Contract (spec "Boundary constraints"): buildCompiledClosure remains a
 * pure exported function — compileSource (lib/compiler/compile.ts) calls
 * it directly for in-memory sandbox compiles and must not be affected.
 *
 * PR 2 adds `freshness`/the manifest here. Until then every compile is a
 * full compile (the historical behavior).
 */
import { AgencyConfig } from "@/config/config.js";
import { AgencyProgram, generateTypeScript } from "@/index.js";
import { initPlanForModule } from "@/backends/typescriptGenerator.js";
import { resolveImports } from "@/preprocessors/importResolver.js";
import { resolveReExports } from "@/preprocessors/resolveReExports.js";
import { liftCallbackBlocks } from "@/preprocessors/liftCallbacks.js";
import { addOfferedCallNode } from "@/preprocessors/addOfferedCallNode.js";
import { decoratorProblems } from "@/preprocessors/decoratorDesugar.js";
import { expandSplices } from "@/preprocessors/expandSplices.js";
import { formatSpliceDiagnostic } from "./splice/report.js";
import { buildCompilationUnit, CompilationUnit } from "@/compilationUnit.js";
import { SymbolTable } from "@/symbolTable.js";
import { formatErrors, formatDiagnosticsHint, typeCheck } from "@/typeChecker/index.js";
import { isPlatformDiagnostic } from "@/typeChecker/platformCheck.js";
import { unwrapRefusals } from "@/typeChecker/unwrapChecks.js";
import { asyncRefusals } from "@/typeChecker/asyncChecks.js";
import { docStringRefusals } from "@/typeChecker/docStringConstants.js";
import { gotoRefusals } from "@/typeChecker/gotoChecks.js";
import { loopVariableRefusals } from "@/typeChecker/loopVariableChecks.js";
import { rejectionConditionRefusals } from "@/typeChecker/rejectionConditions.js";
import { codeFromStringRefusals, namesOwnedBy } from "@/typeChecker/codeFromStrings.js";
import { publicNodeRefusals } from "@/typeChecker/publicNodes.js";
import { compilerHelperRefusals } from "@/typeChecker/compilerHelperNames.js";
import type { TypeCheckError } from "@/typeChecker/types.js";
import {
  agencyImportTargets,
  buildCompiledClosure,
  CompileClosureError,
  programHasPkgImport,
  type CompiledClosure,
} from "@/compiler/compileClosure.js";
import {
  createManifestTracker,
  NOOP_TRACKER,
  type Freshness,
  type ManifestTracker,
} from "./manifestTracker.js";
import { configKeyInFolder, writeFileAtomic } from "./buildManifest.js";
import { trustedModulesRefusal } from "./trustedModules.js";
import { compileErrorText, type CompiledToRun } from "./compiledToRun.js";
import { moduleIdFor } from "@/config/moduleId.js";
import { dependencyFingerprint } from "./depFingerprint.js";
import { transformSync } from "esbuild";
import * as fs from "fs";
import * as path from "path";
import {
  getStdlibDir,
  isNonTemplatedStdlib,
  isPkgImport,
  isStdlibImport,
  resolveAgencyImportPath,
} from "@/importPaths.js";
import { CompileStrategy, type ImportStrategy } from "@/importStrategy.js";
import { parseAgencyFileCached } from "@/parseCache.js";
import { getImports } from "@/analysis/imports.js";
import { findRecursively } from "@/utils/findRecursively.js";

export type CompileOptions = {
  ts?: boolean;
  symbolTable?: SymbolTable;
  importStrategy?: ImportStrategy;
  /** Suppress the per-file `input → output (in Nms)` progress line. */
  quiet?: boolean;
  /** Test-harness only. Honors `import test { … }`. Never set outside the
   *  test runner / analysis paths — kept off AgencyConfig so agent source
   *  cannot enable it. */
  allowTestImports?: boolean;
  /** Skip policy. "incremental" (default) consults and records the
   *  manifest; "force" recompiles everything but rewrites it (--force);
   *  "always" is internal (allowTestImports / --ts / caller-supplied
   *  importStrategy) and touches nothing. */
  freshness?: Freshness;
  /** The folder the config was loaded from, as an absolute path. A
   *  `sandbox.trustedModules` entry is relative to it. It travels beside
   *  the config, never inside it: the config is written to the build
   *  manifest. A config with that list and no folder is refused. */
  configDir?: string;
};

/** Options for the private per-file compile. A table passed as `symbolTable`
 *  is used as it is: a parent compile passes its own to the files it imports. */
type CompileEntryOptions = CompileOptions & {
  /** One table built for the whole run. Each file compiles against `viewFrom(file)` of it. */
  runSymbolTable?: SymbolTable;
};

export type CompileRequest = {
  /** Files or directories. One entry = the legacy per-entry path
   *  (covers-check closure, stdlib carve-out); many = one union closure. */
  entries: string[];
  /** Single non-directory entry only: explicit output path. */
  outputFile?: string;
} & CompileOptions;

/**
 * A set of entry files sharing one effective config. The canonical config
 * key is NOT part of this type: it is the session's own integrity
 * mechanism (the cross-config assert compares it, and PR 2 makes it a
 * manifest field), so the session derives it — a caller-supplied key that
 * canonicalized differently would silently weaken the assert.
 */
export type CompileGroup = {
  /** Base-config marker or the local-`agency.json` dir, for error messages. */
  label: string;
  config: AgencyConfig;
  /** See `CompileOptions.configDir`. */
  configDir?: string;
  /** Absolute `.agency` entry paths. */
  files: string[];
};

// The only place freshness OVERRIDES live; the policy MEANING lives in
// the tracker factory. A caller-supplied importStrategy shapes emitted
// bytes (RunStrategy rewrites .ts import specifiers and transpiles
// sibling .ts deps on disk — run/runAgencyNode/coverage paths), and the
// manifest key cannot see it — same disease configKey/hasPkgImports
// prevent, so it forces "always".
function resolveFreshness(options?: CompileOptions & { outputFile?: string }): Freshness {
  // An explicit outputFile also forces "always": a fresh entry only knows
  // the RECORDED output path, so a skip could return the requested path
  // without ever writing it. Unreachable today (the only outputFile caller
  // also passes RunStrategy) but both are public surface — same precedent
  // as --ts: different artifact, not manifest-tracked.
  if (
    options?.allowTestImports ||
    options?.ts ||
    options?.importStrategy ||
    options?.outputFile !== undefined
  ) {
    return "always";
  }
  return options?.freshness ?? "incremental";
}

/** The files `compileGroups` could not compile: absolute source path to its
 *  errors. */
export type CompileFailures = Record<string, string[]>;

/** Files of one group with the import graph that covers them. */
type GroupPart = {
  group: CompileGroup;
  files: string[];
  closure: CompiledClosure;
};

export function createBuildSession(): BuildSession {
  return new BuildSession();
}

export class BuildSession {
  private compiledFiles: Set<string> = new Set();
  // Cached `CompiledClosure` for this session. Built once at the outermost
  // compile call and reused by every per-file emit.
  private currentClosure: CompiledClosure | null = null;
  // Per-operation manifest policy object; NOOP outside operations and for
  // "always" sessions, so every call site is an unconditional one-liner.
  private tracker: ManifestTracker = NOOP_TRACKER;

  /**
   * The one public compile entry point: callers declare WHAT to build
   * (entries + options); the session decides how. A single entry keeps the
   * legacy per-entry closure semantics (covers-check reuse, stdlib
   * carve-out); multiple entries compile under ONE union closure.
   *
   * A program that does not compile is returned as `ok: false`, whatever
   * was thrown: ordinary mistakes reach here as many error classes.
   * `scriptPath` is the output path for a single non-directory entry, null
   * otherwise. Commands that print and exit use `compile` in
   * defaultSession.ts.
   */
  compile(config: AgencyConfig, request: CompileRequest): CompiledToRun<string | null> {
    const { entries, outputFile, ...options } = request;
    if (outputFile !== undefined && entries.length !== 1) {
      throw new Error("outputFile is only valid with a single file entry");
    }
    if (entries.length === 0) {
      return { ok: true, scriptPath: null };
    }
    try {
      this.tracker = createManifestTracker(
        config,
        entries[0],
        resolveFreshness(request),
        options.configDir,
      );
      // Fully-clean fast path: every requested module fresh per the
      // manifest alone — no closure walk, no parsing. Directories expand
      // with the same walker the compile path uses.
      const { files: allFiles, hasDirectory } = expandEntries(entries);
      if (this.tracker.allFresh(allFiles)) {
        for (const file of allFiles) {
          this.compiledFiles.add(file);
        }
        if (!options.quiet) {
          console.log(`${allFiles.length} file(s) up to date`);
        }
        // Match the compile path contract: directory entries return null
        // even when the directory holds exactly one file.
        if (allFiles.length === 1 && !hasDirectory) {
          return { ok: true, scriptPath: this.tracker.outputFor(allFiles[0]) };
        }
        return { ok: true, scriptPath: null };
      }
      if (entries.length === 1) {
        return {
          ok: true,
          scriptPath: this.compileEntry(config, entries[0], outputFile, options),
        };
      }
      this.compileMany(config, entries, options);
      return { ok: true, scriptPath: null };
    } catch (error) {
      // The import graph describes the files as they were when this compile
      // failed. The next compile may follow an edit.
      this.setClosure(null);
      return { ok: false, errors: [compileErrorText(error)] };
    } finally {
      // Modules emitted before a later failure are legitimately fresh, so
      // flushing in finally is correct.
      this.tracker.flush();
      this.tracker = NOOP_TRACKER;
    }
  }

  /** Compile config-heterogeneous groups and return the files that failed.
   *  A file that fails leaves the others alone.
   *
   *  A module reachable from groups whose configs differ fails the files that
   *  import it: compiled output is config-dependent and a sibling `.js` is a
   *  single slot per module, so a shared module would be last-writer-wins. */
  compileGroups(
    groups: CompileGroup[],
    options?: { quiet?: boolean; allowTestImports?: boolean; freshness?: Freshness },
  ): CompileFailures {
    // Null-prototype: keyed by absolute source paths.
    const failures: CompileFailures = Object.create(null);
    const parts = groups.flatMap((group) => splitIntoParts(group, group.files, failures));

    const conflicts = findCrossConfigConflicts(
      parts.map(({ group, closure }) => ({
        label: group.label,
        configKey: configKeyInFolder(group.config, group.configDir),
        modules: Object.keys(closure.programs),
      })),
    );

    for (const { group, files, closure } of parts) {
      const compatible = files.filter((file) => {
        if (conflicts.length === 0) return true;
        const reached = [file, ...transitiveImports(closure, file)];
        const found = conflicts.filter((conflict) => reached.includes(conflict.module));
        if (found.length === 0) return true;
        failures[file] = [configConflictText(found)];
        return false;
      });
      if (compatible.length === 0) continue;
      // Each group gets its own tracker (per-group config identity); the
      // test runner passes allowTestImports, which resolves to "always"
      // and the NOOP tracker — no manifest IO, structurally.
      this.tracker = createManifestTracker(
        group.config,
        compatible[0],
        resolveFreshness(options),
        group.configDir,
      );
      this.setClosure(closure);
      try {
        for (const file of compatible) {
          try {
            this.compileEntry(group.config, file, undefined, {
              quiet: options?.quiet,
              allowTestImports: options?.allowTestImports,
              configDir: group.configDir,
            });
          } catch (error) {
            failures[file] = [compileErrorText(error)];
          }
        }
      } finally {
        this.tracker.flush();
        this.tracker = NOOP_TRACKER;
      }
    }
    if (Object.keys(failures).length > 0) {
      this.setClosure(null);
    }
    return failures;
  }

  /** Drop all cached state (watch-mode rebuild boundary). */
  reset(): void {
    this.setClosure(null);
    this.tracker = NOOP_TRACKER;
  }

  // `compiledFiles` entries are only meaningful under the current closure,
  // so replacing the closure MUST clear the set. Previously that pairing
  // was enforced by hand at three separate call sites; this makes it
  // structural (and protects the additional writers PR 2 introduces).
  private setClosure(closure: CompiledClosure | null): void {
    this.currentClosure = closure;
    this.compiledFiles.clear();
  }

  /** Compile many entries under one union closure, so an import they share
   *  compiles once. */
  private compileMany(config: AgencyConfig, files: string[], options: CompileOptions): void {
    const absFiles = files.map((f) => path.resolve(f));
    this.setClosure(buildCompiledClosure(absFiles, config));
    for (const file of absFiles) {
      this.compileEntry(config, file, undefined, options);
    }
  }

  /**
   * Build the import-closure analysis once per compile session — at the
   * outermost call, before any recursive per-file compile runs. The
   * recursive children reuse the cached closure to get per-module init
   * plans without re-parsing.
   *
   * "Outermost call" = no `options.symbolTable` (passed by recursive
   * children). When the outermost call's entry file changes (e.g. the
   * `agency test` runner iterates several .test.json fixtures in one
   * process), the cached closure no longer covers the new entry's
   * imports so we rebuild and drop the stale `compiledFiles` set.
   * Without that drop, downstream codegen would look up plans for
   * modules that aren't in the closure and emit an empty init plan.
   *
   * Stdlib files compile under their own entry (e.g., when a user runs
   * `agency compile std/...`) but most user code reaches them via
   * `import "std::..."`, which the closure walker intentionally skips.
   * Avoid building a closure rooted at a stdlib file — its imports are
   * structured differently and we don't need the analysis there.
   */
  private ensureCompiledClosure(
    absoluteInputFile: string,
    config: AgencyConfig,
    hasSymbolTable: boolean,
    verbose: boolean,
  ): void {
    const isOutermostCall = !hasSymbolTable;
    const isStdlibEntry = absoluteInputFile.startsWith(getStdlibDir() + path.sep);
    const closureCoversEntry = this.currentClosure?.programs[absoluteInputFile] !== undefined;
    if (!isOutermostCall || isStdlibEntry || closureCoversEntry) return;

    this.setClosure(null);
    const ccStartTime = performance.now();
    this.setClosure(buildCompiledClosure(absoluteInputFile, config));
    const ccEndTime = performance.now();
    logTime({ label: "Built compile closure", start: ccStartTime, end: ccEndTime, verbose });
  }

  // A directory is many entry points — every .agency file under it. To
  // avoid recompiling shared dependencies once per entry, build ONE
  // import closure covering all of them up front and reuse it for every
  // file. Without this, each sibling entry the previous closure didn't
  // cover would clear the per-session cache (see ensureCompiledClosure)
  // and recompile shared deps once per entry. Skipped for:
  //   - recursive child calls (a symbolTable was threaded in) — those
  //     aren't real top-level directory compiles; and
  //   - stdlib dirs, which intentionally compile without a closure (the
  //     same carve-out ensureCompiledClosure makes for stdlib entries).
  private compileDirectory(
    config: AgencyConfig,
    inputFile: string,
    options?: CompileEntryOptions,
  ): null {
    const files = [...findRecursively(inputFile)].map((f) => f.path);
    const absDir = path.resolve(inputFile);
    const isStdlibDir = absDir === getStdlibDir() || absDir.startsWith(getStdlibDir() + path.sep);
    if (!options?.symbolTable && !isStdlibDir && files.length > 0) {
      // The fresh union closure supersedes anything cached for a prior
      // entry (setClosure drops the per-file set so codegen reruns under
      // the new closure).
      this.setClosure(
        buildCompiledClosure(
          files.map((f) => path.resolve(f)),
          config,
        ),
      );
    }
    const runSymbolTable =
      isStdlibDir && !options?.symbolTable ? this.stdlibRunTable(files, config) : null;
    const entryOptions = runSymbolTable ? { ...options, runSymbolTable } : options;
    for (const file of files) {
      this.compileEntry(config, file, undefined, entryOptions);
    }
    return null;
  }

  /**
   * One symbol table for a stdlib folder run, built over the files the
   * manifest says must recompile. A one-file edit then reads only those
   * files' imports, not the whole stdlib: a crawl from a typical stdlib file
   * reaches a few files, while all of them are about 1.4 MB. Non-stdlib
   * folders need no run table, because their closure already holds one.
   */
  private stdlibRunTable(files: string[], config: AgencyConfig): SymbolTable | null {
    const stale = files.map((f) => path.resolve(f)).filter((f) => !this.tracker.isFresh(f));
    return stale.length > 0 ? SymbolTable.buildForRun(stale, config) : null;
  }

  private compileEntry(
    config: AgencyConfig,
    inputFile: string,
    _outputFile?: string,
    options?: CompileEntryOptions,
  ): string | null {
    if (!fs.existsSync(inputFile)) {
      throw new CompileClosureError(`Error: Input file '${inputFile}' not found`);
    }
    const refusal = trustedModulesRefusal(config, options?.configDir);
    if (refusal !== null) {
      throw new CompileClosureError(refusal);
    }
    const stats = fs.statSync(inputFile);
    const verbose = config.verbose ?? false;
    if (stats.isDirectory()) {
      return this.compileDirectory(config, inputFile, options);
    }

    const absoluteInputFile = path.resolve(inputFile);

    const outputFile = _outputFile || outputPathFor(config, inputFile, options?.ts ? ".ts" : ".js");
    if (config.outDir && !_outputFile) {
      fs.mkdirSync(path.resolve(config.outDir), { recursive: true });
    }
    if (this.compiledFiles.has(absoluteInputFile)) {
      return outputFile;
    }

    // Incremental skip — BEFORE the closure build, so a fresh module pays
    // no parse, no analysis, no typecheck, no recursion into imports (its
    // depsHash covers the whole subtree), no emit. The NOOP tracker makes
    // this constant-false for "always" sessions. Deliberately NOT added to
    // compiledFiles here: ensureCompiledClosure below may clear that set,
    // and repeat visits are absorbed by this same check.
    if (this.tracker.isFresh(absoluteInputFile)) {
      return outputFile;
    }

    this.ensureCompiledClosure(absoluteInputFile, config, !!options?.symbolTable, verbose);

    // Added AFTER ensureCompiledClosure: setClosure clears the dedupe set
    // when the closure changes, so an earlier add would be wiped moments
    // later (this ordering predates the manifest and must be preserved).
    this.compiledFiles.add(absoluteInputFile);
    try {
      this.compileFile(config, inputFile, outputFile, options);
    } catch (error) {
      // Another file in this session may import this one. It must fail too,
      // not find this file marked as compiled.
      this.compiledFiles.delete(absoluteInputFile);
      throw new CompileClosureError(compileErrorText(error, absoluteInputFile));
    }
    return outputFile;
  }

  /** Compile one file whose import graph is ready, and the files it imports. */
  private compileFile(
    config: AgencyConfig,
    inputFile: string,
    outputFile: string,
    options?: CompileEntryOptions,
  ): void {
    const compileStartTime = performance.now();
    const verbose = config.verbose ?? false;
    const absoluteInputFile = path.resolve(inputFile);
    const contents = fs.readFileSync(inputFile, "utf-8");
    const applyTemplate = !isNonTemplatedStdlib(absoluteInputFile);
    const parsedProgram = expandSplicesOrThrow(
      parseFileOrThrow(absoluteInputFile, config, applyTemplate, contents),
      absoluteInputFile,
      config,
    );

    const symbolTable = timed(
      `Built symbol table for ${absoluteInputFile}`,
      verbose,
      () =>
        options?.symbolTable ??
        options?.runSymbolTable?.viewFrom(absoluteInputFile) ??
        this.currentClosure?.symbolTable.viewFrom(absoluteInputFile) ??
        SymbolTable.build(absoluteInputFile, config),
    );

    const compilationUnitStartTime = performance.now();
    const reExportedProgram = resolveReExports(parsedProgram, symbolTable, absoluteInputFile);
    const resolvedProgram = resolveImports(reExportedProgram, symbolTable, absoluteInputFile, {
      allowTestImports: options?.allowTestImports ?? false,
    });
    // Lift `callback("onX") { ... }` block bodies to top-level defs.
    // Must run BEFORE buildCompilationUnit and typecheck so the lifted defs
    // appear in functionDefinitions and get their bodies typechecked.
    const liftedProgram = addOfferedCallNode(liftCallbackBlocks(resolvedProgram));
    const info = buildCompilationUnit(liftedProgram, symbolTable, absoluteInputFile, contents);
    checkDecoratorsOrThrow(liftedProgram, info, absoluteInputFile);
    checkTreeRefusalsOrThrow(liftedProgram, info, absoluteInputFile);
    const compilationUnitEndTime = performance.now();
    logTime({
      label: `Built compilation unit for ${absoluteInputFile}`,
      start: compilationUnitStartTime,
      end: compilationUnitEndTime,
      verbose,
    });

    runTypecheck(liftedProgram, config, info, absoluteInputFile, verbose);

    const imports = getImports(resolvedProgram);

    for (const importPath of imports) {
      if (isStdlibImport(importPath) || isPkgImport(importPath)) continue;

      const absPath = resolveAgencyImportPath(importPath, absoluteInputFile);
      this.compileEntry(config, absPath, undefined, { ...options, symbolTable });
    }

    // Rewrite import paths in the AST using the import strategy
    const strategy = options?.importStrategy ?? new CompileStrategy({ targetExt: ".js" });
    const nonAgencyImports: string[] = [];

    liftedProgram.nodes.forEach((node) => {
      if (node.type !== "importStatement") return;
      if (isStdlibImport(node.modulePath) || isPkgImport(node.modulePath)) return;

      node.modulePath = strategy.rewriteImport(node.modulePath, absoluteInputFile);

      if (!node.modulePath.endsWith(".agency")) {
        nonAgencyImports.push(node.modulePath);
      }
    });

    strategy.prepareDependencies(nonAgencyImports, absoluteInputFile);

    const moduleId = moduleIdFor(absoluteInputFile);
    const absoluteOutputFile = path.resolve(outputFile);
    // Per-module init plan view — derived from the cached closure if we
    // built one. Modules not in the closure (e.g., out-of-tree stdlib
    // compiles) fall through to the legacy path with no plan.
    const initPlan = this.currentClosure
      ? initPlanForModule(this.currentClosure, absoluteInputFile)
      : undefined;
    const generatedCode = timed(`Generated code for ${absoluteInputFile}`, verbose, () =>
      generateTypeScript(
        liftedProgram,
        config,
        info,
        moduleId,
        absoluteOutputFile,
        initPlan,
        true,
        options?.configDir,
      ),
    );
    if (options?.ts) {
      writeFileAtomic(outputFile, "// @ts-nocheck\n" + generatedCode);
    } else {
      const result = timed(`Transformed code for ${absoluteInputFile} with esbuild`, verbose, () =>
        transformSync(generatedCode, {
          loader: "ts",
          format: "esm",
          supported: { "top-level-await": true },
        }),
      );
      // Another `agency run` may be starting node on this file right now.
      writeFileAtomic(outputFile, result.code);
      // Record ONLY when the module's deps are knowable. Stdlib modules
      // compile closure-free by design; their deps come from
      // dependencyFingerprint (std::-resolved), which also reports whether
      // the subtree is safely cacheable (splices / unparseable reachable
      // files are not). A module compiled with a caller-threaded
      // symbolTable and no closure (agency serve) has REAL imports the
      // session cannot see — recording deps: [] would poison the manifest
      // with an entry that skips despite edited imports.
      const isStdlibModule = absoluteInputFile.startsWith(getStdlibDir() + path.sep);
      if (isStdlibModule) {
        this.tracker.record(
          absoluteInputFile,
          path.resolve(outputFile),
          dependencyFingerprint(absoluteInputFile, config, { resolveStdlib: true }),
        );
      } else if (this.currentClosure?.programs[absoluteInputFile] !== undefined) {
        const transitiveDeps = transitiveImports(this.currentClosure, absoluteInputFile);
        this.tracker.record(absoluteInputFile, path.resolve(outputFile), {
          deps: transitiveDeps,
          hasPkgImports: subtreeHasPkgImport(
            this.currentClosure,
            absoluteInputFile,
            transitiveDeps,
          ),
          cacheable: true,
        });
      }
    }
    const compileEndTime = performance.now();
    const timeTaken = `${(compileEndTime - compileStartTime).toFixed(2)}ms`;
    if (!options?.quiet) {
      console.log(`${inputFile} → ${outputFile} (in ${timeTaken})`);
    }
  }
}

/** Every module `absModule` imports, directly or through another module. */
function transitiveImports(closure: CompiledClosure, absModule: string): string[] {
  const seen = [absModule];
  for (let i = 0; i < seen.length; i++) {
    const program = closure.programs[seen[i]];
    if (!program) {
      continue;
    }
    for (const target of agencyImportTargets(program, seen[i])) {
      if (!seen.includes(target)) {
        seen.push(target);
      }
    }
  }
  return seen.slice(1);
}

/**
 * Build one import graph for all of a group's files. When that fails, split
 * the files into two halves and try each, so one broken file among a thousand
 * takes about twenty more builds of ever smaller graphs. A single file that
 * fails goes into `failures`. Each half that builds is compiled with its own
 * graph.
 */
function splitIntoParts(
  group: CompileGroup,
  files: string[],
  failures: CompileFailures,
): GroupPart[] {
  if (files.length === 0) {
    return [];
  }
  try {
    return [{ group, files, closure: buildCompiledClosure(files, group.config) }];
  } catch (error) {
    if (files.length === 1) {
      failures[files[0]] = [compileErrorText(error)];
      return [];
    }
    const middle = Math.ceil(files.length / 2);
    return [
      ...splitIntoParts(group, files.slice(0, middle), failures),
      ...splitIntoParts(group, files.slice(middle), failures),
    ];
  }
}

function configConflictText(conflicts: { module: string; labels: string[] }[]): string {
  const lines = conflicts.map((c) => `  ${c.module}\n    reachable from: ${c.labels.join(", ")}`);
  return (
    "Test sources with differing configs share modules. A module's " +
    "compiled .js is a single slot, so this would be last-writer-wins. " +
    "Move the shared module or align the configs:\n" +
    lines.join("\n")
  );
}

export function findCrossConfigConflicts(
  groups: { label: string; configKey: string; modules: string[] }[],
): { module: string; labels: string[] }[] {
  // Null-prototype: keyed by absolute module paths.
  const touchedBy: Record<string, { configKey: string; label: string }[]> = Object.create(null);
  for (const group of groups) {
    for (const module of group.modules) {
      (touchedBy[module] ??= []).push({
        configKey: group.configKey,
        label: group.label,
      });
    }
  }
  const conflicts: { module: string; labels: string[] }[] = [];
  for (const [module, touches] of Object.entries(touchedBy)) {
    const distinctKeys = touches
      .map((t) => t.configKey)
      .filter((key, i, all) => all.indexOf(key) === i);
    if (distinctKeys.length > 1) {
      const labels = touches.map((t) => t.label);
      conflicts.push({ module, labels: labels.filter((l, i) => labels.indexOf(l) === i) });
    }
  }
  return conflicts;
}

// Cached-parse counterpart of `parse()` in lib/cli/commands.ts: it throws
// instead of exiting, and reads through the process-wide parse cache.
function parseFileOrThrow(
  absPath: string,
  config: AgencyConfig,
  applyTemplate: boolean,
  contents: string,
): AgencyProgram {
  const parseResult = parseAgencyFileCached(absPath, config, applyTemplate);
  if (!parseResult.success) {
    throw new CompileClosureError(
      parseResult.message
        ? `Failed to parse Agency program: ${parseResult.message}`
        : `Failed to parse Agency program. ${contents.slice(0, 400)}`,
    );
  }
  return parseResult.result;
}

/** Expand compile-time splices. A splice that cannot expand leaves a program
 *  that cannot compile, so it throws the way a parse failure does. A build
 *  runs generators unless the config refuses. */
function expandSplicesOrThrow(
  program: AgencyProgram,
  absPath: string,
  config: AgencyConfig,
): AgencyProgram {
  const expanded = expandSplices(program, absPath, config, { refuseSplices: false });
  if (!expanded.ok) {
    throw new CompileClosureError(formatSpliceDiagnostic(expanded.diagnostic, absPath));
  }
  return expanded.value;
}

/** Fail the compile when a decorator cannot lower: an unknown name, a tag on
 *  something other than a def, a decorator that takes no block, and the
 *  rest `decoratorProblems` lists. prepareProgram runs the same check for
 *  its callers; this build does not go through prepareProgram, so it runs
 *  the check itself. It does not wait for the type checker, which is off by
 *  default: without this, a typo in a decorator name compiles and fails at
 *  runtime. */
function checkDecoratorsOrThrow(
  program: AgencyProgram,
  info: CompilationUnit,
  absPath: string,
): void {
  const problems = decoratorProblems(program, info);
  if (problems.length === 0) return;
  const lines = problems.map((problem) => {
    const where = problem.loc
      ? `${absPath}:${problem.loc.line + 1}:${problem.loc.col + 1}`
      : absPath;
    return `${where} - error: ${problem.message}`;
  });
  throw new CompileClosureError(lines.join("\n"));
}

/** AG1021 to AG1025 run whether or not the type checker is on. Each marks a
 *  `?` the hoist pass would leave in place, and codegen throws on one, so
 *  the check has to happen here, like the decorator check above. The type
 *  checker stamps the file onto its own errors; these come straight from
 *  the tree, so the file is stamped here for the `file:line:col` prefix.
 *  AG1026 to AG1033 are the same kind of check for `async`: each marks a
 *  call the async lowering cannot take. AG1036 marks a `goto` inside a
 *  block, which would end only the block and then crash when the block
 *  releases its frame. AG4015 and AG4016 mark a write to a `for` loop's
 *  variable, which would be lost when the program pauses. AG3032 marks a call
 *  used as a condition whose rejection would count as true. AG6002 and AG6047
 *  mark what a docstring cannot interpolate. AG4014 refuses `eval` and `Function`, which no
 *  program may name whatever its settings. AG4002 refuses a binding that
 *  would take the place of a function the compiler's own code calls. */
function checkTreeRefusalsOrThrow(
  program: AgencyProgram,
  info: CompilationUnit,
  absPath: string,
): void {
  const errors = [
    ...unwrapRefusals(program.nodes),
    ...asyncRefusals(program.nodes),
    ...gotoRefusals(program.nodes),
    ...loopVariableRefusals(program.nodes),
    ...rejectionConditionRefusals(program.nodes, info.returnedRejectionsByFunction ?? {}),
    ...docStringRefusals(program.nodes),
    ...codeFromStringRefusals(program.nodes, namesOwnedBy(program.nodes, info)),
    ...publicNodeRefusals(program.nodes),
    ...compilerHelperRefusals(program.nodes, absPath),
  ].map((error) => ({ ...error, file: absPath }));
  if (errors.length === 0) return;
  throw new CompileClosureError(formatErrors(errors));
}

function runTypecheck(
  liftedProgram: AgencyProgram,
  config: AgencyConfig,
  info: CompilationUnit,
  absoluteInputFile: string,
  verbose: boolean,
): void {
  const tc = config.typechecker;
  const checkerAsked = tc?.enabled === true || tc?.strict === true;
  // Compiling for another platform runs the checker for the platform
  // check alone: its findings are always fatal, and when nothing else
  // asked for the checker, nothing else is printed.
  const platformAsked = (config.platform ?? "node") !== "node";
  if (!checkerAsked && !platformAsked) return;
  const tcStartTime = performance.now();
  const found = typeCheck(liftedProgram, config, info).errors;
  // Fatal whichever mode the checker is in: the platform diagnostic, and a
  // `?` on a value that is not a Result, which would fail at runtime inside
  // the generated `.value` read with a message that never mentions the `?`.
  const alwaysFatal = (e: TypeCheckError) =>
    isPlatformDiagnostic(e) || e.name === "unwrapNonResult";
  const errors = checkerAsked ? found : found.filter(alwaysFatal);
  const tcEndTime = performance.now();
  logTime({
    label: `Type checked ${absoluteInputFile}`,
    start: tcStartTime,
    end: tcEndTime,
    verbose,
  });
  if (errors.length === 0) return;
  const hint = formatDiagnosticsHint(errors);
  const fatal = errors.some(
    (e) => e.severity === "error" && (tc?.strict === true || alwaysFatal(e)),
  );
  if (fatal) {
    throw new CompileClosureError([formatErrors(errors), ...(hint ? [hint] : [])].join("\n"));
  }
  console.warn(formatErrors(errors));
  // warn-mode output is warnings-first; a hint only fires on error severity
  if (hint) console.warn(hint);
}

function timed<T>(label: string, verbose: boolean, fn: () => T): T {
  const start = performance.now();
  const result = fn();
  logTime({ label, start, end: performance.now(), verbose });
  return result;
}

function logTime({
  label,
  start,
  end,
  verbose,
}: {
  label: string;
  start: number;
  end: number;
  verbose: boolean;
}): void {
  // stderr: under `agency test --json`, stdout holds one JSON document.
  if (verbose) {
    console.error(`${label} in ${(end - start).toFixed(2)}ms`);
  }
}

/** pkg:: imports are invisible to the closure and depsHash; a module whose
 *  subtree touches pkg:: is never skipped (spec). Edge detection is shared
 *  with the closure walker via programHasPkgImport. */
function subtreeHasPkgImport(
  closure: CompiledClosure | null,
  absModule: string,
  transitiveDeps: string[],
): boolean {
  for (const modulePath of [absModule, ...transitiveDeps]) {
    const program = closure?.programs[modulePath];
    if (program && programHasPkgImport(program)) {
      return true;
    }
  }
  return false;
}

/** Expand request entries to absolute FILE paths: directories via the same
 *  walker the compile path uses, files as-is. Fast-path support only —
 *  the compile dispatch itself keeps its dir handling untouched. */
/** Where `compile` writes the output for `inputFile` when no explicit
 *  output path is given. `inputFile` is used as passed, not resolved:
 *  under `outDir`, a relative input keeps its relative layout. */
export function outputPathFor(config: AgencyConfig, inputFile: string, ext: ".js" | ".ts"): string {
  // Anchor the replacement to the extension so that an absolute path
  // containing ".agency" as a substring in a parent directory (e.g.
  // "/Users/me/dev/worksy.agency-init/src/agent.agency") does not get
  // the first match clobbered. See issue #48.
  const outputFile = inputFile.replace(/\.agency$/, ext);
  return config.outDir ? path.join(path.resolve(config.outDir), outputFile) : outputFile;
}

function expandEntries(entries: string[]): { files: string[]; hasDirectory: boolean } {
  const files: string[] = [];
  let hasDirectory = false;
  for (const entry of entries) {
    if (fs.existsSync(entry) && fs.statSync(entry).isDirectory()) {
      hasDirectory = true;
      for (const found of findRecursively(entry)) {
        files.push(path.resolve(found.path));
      }
    } else {
      files.push(path.resolve(entry));
    }
  }
  return { files, hasDirectory };
}
