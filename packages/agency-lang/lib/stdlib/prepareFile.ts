import path from "#path";
import { currentHost } from "../runtime/currentHost.js";
import { fileLimitsRefusal, type FileLimits } from "./fileLimits.js";
import type { ContainedPath, FileOperation } from "./prepareContainedPath.js";

/**
 * One path to its real folder and name, checked against the four limit
 * lists. A non-empty `baseDir` resolves a relative `file` first; the lists'
 * `.` entries are spelled against the real path of `baseDir` (or the host's
 * working folder). Throws the refusal's message before any interrupt exists.
 */
export async function prepareFile(
  file: string,
  operation: FileOperation,
  mayBeMissing: boolean,
  limits: FileLimits,
  baseDir: string,
): Promise<ContainedPath> {
  const host = currentHost();
  const resolved = withBase(file, baseDir);
  const located = await host.files.locateFile(resolved, operation, mayBeMissing);
  const realBase = await host.files.realDir(baseDir === "" ? host.system.cwd() : baseDir);
  const refusal = fileLimitsRefusal(path.join(located.dir, located.filename), limits, realBase);
  if (refusal !== null) {
    throw new Error(refusal);
  }
  return located;
}

function withBase(file: string, baseDir: string): string {
  if (baseDir === "" || file === "" || file.startsWith("~")) {
    return file;
  }
  return path.resolve(baseDir, file);
}
