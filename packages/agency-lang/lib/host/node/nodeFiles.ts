/**
 * Every file operation the standard library performs on a path an Agency
 * program chose goes through this module. The rule it enforces: under an
 * approval that names directory D, no byte is read from or written to any
 * path outside D. A symlink in the caller's own spelling of D (a linked
 * /tmp, a linked home) resolves normally, once, in `root`. A symlink at
 * any component below D is refused, because the approver never named
 * where it points.
 *
 * How strong that rule is depends on the operation. Reads and writes,
 * `readStream`, and `copy`, which is built on them, move bytes only through a
 * descriptor that is validated after it is open, so a directory swapped
 * to a link while the operation runs cannot redirect them. `list`,
 * `stat`, `mkdir`, `remove`, and `move` act on a pathname that was
 * checked a moment earlier. Node has no openat, so a swap between that
 * check and the action is not closed here. Process containment is the
 * answer for that window. See docs/dev/stdlib/contained-files.md.
 */
import fs from "fs";
import type { Stats } from "fs";
import os from "os";
import * as path from "path";
import process from "process";
import { randomBytes } from "crypto";
import { signingKeyDir, type HomeLookup } from "../../runtime/agencyHome.js";
import { expandPath } from "../../stdlib/expandPath.js";
import { isContained } from "../../stdlib/isContained.js";

export type { Root } from "../roots.js";
import type { Root } from "../roots.js";

/** A whole path the approval named, as its real parent plus a final name
 *  that is never followed. */
export type Located = { root: Root; target: string };

// `base`, on each function below that takes one, is the folder a relative
// path is resolved against: the working folder of the host that is asking.
// A caller with no host (the compiler, the local-model code) leaves it out
// and gets the process's folder.

export function root(dir: string, base: string = process.cwd()): Root {
  if (dir === undefined || dir === null || dir.trim() === "") {
    throw new Error('dir must not be empty. Use "." for the current directory.');
  }
  const lexical = path.resolve(base, expandPath(dir, os.homedir()));
  return { real: walkSpelling(lexical) };
}

/** The one realpath walker. Existing components are resolved through
 *  healthy symlinks and spelled as they are on disk, so on a filesystem
 *  that ignores case (APFS) `.GIT` comes back as `.git`. A dangling link
 *  or a loop fails closed. Only a missing component ends the walk, keeping
 *  the rest lexical, so a directory that does not exist yet still has a
 *  real spelling. */
function walkSpelling(target: string): string {
  const parsed = path.parse(target);
  const segments = target
    .slice(parsed.root.length)
    .split(path.sep)
    .filter((segment) => segment !== "");
  const walked = walkExisting(parsed.root, segments);
  return path.join(fs.realpathSync.native(walked.existing), ...walked.missing);
}

/** The existing part of a path with its links resolved, and the missing
 *  segments after it, as written. */
function walkExisting(root: string, segments: string[]): { existing: string; missing: string[] } {
  let current = root;
  for (let i = 0; i < segments.length; i++) {
    const next = path.join(current, segments[i]);
    let info: Stats;
    try {
      info = fs.lstatSync(next);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
      return { existing: current, missing: segments.slice(i) };
    }
    if (!info.isSymbolicLink()) {
      current = next;
      continue;
    }
    try {
      current = fs.realpathSync(next);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new Error(`refused: "${next}" is a dangling symlink.`);
      }
      throw error;
    }
  }
  return { existing: current, missing: [] };
}

/** Join `target` under the root and validate it: no absolute path, no `~`,
 *  no upward escape, no symlink at any component strictly below the root,
 *  and not the folder of Agency's signing keys or anything in it. Returns
 *  the absolute path to operate on. "" and "." mean the root itself. A component that
 *  does not exist yet is accepted lexically. */
export function resolveUnder(root: Root, target: string): string {
  const expanded = expandPath(target, os.homedir());
  if (path.isAbsolute(expanded)) {
    throw escapeError(target, root.real, expanded);
  }
  const lexical = path.resolve(root.real, expanded);
  if (!isContained(lexical, root.real)) {
    throw escapeError(target, root.real, lexical);
  }
  refuseLinksBelow(root.real, lexical);
  refuseSigningKeys(lexical);
  return lexical;
}

