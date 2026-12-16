import path from "#path";
import type { Host, Root } from "../host/host.js";
import { currentRun } from "../runtime/asyncContext.js";
import { __call } from "../runtime/call.js";
import { currentHost } from "../runtime/currentHost.js";
import { hasInterrupts } from "../runtime/isInterrupt.js";
import { failure, isFailure, isSuccess, success } from "../runtime/result.js";
import { isPlainObject } from "../utils/isPlainObject.js";

/**
 * The files behind `std::store` (`stdlib/store.agency`): a folder with
 * one JSON file for each key.
 */

const FILE_SUFFIX = ".json";
const MAX_FILE_NAME_LENGTH = 200;
/** Only the owner reads a store's files: what a store keeps can be private. */
const FILE_MODE = 0o600;

/** Where a key's data is: the store's real folder and the key's file.
 *  `store` is the spelling `locate` gave, so two calls for one folder get
 *  the same text, and it is what a lock and a nested update are found by. */
export type StorePlace = { store: string; file: string };

type StoredObject = Record<string, unknown>;

/**
 * The file name a key is kept under. Lowercase letters, digits, `-` and
 * `_` stay as they are, and every other byte is `%` and two lowercase hex
 * digits. So no key can name a file outside the folder.
 *
 * Capital letters are encoded too, and the hex digits are lowercase, so a
 * name has no capital in it. A Mac's disk ignores case by default: with
 * capitals kept, `Ada` and `ada` would be one file there and two on Linux,
 * and one user's key would read another's data.
 */
export function _storeFileName(key: string): string {
  if (key === "") {
    throw new Error("A store's key must not be empty.");
  }
  const encoded = Array.from(new TextEncoder().encode(key), (byte) => {
    const character = String.fromCharCode(byte);
    return /[a-z0-9_-]/.test(character) ? character : `%${byte.toString(16).padStart(2, "0")}`;
  }).join("");
  const name = encoded + FILE_SUFFIX;
  if (name.length > MAX_FILE_NAME_LENGTH) {
    throw new Error(
      `A store's key is too long: its file name would be ${name.length} characters, and the limit is ${MAX_FILE_NAME_LENGTH}.`,
    );
  }
  return name;
}

/**
 * The store's real folder and the key's file, for the interrupt and for
 * the work after it. The folder may not exist yet: a first write makes it.
 */
export async function _storePlace(
  store: string,
  key: string,
  operation: "read" | "write",
): Promise<StorePlace> {
  const host = currentHost();
  const file = _storeFileName(key);
  const located = await host.files.locate(store, file, operation, true);
  return { store: located.dir, file: located.filename };
}

/** The object in a key's file, or `{}` when the key has none. A file that
 *  does not hold a JSON object throws: reading it as empty would let the
 *  next write erase it. */
async function readObject(host: Host, root: Root, file: string): Promise<StoredObject> {
  if ((await host.files.stat(root, file)) === null) {
    return {};
  }
  const text = await host.files.readText(root, file);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`The store's file ${file} does not hold JSON.`);
  }
  if (!isPlainObject(parsed)) {
    throw new Error(`The store's file ${file} does not hold a JSON object.`);
  }
  return parsed;
}

export async function _readStore(store: string, file: string): Promise<StoredObject> {
  const host = currentHost();
  return readObject(host, await host.files.fixedRoot(store), file);
}

// The updates under way: the branch that holds each, and the file. An
// update of a file from inside the block of an update of the same file
// would wait for the lock its own caller holds, and never finish. It is
// found here and refused. A branch is told apart by its state stack, so
// two branches, and two runs, still wait for each other as they should.
type HeldUpdate = { stack: unknown; path: string };
const heldUpdates: HeldUpdate[] = [];

function holds(stack: unknown, lockPath: string): boolean {
  return heldUpdates.some((held) => held.stack === stack && held.path === lockPath);
}

/** Runs `work` holding the lock on a key's file. The lock is the host's,
 *  so it covers every run in the process. It is released when `work`
 *  returns, so it is never held while a run waits for an answer. */
