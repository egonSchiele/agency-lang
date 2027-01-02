// The folder each contained child gets for itself. See "A child in the
// host's sandbox" in docs/dev/runtime/subprocess-ipc.md. Node-only.

import { lstatSync, mkdtempSync, realpathSync } from "fs";
import os from "os";
import path from "path";
import { safeDeleteDirectoryWithin } from "../utils.js";

/** The folders whose child has not ended yet. */
let openFolders: string[] = [];
let exitHooked = false;

/** A new empty folder under the system's temporary one. It is deleted when
 *  this process exits, if `deleteChildFolder` hasn't done it by then: a host
 *  may exit as soon as it has a child's result, before the child has closed. */
export function makeChildFolder(): string {
  if (!exitHooked) {
    exitHooked = true;
    process.on("exit", deleteOpenChildFolders);
  }
  const folder = realpathSync(mkdtempSync(path.join(os.tmpdir(), "agency-child-")));
  openFolders = [...openFolders, folder];
  return folder;
}

/** Delete a folder `makeChildFolder` made, unless something else is there
 *  now. The child could write in it, and this process can delete what the
 *  child can't, so a link the child put in its place must not be followed. */
export function deleteChildFolder(folder: string): void {
  openFolders = openFolders.filter((other) => other !== folder);
  const found = lstatSync(folder, { throwIfNoEntry: false });
  if (found?.isDirectory()) {
    safeDeleteDirectoryWithin(path.dirname(folder), folder);
  }
}

/** What the process's exit calls. */
export function deleteOpenChildFolders(): void {
  openFolders.forEach(deleteChildFolder);
}
