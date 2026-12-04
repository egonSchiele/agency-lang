import * as fs from "fs";
import * as path from "path";
import { hasProjectConfig } from "./target.js";

/** Folder → the module root found from it, or "" when no folder at or above
 *  it has a root file. Pass the same object to every call in one compile so
 *  each folder is looked up once. Never keep one across compiles: a root
 *  file added in between would be missed. */
export type ModuleRootCache = Record<string, string>;

/** True when `dir` holds a file that marks a module root. */
export function hasModuleRootFile(dir: string): boolean {
  return hasProjectConfig(dir) || fs.existsSync(path.join(dir, "package.json"));
}

/** The nearest folder at or above `file` that has a module root file, or
 *  null when none has. */
export function findModuleRoot(file: string, cache: ModuleRootCache = {}): string | null {
  const ownFolder = path.dirname(file);
  const walked: string[] = [];
  let found: string | null = null;
  for (let dir = ownFolder; ; dir = path.dirname(dir)) {
    const cached = cache[dir];
    if (cached !== undefined) {
      found = cached === "" ? null : cached;
      break;
    }
    walked.push(dir);
    if (hasModuleRootFile(dir)) {
      found = dir;
      break;
    }
    if (path.dirname(dir) === dir) {
      break;
    }
  }
  for (const dir of walked) {
    cache[dir] = found ?? "";
  }
  return found;
}

/** The nearest folder at or above `file` with an agency.json,
 *  agency.local.json, or package.json; the file's own folder when none has.
 *  The nearest root file wins whatever its kind, so a package's ids depend
 *  only on the package and not on what sits above it. */
export function moduleRootFor(file: string, cache?: ModuleRootCache): string {
  return findModuleRoot(file, cache) ?? path.dirname(file);
}

/** A module's id: its path relative to its module root, with `/` separators.
 *  `absoluteFile` must be absolute. The id uses the path as given, with no
 *  realpath: symlinks are not supported. */
export function moduleIdFor(absoluteFile: string, cache?: ModuleRootCache): string {
  return path.relative(moduleRootFor(absoluteFile, cache), absoluteFile).split(path.sep).join("/");
}

/** Where the source for `moduleId` would be, for a module under the same
 *  module root as `program`: any file of the program, source or compiled.
 *  The caller checks that the file exists. */
export function sourcePathForModuleId(moduleId: string, program: string): string {
  return path.join(moduleRootFor(program), ...moduleId.split("/"));
}