/** Where this process's Agency home is. */
const PROCESS: HomeLookup = {
  settings: { read: (name) => process.env[name] ?? null },
  system: { cwd: () => process.cwd(), homeDir: () => os.homedir() },
};

/** Refuse the folder of the keys Agency signs with, and anything in it. A
 *  program that could read the key, or put its own there, could sign a
 *  program `compile` never made. */
function refuseSigningKeys(target: string): void {
  if (isAtOrBelow(target, signingKeyDir(PROCESS))) {
    throw new Error(
      `refused: "${target}" is in the folder of the keys Agency signs programs with.`,
    );
  }
}

/** Refuse to move, remove, or put in place a folder that holds the key
 *  folder. Moved away, the key could be read from its new place. */
function refuseHolderOfSigningKeys(folder: string): void {
  if (isAtOrBelow(signingKeyDir(PROCESS), folder)) {
    throw new Error(`refused: "${folder}" holds the keys Agency signs programs with.`);
  }
}

function isAtOrBelow(target: string, folder: string): boolean {
  if (samePlace(target, folder)) {
    return true;
  }
  const parent = path.dirname(target);
  return parent !== target && isAtOrBelow(parent, folder);
}

/** Whether two paths name one place, there already or not. What exists is
 *  compared by identity, because on macOS and Windows `KEYS` and `keys` can
 *  name the same folder. What does not exist yet is compared by name,
 *  ignoring case, so a program cannot make the folder before Agency does. */
function samePlace(one: string, other: string): boolean {
  const oneInfo = fs.statSync(one, { throwIfNoEntry: false });
  const otherInfo = fs.statSync(other, { throwIfNoEntry: false });
  if (oneInfo !== undefined && otherInfo !== undefined) {
    return oneInfo.dev === otherInfo.dev && oneInfo.ino === otherInfo.ino;
  }
  if (oneInfo !== undefined || otherInfo !== undefined) {
    return false;
  }
  return (
    sameName(path.basename(one), path.basename(other)) &&
    samePlace(path.dirname(one), path.dirname(other))
  );
}

function sameName(one: string, other: string): boolean {
  return one.localeCompare(other, "en", { sensitivity: "accent" }) === 0;
}

function refuseLinksBelow(realRoot: string, lexical: string): void {
  const relative = path.relative(realRoot, lexical);
  if (relative === "") {
    return;
  }
  let current = realRoot;
  for (const segment of relative.split(path.sep)) {
    current = path.join(current, segment);
    let info: Stats;
    try {
      info = fs.lstatSync(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return;
      }
      throw error;
    }
    if (info.isSymbolicLink()) {
      throw new Error(
        `refused: "${current}" is a symlink. Symlinks below "${realRoot}" are not followed.`,
      );
    }
  }
}

function escapeError(target: string, realRoot: string, landed: string): Error {
  return new Error(
    `refused: "${target}" is outside dir "${realRoot}" (it resolves to "${landed}"). ` +
      `To reach it, pass that directory in dir.`,
  );
}

/** The root an approval already named, spelled the way the approver saw
 *  it. Where `root` resolves a caller's spelling before the interrupt,
 *  this runs after it and follows nothing: every existing component must
 *  be a real directory, and a symlink anywhere in the spelling is refused,
 *  because a link planted at the approved path while the prompt was
 *  pending would otherwise become the new root. Components that do not
 *  exist yet are kept as written. */
export function fixedRoot(real: string, base: string = process.cwd()): Root {
  if (real === undefined || real === null || real.trim() === "") {
    throw new Error('dir must not be empty. Use "." for the current directory.');
  }
  const lexical = path.resolve(base, expandPath(real, os.homedir()));
  const parsed = path.parse(lexical);
  const segments = lexical
    .slice(parsed.root.length)
    .split(path.sep)
    .filter((segment) => segment !== "");
  let current = parsed.root;
  for (const segment of segments) {
    current = path.join(current, segment);
    let info: Stats;
    try {
      info = fs.lstatSync(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { real: lexical };
      }
      throw error;
    }
    if (info.isSymbolicLink()) {
      throw new Error(
        `refused: "${current}" is a symlink. The approved directory "${lexical}" must be spelled without links.`,
      );
    }
  }
  return { real: lexical };
}

