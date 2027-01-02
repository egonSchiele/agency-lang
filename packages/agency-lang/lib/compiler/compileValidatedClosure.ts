/**
 * Compiles a ValidatedClosure from a private mirror of its validated bytes.
 *
 * The TOCTOU boundary this file owns: compilation must consume exactly what
 * the validator read. Every validated file is written to a fresh private
 * mirror at its own relative path, so `compileSource` (which reads imports
 * from disk) resolves each relative import to the mirrored copy and never
 * touches the caller's directory again. This works because the validator
 * refused symlinks: with no links, a file's relative imports resolve the
 * same way in the mirror as in the original tree.
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { compileSource, CompileResult } from "./compile.js";
import type { ImportKind } from "../importPaths.js";
import { openValidatedClosure, ValidatedClosure } from "./closureValidator.js";
import { safeDeleteDirectoryWithin } from "../utils.js";

const PRIVATE_DIRECTORY_MODE = 0o700;

/** The typechecker settings `--agency-only` compiles with: unqualified
 *  names resolve against the reviewed SANDBOX_JS_GLOBALS allowlist, and a
 *  name that resolves to nothing is an error. */
export const SANDBOX_NAME_CHECKS = {
  jsGlobals: "sandbox" as const,
  undefinedFunctions: "error" as const,
  undefinedVariables: "error" as const,
};

export type CompileValidatedClosureOptions = {
  /** Enforce the reviewed JS-globals allowlist (jsGlobals:"sandbox"). The
   *  `--agency-only` entry point sets this, and so does a `compile` from
   *  `std::agency` that is called with `strict: true` or by a program under
   *  `--agency-only`. Any other `compile` is a trusted program's, whose child
   *  programs may name JS globals, so it leaves this off. */
  enforceJsGlobals?: boolean;
  fingerprintModuleIds?: boolean;
};

export function compileValidatedClosure(
  closure: ValidatedClosure,
  options: CompileValidatedClosureOptions = {},
): CompileResult {
  const data = openValidatedClosure(closure);
  const entry = data.modules[data.entryModuleId];
  if (entry?.trusted === true) {
    return {
      success: false,
      errors: [
        `'${entry.relPath}' is a trusted module, so it can't be started as a program itself. ` +
          "Call one of its functions with runFunction, or import it from another program.",
      ],
    };
  }
  const mirrorRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agency-sandbox-"));
  fs.chmodSync(mirrorRoot, PRIVATE_DIRECTORY_MODE);
  // A module's id is its path from the nearest folder with a root file
  // (lib/config/moduleId.ts). The temp folder has none, so without this
  // file every mirrored module's id would be its bare file name, and
  // tools/util.agency and agents/util.agency would share one. Nothing in
  // this compile reads the file as config: the config is passed in.
  fs.writeFileSync(path.join(mirrorRoot, "agency.json"), "{}", "utf-8");
  try {
    let entrySource = "";
    let entryMirrorPath = "";
    let entryRelPath = "";
    let entryTrustedImports: Record<string, string> = {};
    const mirrored: {
      moduleId: string;
      relPath: string;
      source: string;
      mirrorPath: string;
      trustedImports: Record<string, string>;
    }[] = [];
    // Every module goes into the mirror, so the typechecker and the closure
    // builder see a complete tree. Only the untrusted ones are compiled: a
    // trusted module is loaded from the host's compiled file.
    for (const [moduleId, mod] of Object.entries(data.modules)) {
      const target = path.join(mirrorRoot, ...mod.relPath.split(path.posix.sep));
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, mod.source, "utf-8");
      if (moduleId === data.entryModuleId) {
        entrySource = mod.source;
        entryMirrorPath = target;
        entryRelPath = mod.relPath;
        entryTrustedImports = mod.trustedImports;
      } else if (!mod.trusted) {
        mirrored.push({
          moduleId,
          relPath: mod.relPath,
          source: mod.source,
          mirrorPath: target,
          trustedImports: mod.trustedImports,
        });
      }
    }
    const trustedModules = Object.values(data.modules)
      .flatMap((mod) => Object.values(mod.trustedImports))
      .filter((file, index, all) => all.indexOf(file) === index)
      .sort();
    if (entryMirrorPath === "") {
      return { success: false, errors: ["internal: validated closure has no entry module"] };
    }
    // Under `--agency-only`, jsGlobals:"sandbox" restricts unqualified names to
    // the reviewed SANDBOX_JS_GLOBALS allowlist and every unresolved name
    // becomes a hard error, so pure Agency code cannot reach a host global
    // (process, fetch, eval, ...) with no interrupt. Defense in depth for
    // running untrusted code; see docs/dev/security/goal.md. A trusted
    // program's `compile` shares this code and leaves all of this off, because
    // its child programs may name JS globals.
    const jsGlobalsCheck = options.enforceJsGlobals ? SANDBOX_NAME_CHECKS : {};
    // No setting from an agency.json is passed here. One beside an untrusted
    // program could name JavaScript in `client.providerModules`, which loads
    // before any handler exists.
    const sandboxOptions = {
      typechecker: { enabled: true, ...jsGlobalsCheck },
      // Belt on top of validation: the mirror contains only validated
      // content, but keep the policy on so a regression fails closed.
      imports: { allowKinds: ["stdlib", "local"] as ImportKind[] },
    };
    const entryResult = compileSource(entrySource, {
      ...sandboxOptions,
      sourcePath: entryMirrorPath,
      fingerprintModuleId: options.fingerprintModuleIds ? data.entryModuleId : undefined,
      trustedImports: entryTrustedImports,
    });
    if (!entryResult.success) return entryResult;
    // The entry's generated JS imports each local module by relative path
    // ("./helper.js"), so every module in the closure must be compiled and
    // carried in the result — the runtime materializes them beside the
    // entry script at fork time.
    const modules: Record<string, string> = {};
    for (const mod of mirrored) {
      const result = compileSource(mod.source, {
        ...sandboxOptions,
        sourcePath: mod.mirrorPath,
        fingerprintModuleId: options.fingerprintModuleIds ? mod.moduleId : undefined,
        trustedImports: mod.trustedImports,
      });
      if (!result.success) {
        return {
          success: false,
          errors: result.errors.map((err) => `${mod.relPath}: ${err}`),
        };
      }
      modules[mod.relPath.replace(/\.agency$/, ".js")] = result.code;
    }
    if (mirrored.length === 0) {
      return { ...entryResult, trustedModules };
    }
    // The entry keeps its place in the layout: a nested entry importing a
    // sibling emits "./helper.js", which only resolves from the same dir.
    return {
      ...entryResult,
      modules,
      entryPath: entryRelPath.replace(/\.agency$/, ".js"),
      trustedModules,
    };
  } finally {
    safeDeleteDirectoryWithin(os.tmpdir(), mirrorRoot);
  }
}
