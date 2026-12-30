/**
 * Pure compilation pipeline for Agency source strings.
 * No process.exit(), no console.log(). Returns errors as data.
 */
import { AgencyConfig } from "@/config/config.js";
import { AgencyProgram, generateTypeScript } from "@/index.js";
import { initPlanForModule, type InitPlanForModule } from "@/backends/typescriptGenerator.js";
import { describeDiagnostic, prepareProgram, throwImportFailures } from "./prepareProgram.js";
import { formatErrors, typeCheck } from "@/typeChecker/index.js";
import { buildCompiledClosure, CompileClosureError } from "./compileClosure.js";
import { transformSync } from "esbuild";
import { nanoid } from "nanoid";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { pathToFileURL } from "url";
import { ImportPolicy, isImportAllowed, isStdlibImport, isPkgImport } from "../importPaths.js";
import { CompileStrategy } from "../importStrategy.js";
import { getAllImports } from "@/analysis/imports.js";
import { codeFromStringRefusals, namesOwnedBy } from "@/typeChecker/codeFromStrings.js";
import { publicNodeRefusals } from "@/typeChecker/publicNodes.js";
import { compilerHelperRefusals } from "@/typeChecker/compilerHelperNames.js";
import { docStringRefusals } from "@/typeChecker/docStringConstants.js";
import { rejectionConditionRefusals } from "@/typeChecker/rejectionConditions.js";

type CompileSuccess = {
  success: true;
  code: string;
  moduleId: string;
  /** Multi-file compiles only (compileValidatedClosure): compiled JS for
   *  every non-entry module in the closure, keyed by the POSIX relative
   *  path its import rewrites point at ("helper.js"). The runtime
   *  materializes these beside the entry script. */
  modules?: Record<string, string>;
  /** Multi-file compiles only: where the entry script sits in that same
   *  layout ("sub/main.js"), so its relative imports resolve. Absent means
   *  the entry is materialized alone at the root. */
  entryPath?: string;
  /** Multi-file compiles only: the absolute compiled paths of the trusted
   *  modules this program loads (docs/dev/runtime/trusted-modules.md),
   *  sorted. Empty or absent when it loads none. */
  trustedModules?: string[];
};

type CompileFailure = {
  success: false;
  errors: string[];
};

export type CompileResult = CompileSuccess | CompileFailure;

function useStableModuleIds(
  plan: InitPlanForModule,
  mirrorModuleId: string,
  stableModuleId: string,
): InitPlanForModule {
  const remap = (moduleId: string): string =>
    path.resolve(
      path.dirname(stableModuleId),
      path.relative(path.dirname(mirrorModuleId), moduleId),
    );
  const remapAwaitModules = (modules: InitPlanForModule["staticAwaitModules"]) =>
    modules.map((module) => ({ ...module, sourceModuleId: remap(module.sourceModuleId) }));

  return {
    ...plan,
    registryModuleId: stableModuleId,
    staticAwaitModules: remapAwaitModules(plan.staticAwaitModules),
    globalAwaitModules: remapAwaitModules(plan.globalAwaitModules),
    resolveImportedName: (localName) => {
      const resolved = plan.resolveImportedName(localName);
      return resolved === null
        ? null
        : { ...resolved, sourceModuleId: remap(resolved.sourceModuleId) };
    },
  };
}

// Options accepted by compileSource. Mostly the standard AgencyConfig that
// the rest of the pipeline takes, plus one compileSource-specific knob:
// `imports`. We keep `imports` out of the global AgencyConfig because it's
// only meaningful at this entry point — used when compiling
// agent-supplied source destined for subprocess execution.
export type CompileSourceOptions = AgencyConfig & {
  /**
   * Declarative import policy. Disallowed imports cause compilation to
   * fail with one error per violating import path.
   * See `lib/importPaths.ts` for the ImportPolicy shape.
   */
  imports?: ImportPolicy;
  /**
   * Real on-disk path of the file to compile. Given it, `compileSource` compiles
   * at that path — where sibling `.agency` files live — so relative imports
   * resolve. Without it, `source` is written to an isolated temp file, so
   * relative imports cannot resolve (single-file compile). A host that stores
   * multi-file agents on disk passes this to compile each file against its real
   * neighbors.
   *
   * When set, the file at this path is authoritative: it is parsed AND used for
   * symbol/import resolution, so the two can't diverge. The `source` argument is
   * ignored (pass the file's contents for clarity, but the disk file wins).
   */
  sourcePath?: string;
  /** Stable module identity for checkpoint fingerprints. Omit for ephemeral
   * subprocess programs whose generated module id is intentionally random. */
  fingerprintModuleId?: string;
  /** Import specifiers in this source that name a trusted module, mapped to
   *  that module's absolute compiled path. Set by compileValidatedClosure
   *  from the validator's record; each such import is emitted as the
   *  compiled path instead of a mirrored sibling. */
  trustedImports?: Record<string, string>;
};

