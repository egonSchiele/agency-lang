import { isNonTemplatedStdlib } from "../importPaths.js";
import { namesBoundBy } from "../preprocessors/prunePreludeShadows.js";
import { OFFERED_CALL_HELPER } from "../runtime/blockNames.js";
import type { AgencyNode } from "../types.js";
import { diagnostic } from "./diagnostics.js";
import type { TypeCheckError } from "./types.js";

/** Prelude functions that code the compiler writes calls by name:
 *
 *  - `_guard`, which every `guard(...) { }` lowers to (guardDesugar.ts).
 *    Another `_guard` would skip budget metering.
 *  - `_invokeOffered`, which the `__callOffered` node calls
 *    (addOfferedCallNode.ts). Another `_invokeOffered` would be what every
 *    tool another agent calls runs through. */
export const COMPILER_HELPER_NAMES: readonly string[] = ["_guard", OFFERED_CALL_HELPER];

/**
 * Refuses a program that binds a compiler helper's name at the top of a
 * file: a `def`, a `node`, a global, a type, or an import from another
 * module. The generated call would reach that binding and not the
 * prelude's. Keeping the prelude import does not stop it, because esbuild
 * drops an import that a declaration of the same name replaces.
 *
 * This needs only the tree, so both compile paths call it with the type
 * checker on or off. `stdlib/index.agency` is where these functions are
 * defined, so it is not checked.
 */
export function compilerHelperRefusals(
  programNodes: AgencyNode[],
  absPath: string,
): TypeCheckError[] {
  if (isNonTemplatedStdlib(absPath)) {
    return [];
  }
  return programNodes.flatMap((node) =>
    namesBoundBy(node)
      .filter((name) => COMPILER_HELPER_NAMES.includes(name))
      .map((name) => diagnostic("reservedBuiltinRedefined", { name }, node.loc ?? null)),
  );
}
