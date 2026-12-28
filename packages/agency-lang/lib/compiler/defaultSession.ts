import type { AgencyConfig } from "@/config/config.js";

import { createBuildSession, type BuildSession, type CompileOptions } from "./buildSession.js";

// The default session backing the module-level entry points
// (compile/resetCompilationCache). Deliberately the ONLY
// compile-pipeline state in this file: processes are single-session by
// nature, and watch mode resets it between rebuilds. All pipeline logic
// lives in buildSession.ts.
//
// Created LAZILY, not at module top level: `agency pack` bundles compiled
// programs whose import chain reaches small helpers near this module. An
// eager createBuildSession() call is a top-level side effect that defeats
// esbuild tree-shaking and drags the entire codegen subtree into every
// packed artifact (~16k extra lines, caught by pack.test.ts).
let defaultSession: BuildSession | null = null;

function getDefaultSession(): BuildSession {
  return (defaultSession ??= createBuildSession());
}

export function resetCompilationCache(): void {
  defaultSession = null;
}

/**
 * Compile an .agency file (or directory of them) to JavaScript. A program
 * that does not compile prints its errors and ends the process, which is
 * what a command wants when it compiles before its real work starts. A
 * caller that has more to do after a failure uses
 * `createBuildSession().compile`, which returns the errors.
 */
export function compile(
  config: AgencyConfig,
  inputFile: string,
  _outputFile?: string,
  options?: CompileOptions,
): string | null {
  const compiled = getDefaultSession().compile(config, {
    entries: [inputFile],
    outputFile: _outputFile,
    ...options,
  });
  if (!compiled.ok) {
    console.error(compiled.errors.join("\n"));
    process.exit(1);
  }
  return compiled.scriptPath;
}
