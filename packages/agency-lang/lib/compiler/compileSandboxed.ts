/**
 * The sandboxed compile entry point: validate the untrusted closure, then
 * compile it from the validated mirror. This is the boundary where thrown
 * validation errors become CompileResult failures — the stdlib caller never
 * receives a throw.
 */
import * as path from "path";
import { CompileResult } from "./compile.js";
import { ClosureEntry, ClosureValidationError, validateClosure } from "./closureValidator.js";
import { compileValidatedClosure } from "./compileValidatedClosure.js";
import type { TrustedModules } from "./trustedModules.js";
// The synchronous file operations of nodeHost, not host.files: the compiler
// has no run to take a host from.
import { resolveUnder, root, writeText } from "@/host/node/nodeFiles.js";

export { compileValidatedClosure } from "./compileValidatedClosure.js";

export type CompileSandboxedArgs = {
  entry: ClosureEntry;
  /** Confinement boundary for local imports. "" = no local imports possible. */
  dir: string;
  /** Enforce the reviewed JS-globals allowlist. `--agency-only` sets this, for
   *  the program and for every program it compiles, and so does
   *  `compile(strict: true)` from `std::agency`. See compileValidatedClosure. */
  enforceJsGlobals?: boolean;
  fingerprintModuleIds?: boolean;
  /** Resolved trusted modules. Only std::workflow passes a non-empty list;
   *  see docs/dev/runtime/trusted-modules.md. */
  trustedModules?: TrustedModules[];
};

export function compileSandboxed(args: CompileSandboxedArgs): CompileResult {
  try {
    const closure = validateClosure({
      entry: args.entry,
      dir: args.dir,
      trustedModules: args.trustedModules,
    });
    return compileValidatedClosure(closure, {
      enforceJsGlobals: args.enforceJsGlobals,
      fingerprintModuleIds: args.fingerprintModuleIds,
    });
  } catch (e) {
    if (e instanceof ClosureValidationError) {
      return { success: false, errors: e.violations };
    }
    return { success: false, errors: [e instanceof Error ? e.message : String(e)] };
  }
}

export type AgencyOnlyCompile = { ok: true; scriptPath: string } | { ok: false; errors: string[] };

/** `--agency-only`: compile `sourceFile` through the validator and write the
 *  result beside the sources, `<name>.js` next to each `<name>.agency`, the
 *  same layout `compile()` produces. A refusal is returned, not thrown.
 *
 *  Whoever wrote the program also chose what else is in its folder, so an
 *  output name that is a symlink is refused, and then nothing is written. */
export function compileAgencyOnly(sourceFile: string): AgencyOnlyCompile {
  const absolute = path.resolve(sourceFile);
  const dir = path.dirname(absolute);
  const result = compileSandboxed({
    entry: { file: path.basename(absolute) },
    dir,
    enforceJsGlobals: true,
    fingerprintModuleIds: true,
  });
  if (!result.success) return { ok: false, errors: result.errors };
  const scriptPath = absolute.replace(/\.agency$/, ".js");
  const outputs = { ...result.modules, [path.basename(scriptPath)]: result.code };
  const errors = writeOutputs(dir, outputs);
  return errors.length > 0 ? { ok: false, errors } : { ok: true, scriptPath };
}

/** Write each compiled file at its path under `dir`, and return what went
 *  wrong. Every path is checked before the first file is written. */
function writeOutputs(dir: string, outputs: Record<string, string>): string[] {
  const folder = root(dir);
  const refused = Object.keys(outputs).flatMap((relPath) =>
    writeProblems(relPath, () => resolveUnder(folder, relPath)),
  );
  if (refused.length > 0) {
    return refused;
  }
  return Object.entries(outputs).flatMap(([relPath, code]) =>
    writeProblems(relPath, () => writeText(folder, relPath, code)),
  );
}

function writeProblems(relPath: string, attempt: () => void): string[] {
  try {
    attempt();
    return [];
  } catch (error) {
    return [`cannot write '${relPath}': ${error instanceof Error ? error.message : String(error)}`];
  }
}
