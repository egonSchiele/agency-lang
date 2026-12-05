import path from "path";
import { pathToFileURL } from "url";

/**
 * Loads a compiled Agency program and checks that it is one. This is the
 * one place in the codebase that imports a path known only at run time.
 *
 * `version` is appended to the import URL so a file rewritten at the same
 * path loads as new code instead of Node's cached module. Node keeps every
 * distinct module URL for the life of the process, so each new `version`
 * adds a module to memory that is never freed.
 */
export async function loadCompiledModule(
  compiledPath: string,
  version: string,
  who: string,
): Promise<Record<string, unknown>> {
  const baseUrl = pathToFileURL(path.resolve(compiledPath)).href;
  const moduleUrl = `${baseUrl}?v=${encodeURIComponent(version)}`;
  // eslint-disable-next-line no-restricted-syntax -- compiled module URL is only known at runtime
  const mod = await import(moduleUrl);
  const moduleExports = mod as Record<string, unknown>;

  // Fail fast with a clear message when the target is not a compiled Agency
  // serve module. `hasInterrupts` is called unguarded when a node returns,
  // and a stale bundle without the serve exports would otherwise surface as
  // a confusing runtime error.
  if (
    typeof moduleExports.hasInterrupts !== "function" ||
    typeof moduleExports.__respondToInterruptsForServe !== "function"
  ) {
    throw new Error(
      `${who}: ${compiledPath} is not a compiled Agency serve module ` +
        `(missing hasInterrupts / serve exports — recompile with the current Agency).`,
    );
  }
  return moduleExports;
}