/** The whole-path twin of `fixedRoot`: the real parent the approver saw,
 *  checked to still be spelled without links, plus the final name. */
export function fixedPath(p: string, base: string = process.cwd()): Located {
  if (p === undefined || p === null || p.trim() === "") {
    throw new Error("path must not be empty.");
  }
  const lexical = path.resolve(base, expandPath(p, os.homedir()));
  return { root: fixedRoot(path.dirname(lexical)), target: path.basename(lexical) };
}

/** Split a whole path into its real parent and final name. `mkdir`,
 *  `remove`, `copy`, `move`, and output files use this: the interrupt
 *  named the whole path, the parent is the root, and the final name is
 *  one component that is never followed. */
export function wholePath(p: string, base: string = process.cwd()): Located {
  if (p === undefined || p === null || p.trim() === "") {
    throw new Error("path must not be empty.");
  }
  const lexical = path.resolve(base, expandPath(p, os.homedir()));
  return { root: root(path.dirname(lexical)), target: path.basename(lexical) };
}

/** The `dir` and `filename` an interrupt payload shows for a single-file
 *  operation such as `read` or `write`: `dir` is the real directory and
 *  `filename` the normalized relative path, so the payload and the
 *  operation see one spelling. An escape, a missing directory, or a symlink
 *  below dir throws before any interrupt exists. With `dirMayBeMissing`, a
 *  missing directory is accepted and spelled under its nearest real
 *  ancestor, for a write that creates it. Synchronous throughout: it
 *  runs between a wrapper's call and its interrupt, and a real wait there
 *  would hand the event loop to a concurrent branch. */
export function locateSync(
  dir: string,
  filename: string,
  operation: "read" | "write",
  dirMayBeMissing: boolean = false,
  base: string = process.cwd(),
): { dir: string; filename: string } {
  if (dir.trim() === "") {
    throw new Error(`${operation} refused: dir must not be empty.`);
  }
  // With `dirMayBeMissing` the caller will create folders down to the file.
  // The two checks below say, before anyone is asked, that a file stands
  // where a folder would go. They run ahead of `root` and `resolveUnder`,
  // which would report the same thing as a bare ENOTDIR.
  if (dirMayBeMissing) {
    refuseFileOnTheWay(path.resolve(base, expandPath(dir, os.homedir())), operation);
  }
  const realRoot = root(dir, base);
  if (!dirMayBeMissing && stat(realRoot, ".") === null) {
    throw new Error(`${operation} refused: dir "${dir}" does not exist.`);
  }
  if (dirMayBeMissing) {
    const folder = path.dirname(path.resolve(realRoot.real, filename));
    if (isContained(folder, realRoot.real)) {
      refuseFileBelow(realRoot.real, folder, operation);
    }
  }
  let resolved: string;
  try {
    resolved = resolveUnder(realRoot, filename);
  } catch (error) {
    throw new Error(`${operation} ${teachEscape(operation, (error as Error).message)}`);
  }
  if (dirMayBeMissing && resolved === realRoot.real) {
    throw new Error(dirItselfMessage(operation, filename));
  }
  return { dir: realRoot.real, filename: path.relative(realRoot.real, resolved) };
}

/** One path to its real folder and final name. An existing path becomes
 *  its whole real path, so the final name is never a link. A missing tail is
 *  kept as written under the deepest existing real folder. Synchronous
 *  throughout, for the same reason as `locateSync`. */
export function locateFileSync(
  target: string,
  operation: "read" | "write",
  mayBeMissing: boolean = false,
  base: string = process.cwd(),
): { dir: string; filename: string } {
  if (target === undefined || target === null || target.trim() === "") {
    throw new Error("path must not be empty.");
  }
  if (target.startsWith("~")) {
    throw new Error(
      `${operation} refused: "${target}" starts with "~", which is not expanded here. Pass an absolute path.`,
    );
  }
  const lexical = path.resolve(base, target);
  if (mayBeMissing) {
    refuseFileOnTheWay(path.dirname(lexical), operation);
  }
  const real = walkSpelling(lexical);
  const folder = path.dirname(real);
  if (!mayBeMissing && !isDirectory(folder)) {
    throw new Error(`${operation} refused: dir "${folder}" does not exist.`);
  }
  return { dir: folder, filename: path.basename(real) };
}

