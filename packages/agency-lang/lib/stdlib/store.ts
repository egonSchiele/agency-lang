import path from "#path";
import type { Host, Root } from "../host/host.js";
import { isAborted } from "../runtime/abortedResult.js";
import { currentRun, type Run } from "../runtime/asyncContext.js";
import { __call } from "../runtime/call.js";
import { currentHost } from "../runtime/currentHost.js";
import { hasInterrupts } from "../runtime/isInterrupt.js";
import { failure, isFailure, isSuccess, success } from "../runtime/result.js";
import { withResumableScope } from "../runtime/resumableScope.js";
import type { StateStack } from "../runtime/state/stateStack.js";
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
 *  the same text. */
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

// The updates under way, each by the state stack of the code that made it.
// An update or a remove made from inside the block of an update is
// refused, whatever its key:
//
// - Of the same key, it would wait for the lock its own caller holds, and
//   never finish.
// - Of another key, two requests can each hold the key the other wants:
//   one updates `a` and inside its block `b`, the other `b` and inside
//   its block `a`. Neither finishes, and both keys stay locked for the
//   life of the process.
//
// "Inside" is `isWithin`, not `===`: a `fork` or `parallel` branch, and a
// tool call the block's `llm()` makes, each run on a stack of their own
// that was started from the block's.
type HeldUpdate = { stack: StateStack };
const heldUpdates: HeldUpdate[] = [];

function insideAnUpdate(stack: StateStack): boolean {
  return heldUpdates.some((held) => stack.isWithin(held.stack));
}

/** Runs `work` holding the lock on a key's file. The lock is the host's,
 *  so it covers every run in the process. It is released when `work`
 *  returns, so it is never held while a run waits for an answer. */
async function withFileLock<T>(
  args: { host: Host; root: Root; file: string; stack: StateStack },
  work: () => Promise<T>,
): Promise<T> {
  const { host, root, file, stack } = args;
  const entry: HeldUpdate = { stack };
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
  "A store cannot be updated from inside the block of updateData. Finish that update first: change one key after the other, or make both changes to one key in one block.";

const CHANGED =
  "This key changed while the update waited for an answer, so nothing was saved. Call updateData again to work from what is there now.";

/**
 * Read a key's object, hand it to `block`, and write what the block
 * returns, with no other update of the key in between.
 *
 * The read, the block and the write are three steps of one scope. An
 * interrupt in the block pauses the scope and releases the lock, so another
 * run can change the key before the answer comes. The resume does not read
 * again: the block goes on from the line it stopped at, with the object it
 * was given. So the last step reads the file once more, and refuses to
 * write over a change.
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
  return withResumableScope({ name: "updateData" }, async (s) => {
    const { ctx, stack } = currentRun();
    const root = await ctx.host.files.fixedRoot(store);
    if (insideAnUpdate(stack)) {
      return failure(NESTED);
    }
    const read = async () => JSON.stringify(await readObject(ctx.host, root, file));
    return withFileLock({ host: ctx.host, root, file, stack }, async () => {
      // Kept as text: the block may change the object it is given.
      const before = await s.step(read);
      const changed = await s.step(async () => {
        const returned = await callBlock(currentRun(), block, JSON.parse(before));
        return hasInterrupts(returned) || isFailure(returned) ? returned : textToKeep(returned);
      });
      if (s.halted || typeof changed !== "string") {
        return changed;
      }
      return s.step(async () => {
        const run = currentRun();
        if ((await read()) !== before) {
          return failure(CHANGED);
        }
        const written = await callBlock(run, commit, changed);
        return isFailure(written) ? written : success(JSON.parse(changed));
      });
    });
  });
}

/** Call one of the wrapper's blocks. An abort that stopped the block stops
 *  the update too, and is not an object to save. */
async function callBlock(run: Run, block: unknown, arg: unknown): Promise<unknown> {
  const returned = await __call(run, block, { type: "positional", args: [arg] });
  if (isAborted(returned)) {
    throw returned.toError();
  }
  return returned;
}

/** What the block returned, as the text to write, or a failure.
 *
 *  What is checked, written and returned is the object as JSON keeps it. A
 *  `Date` is an object to JavaScript and a string to JSON: checked before
 *  the round trip, it would be saved as a string, and no later update could
 *  read the key. The round trip also makes the returned object the one the
 *  next read gives. */
function textToKeep(returned: unknown): unknown {
  const text = jsonOf(isSuccess(returned) ? returned.value : returned);
  if (text === undefined || !isPlainObject(JSON.parse(text))) {
    return failure(
      "The block of updateData must return an object that JSON can keep. To keep one value, put it in a field.",
    );
  }
  return text;
}

/** The value as JSON text, or undefined for one JSON cannot hold, such as
 *  a function or an object that refers to itself. */
function jsonOf(value: unknown): string | undefined {
  try {
    return JSON.stringify(value);
  } catch {
    return undefined;
  }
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

/** Throws when the calling code is inside the block of an update.
 *  `removeData` calls it before its destructive region, so the refusal
 *  leaves the calling tool usable. */
export function _refuseNestedUpdate(): void {
  if (insideAnUpdate(currentRun().stack)) {
    throw new Error(NESTED);
  }
}

/** Remove a key's file, under the same lock an update takes. A key with
 *  no file is already removed. */
export async function _removeStoreFile(store: string, file: string): Promise<void> {
  const run = currentRun();
  const host = run.ctx.host;
  const root = await host.files.fixedRoot(store);
  await withFileLock({ host, root, file, stack: run.stack }, async () => {
    if ((await host.files.stat(root, file)) !== null) {
      await host.files.remove(root, file);
    }
  });
}
