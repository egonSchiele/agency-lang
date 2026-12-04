/**
 * Two modules with the same module id in one program.
 *
 * A module id is the file's path from its module root (see
 * `lib/config/moduleId.ts`), so two files under different roots can get the
 * same id. The runtime keys each module's setup, globals, and code
 * fingerprint by id, so one of the two would replace the other. The compile
 * refuses the pair instead.
 */
import * as os from "os";
import * as path from "path";
import { findModuleRoot, moduleIdFor, type ModuleRootCache } from "../config/moduleId.js";
import type { ImportGraph } from "./importCycle.js";

export type DuplicateModuleId = { id: string; files: [string, string] };

/**
 * The first pair of files with the same id that one module reaches, itself
 * included, or null. Only such a pair loads into one program: a compile of
 * a whole directory holds many programs, and two of them may each have a
 * `main.agency` under its own root.
 */
export function findDuplicateModuleId(
  graph: ImportGraph,
  cache: ModuleRootCache = {},
): DuplicateModuleId | null {
  const modules = Object.keys(graph);
  const ids: Record<string, string> = {};
  const filesById: Record<string, string[]> = {};
  for (const file of modules) {
    ids[file] = moduleIdFor(file, cache);
    filesById[ids[file]] = [...(filesById[ids[file]] ?? []), file];
  }
  // Almost every compile stops here, without walking the graph.
  if (Object.values(filesById).every((files) => files.length === 1)) {
    return null;
  }
  for (const start of modules) {
    const reached = [start];
    const fileOfId: Record<string, string> = {};
    for (let i = 0; i < reached.length; i++) {
      const file = reached[i];
      const id = ids[file] ?? moduleIdFor(file, cache);
      if (fileOfId[id] !== undefined) {
        return { id, files: [fileOfId[id], file] };
      }
      fileOfId[id] = file;
      for (const target of graph[file] ?? []) {
        if (!reached.includes(target)) {
          reached.push(target);
        }
      }
    }
  }
  return null;
}

function deepestSharedFolder(a: string, b: string): string {
  const aParts = path.dirname(a).split(path.sep);
  const bParts = path.dirname(b).split(path.sep);
  const shared: string[] = [];
  for (let i = 0; i < aParts.length && aParts[i] === bParts[i]; i++) {
    shared.push(aParts[i]);
  }
  return shared.join(path.sep) || path.parse(a).root;
}

/** True when an agency.json in `folder` would become the root of projects
 *  that have nothing to do with this one: the home folder or above it. */
function holdsUnrelatedProjects(folder: string): boolean {
  const home = os.homedir();
  return folder === home || home.startsWith(folder.endsWith(path.sep) ? folder : folder + path.sep);
}

function idFrom(root: string, file: string): string {
  return path.relative(root, file).split(path.sep).join("/");
}

export function formatDuplicateModuleIdError(
  duplicate: DuplicateModuleId,
  cache: ModuleRootCache = {},
): string {
  const roots = duplicate.files.map((file) => findModuleRoot(file, cache));
  const describe = (file: string, root: string | null): string =>
    root === null
      ? `  ${file}   (no agency.json or package.json above it)`
      : `  ${file}   (root: ${root})`;
  const lines = [
    `Error: Two modules have the id ${JSON.stringify(duplicate.id)}:`,
    describe(duplicate.files[0], roots[0]),
    describe(duplicate.files[1], roots[1]),
  ];
  // An agency.json in the folder that holds both becomes the root of a file
  // that has none. It helps only when the two ids then differ.
  const shared = deepestSharedFolder(duplicate.files[0], duplicate.files[1]);
  const idsWithSharedRoot = duplicate.files.map((file, i) =>
    roots[i] === null ? idFrom(shared, file) : duplicate.id,
  );
  if (idsWithSharedRoot[0] !== idsWithSharedRoot[1] && !holdsUnrelatedProjects(shared)) {
    lines.push(
      `Add an agency.json to ${shared}, the folder that holds both. ` +
        "Each module then gets its path from there.",
    );
  } else {
    lines.push(
      "Rename one of the files. Each module's id is its path from its root, " +
        "and these two paths are the same.",
    );
  }
  return lines.join("\n");
}