function isDirectory(folder: string): boolean {
  try {
    return fs.statSync(folder).isDirectory();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return false;
    }
    throw error;
  }
}

/** The escape message names the operation, so the model learns "to write
 *  somewhere else, pass that directory in dir" rather than a generic hint. */
function teachEscape(operation: "read" | "write", message: string): string {
  const preposition = operation === "write" ? "somewhere else" : "from somewhere else";
  return message.replace(
    "To reach it, pass that directory in dir.",
    `To ${operation} ${preposition}, pass that directory in dir.`,
  );
}

/** The real spelling of a directory, for an interrupt payload. */
export function _realDir(dir: string, base: string = process.cwd()): string {
  return root(dir, base).real;
}

/** The real spelling of a whole path, for an interrupt payload. */
export function _realTarget(p: string, base: string = process.cwd()): string {
  const located = wholePath(p, base);
  return path.join(located.root.real, located.target);
}

// ---------------------------------------------------------------------------
// Reads and writes
// ---------------------------------------------------------------------------

export const WRITE_MODES = ["overwrite", "append", "create-only"] as const;
export type WriteMode = (typeof WRITE_MODES)[number];

/** Test-only hook that runs between the open and the validation of a
 *  descriptor, where a concurrent swap would land. */
export type Seams = { afterOpen?: () => void };

export type WriteOptions = {
  mode?: WriteMode;
  fileMode?: number;
  makeFolders?: boolean;
  seams?: Seams;
};
/** The open operations create no folders, so they take no `makeFolders`. */
export type OpenOptions = Omit<WriteOptions, "makeFolders">;

const DEFAULT_FILE_MODE = 0o644;
const NO_FOLLOW = fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW;

export function readText(root: Root, target: string, seams: Seams = {}): string {
  return readBytes(root, target, seams).toString("utf8");
}

/** Read through a validated descriptor: open without following a final
 *  link, require a regular file, realpath after the open and require it
 *  inside the root, and require the same (dev, ino) as the descriptor so a
 *  swap undone after the open is caught too. */
