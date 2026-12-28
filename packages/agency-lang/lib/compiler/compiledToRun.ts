/** The result of compiling a program to a file, and the text of a failure. */
import { formatImportResolutionError, ImportResolutionError } from "@/importResolutionError.js";
import { CallbackLiftError } from "@/preprocessors/liftCallbacks.js";
import { CompileClosureError } from "./compileClosure.js";

/** `Path` is `string | null` for a compile that may be given a folder, which
 *  has no single output file. */
export type CompiledToRun<Path extends string | null = string> =
  { ok: true; scriptPath: Path } | { ok: false; errors: string[] };

/** A bug in the compiler, as opposed to a mistake in the program being
 *  compiled. The compiler raises a plain `Error` for plenty of real user
 *  mistakes (an uninstalled `pkg::`, a re-export cycle), so the class is what
 *  separates them. The type checker raises a `TypeError` for a few user
 *  mistakes too, so a caller must still report one, with its stack.
 *  `SyntaxError` is left out on purpose — `JSON.parse` on a malformed
 *  package.json raises one, and that is the user's file, not our bug. */
export function isInternalBug(error: unknown): boolean {
  return (
    error instanceof TypeError || error instanceof RangeError || error instanceof ReferenceError
  );
}

/** What to print for an exception a compile threw. `file` is the file being
 *  compiled, for an error that does not name one itself. */
export function compileErrorText(error: unknown, file?: string): string {
  if (error instanceof CompileClosureError) {
    return error.message;
  }
  if (error instanceof ImportResolutionError) {
    return formatImportResolutionError(error, file);
  }
  if (!(error instanceof Error)) {
    return String(error);
  }
  const text = isInternalBug(error) ? (error.stack ?? error.message) : error.message;
  if (file === undefined) {
    return text;
  }
  const loc = error instanceof CallbackLiftError ? error.loc : undefined;
  const where = loc === undefined ? file : `${file}:${loc.line + 1}:${loc.col + 1}`;
  return `${where} - error: ${text}`;
}