async function withFileLock<T>(
  args: { host: Host; root: Root; store: string; file: string; stack: unknown },
  work: () => Promise<T>,
): Promise<T> {
  const { host, root, store, file, stack } = args;
  const entry: HeldUpdate = { stack, path: path.join(store, file) };
  return host.files.withLock(root, file, async () => {
    heldUpdates.push(entry);
    try {
      return await work();
    } finally {
      heldUpdates.splice(heldUpdates.indexOf(entry), 1);
    }
  });
}

const NESTED =
  "This key is already being updated by the code that called this. Finish that update first, or use one update for both changes.";

/**
 * Read a key's object, hand it to `block`, and write what the block
 * returns, with no other update of the key in between.
 *
 * The lock, the read, the call of the block and the write must stay in
 * this one TypeScript function. After an interrupt in the block is
 * answered, a TypeScript function runs again from its start, so it reads
 * the file again and the block carries on with the object as it is then.
 * An Agency function skips the statements it already finished: written in
 * Agency, the read would not run again, and the write would erase what
 * another request wrote while the block waited.
 *
 * `commit` is the wrapper's own block, which does the write inside a
 * destructive region. It is called only once the block's result has
 * passed every check, so a failure before the write leaves the calling
 * tool usable.
 */
export async function _updateStore(
  store: string,
  file: string,
  block: unknown,
  commit: unknown,
): Promise<unknown> {
  const run = currentRun();
  const host = run.ctx.host;
  const root = await host.files.fixedRoot(store);
  if (holds(run.stack, path.join(store, file))) {
    return failure(NESTED);
  }
  return withFileLock({ host, root, store, file, stack: run.stack }, async () => {
    const current = await readObject(host, root, file);
    const returned = await __call(run, block, { type: "positional", args: [current] });
    if (hasInterrupts(returned) || isFailure(returned)) {
      // Nothing is written. The interrupts pause the run, and the failure
      // is the caller's to read: a failure is an object, and must never be
      // saved as the key's data.
      return returned;
    }
    const next: unknown = isSuccess(returned) ? returned.value : returned;
    if (!isPlainObject(next)) {
      return failure(
        "The block of updateData must return an object. To keep one value, put it in a field.",
      );
    }
    const written = await __call(run, commit, {
      type: "positional",
      args: [JSON.stringify(next)],
    });
    return isFailure(written) ? written : success(next);
  });
}

/** Makes the store's folder, for this user only, when it is missing. A
 *  folder that is already there is left as it is. */
async function makeStoreFolder(host: Host, root: Root, store: string): Promise<void> {
  if ((await host.files.stat(root, "")) !== null) {
    return;
  }
  const parent = await host.files.fixedRoot(path.dirname(store));
  await host.files.mkdir(parent, "");
  await host.files.privateDir(parent, path.basename(store));
}

/** Write a key's file. Called by `updateData`'s own block, inside its
 *  destructive region, while `_updateStore` holds the lock. */
export async function _writeStoreFile(store: string, file: string, text: string): Promise<void> {
  const host = currentHost();
  const root = await host.files.fixedRoot(store);
  await makeStoreFolder(host, root, store);
  await host.files.writeText(root, file, text, { fileMode: FILE_MODE, makeFolders: true });
}

/** Throws when the calling code is itself inside an update of this key's
 *  file. `removeData` calls it before its destructive region, so the
 *  refusal leaves the calling tool usable. */
export function _refuseNestedUpdate(store: string, file: string): void {
  if (holds(currentRun().stack, path.join(store, file))) {
    throw new Error(NESTED);
  }
}

/** Remove a key's file, under the same lock an update takes. A key with
 *  no file is already removed. */
export async function _removeStoreFile(store: string, file: string): Promise<void> {
  const run = currentRun();
  const host = run.ctx.host;
  const root = await host.files.fixedRoot(store);
  await withFileLock({ host, root, store, file, stack: run.stack }, async () => {
    if ((await host.files.stat(root, file)) !== null) {
      await host.files.remove(root, file);
    }
  });
}