// Walk every import in the program and reject anything that fails the
// policy. Returns one message per violating import (not just the first).
//
// IMPORTANT: uses getAllImports (NOT getImports) so we see EVERY import,
// including raw npm/Node modules. getImports filters those out and would
// let `import fs from "fs"` slip past the check — that was the bug this
// check exists to close.
//
// `import nodes { ... }` (deprecated) is reported with kind "node" by
// getAllImports — but to the policy that's a "local" import because it
// always references another .agency file. Classify it that way so a
// `allowKinds: ["stdlib"]` policy still rejects it (the legacy behavior).
function importPolicyViolations(program: AgencyProgram, policy: ImportPolicy): string[] {
  // getAllImports surfaces both `importStatement` and the deprecated
  // `import nodes { ... }` form. importKind() already classifies any
  // path ending in `.agency` as "local", so we can pass paths through
  // unchanged regardless of which import form they came from.
  return getAllImports(program)
    .filter(({ path: importPath }) => !isImportAllowed(importPath, policy))
    .map(
      ({ path: importPath }) =>
        `Import '${importPath}' is not allowed under the configured import policy.`,
    );
}

export { typeCheckSource, getEffectsFromSource, getEffectsFromSourceAt } from "./typecheck.js";
export type { TypeCheckDiagnostic, TypeCheckReport } from "./typecheck.js";