export function readBytes(root: Root, target: string, seams: Seams = {}): Buffer {
  const resolved = resolveUnder(root, target);
  const fd = fs.openSync(resolved, fs.constants.O_RDONLY | NO_FOLLOW);
  try {
    validateDescriptor(fd, root, resolved, seams, "read");
    return fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** A read stream over a validated descriptor, for a file too large to
 *  buffer, such as a downloaded model being hashed. The stream owns the
 *  descriptor and closes it when it ends. */
export function readStream(root: Root, target: string, seams: Seams = {}): fs.ReadStream {
  const resolved = resolveUnder(root, target);
  const fd = fs.openSync(resolved, fs.constants.O_RDONLY | NO_FOLLOW);
  try {
    validateDescriptor(fd, root, resolved, seams, "read");
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
  return fs.createReadStream(resolved, { fd, autoClose: true });
}

function validateDescriptor(
  fd: number,
  root: Root,
  resolved: string,
  seams: Seams,
  verb: string,
): Stats {
  const opened = fs.fstatSync(fd);
  if (!opened.isFile()) {
    throw new Error(`'${resolved}' is not a regular file`);
  }
  seams.afterOpen?.();
  const real = fs.realpathSync(resolved);
  if (!isContained(real, root.real) || real === root.real) {
    throw new Error(`'${resolved}' resolves to '${real}', which is outside '${root.real}'`);
  }
  const onDisk = fs.statSync(real);
  if (onDisk.dev !== opened.dev || onDisk.ino !== opened.ino) {
    throw new Error(`'${resolved}' changed between validation and ${verb}`);
  }
  return opened;
}

export function writeText(
  root: Root,
  target: string,
  content: string,
  options: WriteOptions = {},
): void {
  writeBytes(root, target, Buffer.from(content, "utf8"), options);
}

export function writeBytes(
  root: Root,
  target: string,
  data: Buffer,
  options: WriteOptions = {},
): void {
  const mode = options.mode ?? "overwrite";
  if (!WRITE_MODES.includes(mode)) {
    throw new Error(`Invalid mode '${mode}'. Must be one of: ${WRITE_MODES.join(", ")}.`);
  }
  if (options.makeFolders) {
    makeFoldersFor(root, target);
  }
  const resolved = resolveUnder(root, target);
  const fileMode = options.fileMode ?? DEFAULT_FILE_MODE;
  const seams = options.seams ?? {};
  if (mode === "overwrite") {
    overwriteViaSibling(root, resolved, data, fileMode, seams);
    return;
  }
  if (mode === "create-only") {
    createViaSibling(root, resolved, data, fileMode, seams);
    return;
  }
  const fd = appendDescriptor(root, resolved, fileMode);
  try {
    validateDescriptor(fd, root, resolved, seams, "write");
    fs.writeFileSync(fd, data);
  } finally {
    fs.closeSync(fd);
  }
}

function appendDescriptor(root: Root, resolved: string, fileMode: number): number {
  return openOrCreate(root, resolved, fs.constants.O_WRONLY | fs.constants.O_APPEND, fileMode);
}

export type AppendableFile = {
  /** Write all of `data` at the end of the file, looping over a short
   *  write. The descriptor was opened for appending, so two handles on
   *  one file never write over each other. */
  append(data: Uint8Array): void;
  close(): void;
};

/** Open a file for appends and keep it open, for a writer that adds a
 *  line at a time, such as the trace writer. The open is the same as
 *  `append` mode in `writeBytes`: no following of a final link, a real
 *  parent for a new file, and the descriptor validated before it is
 *  handed back. */
export function openForAppend(
  root: Root,
  target: string,
  options: OpenOptions = {},
): AppendableFile {
  const resolved = resolveUnder(root, target);
  const fd = appendDescriptor(root, resolved, options.fileMode ?? DEFAULT_FILE_MODE);
  try {
    validateDescriptor(fd, root, resolved, options.seams ?? {}, "write");
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
  return {
    append(data) {
      let written = 0;
      while (written < data.length) {
        written += fs.writeSync(fd, data, written, data.length - written);
      }
    },
    close() {
      fs.closeSync(fd);
    },
  };
}

/** Create the folder `target` will be written into, and any folder above it
 *  that is missing, the root included. The root is checked again first: it
 *  was fixed in an earlier step, and a call that ran since could have put a
 *  link at the root or at an ancestor that did not exist yet, which
 *  `mkdir` would follow out of the approved directory. Nothing here waits,
 *  so no other call in this process runs between that check, the creation,
 *  and the write that follows. */
function makeFoldersFor(root: Root, target: string): void {
  fixedRoot(root.real);
  const resolved = resolveUnder(root, target);
  if (resolved === root.real) {
    throw new Error(dirItselfMessage("write", target));
  }
  const folder = path.dirname(resolved);
  refuseFileOnTheWay(folder, "write");
  fs.mkdirSync(folder, { recursive: true });
}

/** A filename such as "." or "sub/.." names the root. Creating folders
 *  down to it and writing would put a file where the directory goes. */
function dirItselfMessage(operation: "read" | "write", filename: string): string {
  return `${operation} refused: "${filename}" names the directory itself, not a file in it.`;
}

/** `refuseFileOnTheWay` for the part of a path below a real root. It walks
 *  down from the root and never looks through a link: at one it stops, and
 *  `resolveUnder` refuses the link. Walking up with `stat` would follow the
 *  link and say whether something outside the root is a file. */
function refuseFileBelow(realRoot: string, folder: string, operation: "read" | "write"): void {
  const relative = path.relative(realRoot, folder);
  if (relative === "") {
    return;
  }
  let current = realRoot;
  for (const segment of relative.split(path.sep)) {
    current = path.join(current, segment);
    let info: Stats;
    try {
      info = fs.lstatSync(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return;
      }
      throw error;
    }
    if (info.isSymbolicLink()) {
      return;
    }
    if (!info.isDirectory()) {
      throw new Error(fileOnTheWayMessage(operation, current));
    }
  }
}

function fileOnTheWayMessage(operation: "read" | "write", file: string): string {
  return `${operation} refused: "${file}" is a file, so no folder can be made there.`;
}

/** Throw when `folder`, or the nearest thing above it that exists, is not a
 *  directory. A folder cannot be made under a file, and saying so here
 *  reads better than the ENOTDIR or EEXIST `mkdir` would give. */
function refuseFileOnTheWay(folder: string, operation: "read" | "write"): void {
  let current = folder;
  while (true) {
    let info: Stats | null = null;
    try {
      // Follows links: `/tmp` is one on macOS, and a caller's own spelling
      // may run through others. This check only words a refusal. `root`,
      // `fixedRoot`, and `resolveUnder` are what refuse a link.
      info = fs.statSync(current);
    } catch (error) {
      // ENOTDIR: something above `current` is a file. Keep walking up to it.
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        throw error;
      }
    }
    if (info !== null) {
      if (!info.isDirectory()) {
        throw new Error(fileOnTheWayMessage(operation, current));
      }
      return;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return;
    }
    current = parent;
  }
}

/** Open an existing file with `flags`, or create a new one. A new file's
 *  parent is checked to be a real directory inside the root first, so a
 *  linked directory cannot receive a file. */
function openOrCreate(root: Root, resolved: string, flags: number, fileMode: number): number {
  try {
    return fs.openSync(resolved, flags | NO_FOLLOW);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }
  requireRealParent(root, resolved);
  return fs.openSync(
    resolved,
    flags | NO_FOLLOW | fs.constants.O_CREAT | fs.constants.O_EXCL,
    fileMode,
  );
}

/** A file held open for writes at any offset, for a download whose
 *  chunks land out of order. The descriptor stays inside; call `close`
 *  when the file is done. */
export type WritableFile = {
  /** Write all of `data` at `position`, looping over a short write. */
  writeAt(data: Uint8Array, position: number): void;
  truncate(size: number): void;
  close(): void;
};

/** Open an existing regular file for read-write, or create it, through
 *  the same validated descriptor as every other write. */
export function openForWrite(root: Root, target: string, options: OpenOptions = {}): WritableFile {
  const resolved = resolveUnder(root, target);
  const fd = openOrCreate(
    root,
    resolved,
    fs.constants.O_RDWR,
    options.fileMode ?? DEFAULT_FILE_MODE,
  );
  try {
    validateDescriptor(fd, root, resolved, options.seams ?? {}, "write");
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
  return {
    writeAt(data, position) {
      let written = 0;
      while (written < data.length) {
        written += fs.writeSync(fd, data, written, data.length - written, position + written);
      }
    },
    truncate(size) {
      fs.ftruncateSync(fd, size);
    },
    close() {
      fs.closeSync(fd);
    },
  };
}

/** Write the whole content to a sibling temporary file, then hard-link it
 *  to the target name. `link` fails with EEXIST when anything already sits
 *  at the target, so nothing is ever replaced, and the target appears only
 *  once its bytes are complete. A write that fails part way leaves no
 *  partial target behind. */
function createViaSibling(
  root: Root,
  resolved: string,
  data: Buffer,
  fileMode: number,
  seams: Seams,
): void {
  requireRealParent(root, resolved);
  const temp = siblingTemp(resolved);
  const fd = fs.openSync(temp, CREATE_FLAGS, fileMode);
  let open = true;
  try {
    validateDescriptor(fd, root, temp, seams, "write");
    fs.writeFileSync(fd, data);
    fs.closeSync(fd);
    open = false;
    try {
      fs.linkSync(temp, resolved);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        throw new Error(`File already exists: '${resolved}' (mode is 'create-only').`);
      }
      throw error;
    }
  } catch (error) {
    if (open) {
      fs.closeSync(fd);
    }
    fs.rmSync(temp, { force: true });
    throw error;
  }
  try {
    fs.rmSync(temp, { force: true });
  } catch (cleanupError) {
    console.error(
      `Failed to remove create-only staging file '${temp}' for '${resolved}'`,
      cleanupError,
    );
  }
}

const CREATE_FLAGS = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | NO_FOLLOW;

/** A unique name beside the target, created exclusively so two writers
 *  never share one. */
function siblingTemp(resolved: string): string {
  return path.join(
    path.dirname(resolved),
    `.${path.basename(resolved)}.${randomBytes(4).toString("hex")}.tmp`,
  );
}

function requireRealParent(root: Root, resolved: string): void {
  const parent = path.dirname(resolved);
  if (fs.lstatSync(parent).isSymbolicLink()) {
    throw new Error(`'${parent}' is a symlink`);
  }
  const realParent = fs.realpathSync(parent);
  if (!isContained(realParent, root.real)) {
    throw new Error(`'${parent}' resolves to '${realParent}', which is outside '${root.real}'`);
  }
}

/** Write the new content to a sibling temporary file and rename it over
 *  the target, so a write that fails part way leaves the old file whole.
 *  The temporary file is created exclusively in the validated parent and
 *  its descriptor is validated before any byte is written. */
function overwriteViaSibling(
  root: Root,
  resolved: string,
  data: Buffer,
  fileMode: number,
  seams: Seams,
): void {
  requireRealParent(root, resolved);
  const existingMode = modeOfExisting(resolved);
  const temp = siblingTemp(resolved);
  const fd = fs.openSync(temp, CREATE_FLAGS, existingMode ?? fileMode);
  let open = true;
  try {
    validateDescriptor(fd, root, temp, seams, "write");
    fs.writeFileSync(fd, data);
    fs.closeSync(fd);
    open = false;
    fs.renameSync(temp, resolved);
  } catch (error) {
    if (open) {
      fs.closeSync(fd);
    }
    fs.rmSync(temp, { force: true });
    throw error;
  }
}

/** The mode bits of the file about to be replaced, or null when it does
 *  not exist. Opened without following a link, so a link at the target
 *  is treated as absent (resolveUnder has already refused it). */
function modeOfExisting(resolved: string): number | null {
  try {
    const fd = fs.openSync(resolved, fs.constants.O_RDONLY | NO_FOLLOW);
    try {
      return fs.fstatSync(fd).mode & 0o777;
    } finally {
      fs.closeSync(fd);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Directories
// ---------------------------------------------------------------------------

export type Entry = { name: string; type: "file" | "dir" | "other"; size: number };

/** One level of a directory. Symlinked entries are left out: they are
 *  never followed, so there is nothing to say about them. */
export function list(root: Root, target: string): Entry[] {
  const resolved = resolveUnder(root, target);
  const entries: Entry[] = [];
  for (const name of fs.readdirSync(resolved)) {
    let info: Stats;
    try {
      info = fs.lstatSync(path.join(resolved, name));
    } catch {
      // The entry vanished between readdir and lstat. Nothing to list.
      continue;
    }
    if (info.isSymbolicLink()) {
      continue;
    }
    entries.push({ name, type: entryType(info), size: info.size });
  }
  return entries;
}

export type Link = { name: string; target: string | null; type: Entry["type"] };

/** The symlinked entries of one directory, which `list` leaves out, each
 *  with the real path of what it points at and what that is. A shell glob
 *  still matches a link, so a command bash expands needs to know where
 *  each one leads. Nothing a link points at is read. */
export function links(root: Root, target: string): Link[] {
  const resolved = resolveUnder(root, target);
  const found: Link[] = [];
  for (const name of fs.readdirSync(resolved)) {
    const full = path.join(resolved, name);
    try {
      if (!fs.lstatSync(full).isSymbolicLink()) continue;
    } catch {
      // The entry vanished between readdir and lstat.
      continue;
    }
    found.push({ name, ...pointsAt(full) });
  }
  return found;
}

/** Where a link leads, or nothing for one that points nowhere or in a
 *  circle. */
function pointsAt(link: string): Pick<Link, "target" | "type"> {
  try {
    const real = fs.realpathSync(link);
    return { target: real, type: entryType(fs.statSync(real)) };
  } catch {
    return { target: null, type: "other" };
  }
}

function entryType(info: Stats): Entry["type"] {
  if (info.isDirectory()) {
    return "dir";
  }
  if (info.isFile()) {
    return "file";
  }
  return "other";
}

/** lstat of a target under the root. Missing returns null. A symlink below
 *  the root also returns null: it is hidden, the way `list` hides it. The
 *  root itself is already real, so "." reports the directory. */
export function stat(root: Root, target: string): Stats | null {
  let resolved: string;
  try {
    resolved = resolveUnder(root, target);
  } catch (error) {
    if (/is a symlink/.test((error as Error).message)) {
      return null;
    }
    throw error;
  }
  try {
    return fs.lstatSync(resolved);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

export function mkdir(root: Root, target: string): void {
  fs.mkdirSync(resolveUnder(root, target), { recursive: true });
}

/** See `HostFiles.privateDir`. `lstat` reads the folder itself, so a link
 *  planted at the name fails the "real folder" check. */
export function privateDir(
  root: Root,
  target: string,
  options: { mustBeNew?: boolean } = {},
): void {
  makePrivateDir(resolveUnder(root, target), options);
}

/** `privateDir` for a path Agency itself chose. It is the only way to the
 *  folder of the signing keys, which `resolveUnder` refuses. */
export function makePrivateDir(dir: string, options: { mustBeNew?: boolean } = {}): void {
  try {
    fs.mkdirSync(dir, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST" || options.mustBeNew) {
      throw error;
    }
  }
  const info = fs.lstatSync(dir);
  const userId = process.getuid === undefined ? null : process.getuid();
  const problem = privateDirProblem(dir, info, userId);
  if (problem !== null) {
    throw new Error(problem);
  }
}

/** Why `info` is not a folder only `userId` can use, or null when it is.
 *  `userId` is null on Windows, which has no owner ids or Unix modes. */
export function privateDirProblem(
  dir: string,
  info: { isDirectory(): boolean; uid: number; mode: number },
  userId: number | null,
): string | null {
  if (!info.isDirectory()) {
    return `'${dir}' is not a folder. Remove it.`;
  }
  if (userId === null) {
    return null;
  }
  const fix = `Remove it, or if it is yours run: chmod 700 '${dir}'`;
  if (info.uid !== userId) {
    return `'${dir}' belongs to another user. ${fix}`;
  }
  if ((info.mode & 0o077) !== 0) {
    return `'${dir}' can be used by other users. ${fix}`;
  }
  return null;
}

export function remove(root: Root, target: string): void {
  const resolved = resolveUnder(root, target);
  refuseHolderOfSigningKeys(resolved);
  fs.rmSync(resolved, { recursive: true, force: true });
}

/** Copy a file or tree. Every file is read and written through a
 *  validated descriptor, and a symlink anywhere in the source tree is
 *  refused, so a copy can neither pull in bytes from outside the source
 *  nor plant a link at the destination. An existing destination file is
 *  replaced, as with cp. */
export function copy(from: Located, to: Located): void {
  const source = resolveUnder(from.root, from.target);
  const destination = resolveUnder(to.root, to.target);
  if (isContained(destination, source)) {
    throw new Error(`copy: destination '${destination}' is inside source '${source}'`);
  }
  let info: Stats;
  try {
    info = fs.lstatSync(source);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(`copy: no such file or directory: '${source}'`);
    }
    throw error;
  }
  if (info.isDirectory()) {
    mkdir(to.root, to.target);
    for (const name of fs.readdirSync(source)) {
      copy(
        { root: from.root, target: path.join(from.target, name) },
        { root: to.root, target: path.join(to.target, name) },
      );
    }
    return;
  }
  if (!info.isFile()) {
    throw new Error(`copy: '${source}' is not a regular file or directory`);
  }
  writeBytes(to.root, to.target, readBytes(from.root, from.target), {
    fileMode: info.mode & 0o777,
  });
}

/** Rename within one filesystem, or copy and remove across two. */
export function move(from: Located, to: Located): void {
  const source = resolveUnder(from.root, from.target);
  const destination = resolveUnder(to.root, to.target);
  refuseHolderOfSigningKeys(source);
  refuseHolderOfSigningKeys(destination);
  try {
    fs.renameSync(source, destination);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") {
      throw error;
    }
    copy(from, to);
    fs.rmSync(source, { recursive: true, force: true });
  }
}

/** Every operation this module performs. The symlink battery runs each
 *  one; adding an operation without a row here fails the registry test. */
export const PRIMITIVES = [
  "readText",
  "readBytes",
  "readStream",
  "writeText",
  "writeBytes",
  "openForWrite",
  "openForAppend",
  "list",
  "stat",
  "mkdir",
  "privateDir",
  "remove",
  "copy",
  "move",
] as const;

/** Exports that are not operations: they resolve, they do not touch bytes. */
export const HELPERS = [
  "root",
  "fixedRoot",
  "resolveUnder",
  "wholePath",
  "fixedPath",
  "locateSync",
  "locateFileSync",
  "_realDir",
  "_realTarget",
  "privateDirProblem",
  "makePrivateDir",
  "links",
] as const;