export function compileSource(source: string, config: CompileSourceOptions): CompileResult {
  const moduleId = `agency_${nanoid()}`;
  const generatedModuleId = config.fingerprintModuleId ?? moduleId;
  // SymbolTable.build() walks the file system from the source's path to resolve
  // imports. With a caller-supplied sourcePath (the file is already on disk
  // beside its siblings), compile at that path so relative `.agency` imports
  // resolve. Otherwise write to an isolated temp file — relative imports cannot
  // resolve there, by design (single-file compile).
  let tempDir: string | undefined;
  let syntheticPath: string;
  if (config.sourcePath) {
    syntheticPath = config.sourcePath;
  } else {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "agency-compile-"));
    syntheticPath = path.join(tempDir, `${moduleId}.agency`);
    fs.writeFileSync(syntheticPath, source, "utf-8");
  }

  // The file at `syntheticPath` is the single source of truth: SymbolTable.build
  // and buildCompiledClosure read the entrypoint and its imports from there, so
  // parse the SAME bytes rather than the passed `source`. In the temp-file case
  // that file IS `source` (just written); with a caller `sourcePath` this reads
  // the on-disk file, so the AST and symbol/import resolution can't diverge.
  const compiledSource = config.sourcePath ? fs.readFileSync(syntheticPath, "utf-8") : source;

  try {
    // 1-4. Parse, expand splices, resolve imports, build the compilation
    // unit. The import policy is `vet`, so it judges the source as the author
    // wrote it before any generator runs, and again after splices expand.
    // `import test` stays denied (the default): this compiles agent-authored
    // source for the run() subprocess sandbox.
    const policy = config.imports;
    const prepared = prepareProgram(compiledSource, syntheticPath, config, {
      vet: policy ? (program) => importPolicyViolations(program, policy) : undefined,
      // This is a build, so it runs generators unless the config refuses.
      refuseSplices: false,
    });
    if (!prepared.ok) {
      throwImportFailures(prepared.diagnostics);
      return {
        success: false,
        // Name the caller's file. A temporary path means nothing to the reader.
        errors: prepared.diagnostics.map((found) => describeDiagnostic(found, config.sourcePath)),
      };
    }
    const { program: liftedProgram, info } = prepared;

    // `eval` and `Function` are refused whether or not the checker is on.
    const codeFromStrings = codeFromStringRefusals(
      liftedProgram.nodes,
      namesOwnedBy(liftedProgram.nodes, info),
    );
    if (codeFromStrings.length > 0) {
      return { success: false, errors: [formatErrors(codeFromStrings)] };
    }

    // So is a `public` node with a name or parameters the agent server
    // does not know: what a program offers must not depend on a setting.
    const publicNodes = publicNodeRefusals(liftedProgram.nodes);
    if (publicNodes.length > 0) {
      return { success: false, errors: [formatErrors(publicNodes)] };
    }

    // And so is a binding that would take the place of a function the
    // compiler's own code calls, such as the one every guard lowers to.
    const helpers = compilerHelperRefusals(liftedProgram.nodes, path.resolve(syntheticPath));
    if (helpers.length > 0) {
      return { success: false, errors: [formatErrors(helpers)] };
    }

    // And a docstring that interpolates anything but a constant.
    const docStrings = docStringRefusals(liftedProgram.nodes);
    if (docStrings.length > 0) {
      return { success: false, errors: [formatErrors(docStrings)] };
    }

    // And a condition that a rejected interrupt would make true.
    const rejectionConditions = rejectionConditionRefusals(
      liftedProgram.nodes,
      info.returnedRejectionsByFunction ?? {},
    );
    if (rejectionConditions.length > 0) {
      return { success: false, errors: [formatErrors(rejectionConditions)] };
    }

    // 5. Type check
    if (config.typechecker?.enabled || config.typechecker?.strict) {
      const { errors } = typeCheck(liftedProgram, config, info);
      if (errors.length > 0) {
        const hasFatal = errors.some((e) => e.severity === "error");
        if (hasFatal) {
          return {
            success: false,
            errors: [formatErrors(errors)],
          };
        }
      }
    }

    // 6. Rewrite import paths. A trusted import becomes a `file:` URL of
    // the host's compiled file, which Node imports from anywhere whatever
    // characters the path holds; the sandbox compiles nothing trusted.
    const strategy = new CompileStrategy({ targetExt: ".js" });
    const trustedImports = config.trustedImports ?? {};
    const compiledUrl = (specifier: string): string | undefined => {
      const trustedPath = trustedImports[specifier];
      return trustedPath === undefined ? undefined : pathToFileURL(trustedPath).href;
    };
    liftedProgram.nodes.forEach((node) => {
      if (node.type === "importNodeStatement") {
        // The generator writes a node import's path as it is, with
        // `.agency` swapped for `.js`; a trusted one must point at the
        // host's file instead.
        node.agencyFile = compiledUrl(node.agencyFile) ?? node.agencyFile;
        return;
      }
      if (node.type !== "importStatement") return;
      if (isStdlibImport(node.modulePath) || isPkgImport(node.modulePath)) return;
      node.modulePath =
        compiledUrl(node.modulePath) ?? strategy.rewriteImport(node.modulePath, syntheticPath);
    });

    // 6b. Build the closure analysis to detect cycles + populate the
    // per-module init plan (topsort ordering + cross-module awaits).
    // CompileClosureError surfaces as a `CompileFailure` per this
    // module's contract — no `process.exit`.
    let closure;
    try {
      closure = buildCompiledClosure(syntheticPath, config);
    } catch (e) {
      if (e instanceof CompileClosureError) {
        return { success: false, errors: [e.message] };
      }
      throw e;
    }

    // 7. Generate TypeScript. No output file: this code is loaded from
    // wherever the subprocess writes it, so it records no source file.
    // A trusted module's init is registered under the host's own source
    // path, and this plan names it by its mirror path, so the await finds
    // nothing and returns at once; the closure-wide bootstrap in runNode
    // runs every registered init anyway. The cost: an entry's `static`
    // initialiser may not read a trusted module's global.
    const mirrorInitPlan = initPlanForModule(closure, syntheticPath);
    const initPlan =
      config.fingerprintModuleId === undefined
        ? mirrorInitPlan
        : useStableModuleIds(mirrorInitPlan, syntheticPath, config.fingerprintModuleId);
    const generatedCode = generateTypeScript(
      liftedProgram,
      config,
      info,
      generatedModuleId,
      undefined,
      initPlan,
      config.fingerprintModuleId !== undefined,
    );

    // 8. Transpile TS → JS
    const result = transformSync(generatedCode, {
      loader: "ts",
      format: "esm",
      supported: { "top-level-await": true },
    });

    return {
      success: true,
      code: result.code,
      moduleId,
    };
  } catch (error) {
    return {
      success: false,
      errors: [error instanceof Error ? error.message : String(error)],
    };
  } finally {
    // Clean up temp source file (best-effort — OS cleans tmpdir eventually).
    // Skipped when compiling at a caller-owned sourcePath (no temp dir created).
    if (tempDir && tempDir.startsWith(os.tmpdir())) {
      try {
        fs.rmSync(tempDir, { recursive: true });
      } catch (_) {
        // Ignore cleanup failures — temp files in os.tmpdir() are ephemeral
      }
    }
  }
}
