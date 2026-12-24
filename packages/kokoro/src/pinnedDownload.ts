import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { threadId } from "node:worker_threads";
import {
  downloadHubSnapshot,
  type DownloadEvent,
  type DownloadOptions,
  type HubSnapshot,
} from "agency-lang/stdlib-lib/hubDownload.js";
import { readMlxModelRecord } from "agency-lang/stdlib-lib/mlxModelRecord.js";

// whisper-local and kokoro each have a copy of this file, because neither
// can depend on the other. Change both together. Its place is in agency-lang,
// beside downloadHubSnapshot, once both packages can require a release that
// has it.

/** Only whole chunks survive a cancel, and eight are fetched at a time, so
 *  cancelling throws away at most eight of these.
 *
 *  The downloader's record holds chunk numbers and not their size. A partial
 *  download can only be finished with the chunk size it was started with, so
 *  change PARTIAL_SUFFIX whenever you change this. */
const CHUNK_BYTES = 4 * 1024 * 1024;
const PARTIAL_SUFFIX = ".download";

/** The names of the working folders that this thread is using now. */
const inUse: string[] = [];

/** What stopped a download, for a program that words its own messages.
 *  - `connection`: the server could not be reached, went quiet, or refused.
 *  - `disk-full`: there was no room left for the file.
 *  - `wrong-hash`: a file arrived whole but was not the pinned file.
 *  - `other`: anything else, such as a folder that cannot be written to. */
export type DownloadProblem = "connection" | "disk-full" | "wrong-hash" | "other";

export class ModelDownloadError extends Error {
  readonly problem: DownloadProblem;

  constructor(problem: DownloadProblem, message: string, cause: unknown) {
    super(message, { cause });
    this.name = "ModelDownloadError";
    this.problem = problem;
  }
}

/** Downloads `snapshot` into a working folder beside `target`, checks every
 *  file against its hash, and calls `install` to move the files into place.
 *
 *  Each call has a working folder of its own, so two downloads of one model
 *  never write to the same file. A download that stops part way leaves its
 *  folder at `<target>.download`, and the next one carries on from there. A
 *  full disk is the exception: the folder is deleted, to give the space back.
 *
 *  Rejects with the signal's reason when cancelled, and with a
 *  ModelDownloadError for everything else. */
export async function downloadPinned(
  snapshot: HubSnapshot,
  target: string,
  options: DownloadOptions,
  install: (folder: string) => void,
): Promise<void> {
  options.signal?.throwIfAborted();
  const partial = `${target}${PARTIAL_SUFFIX}`;
  let hashFailed = false;
  const onEvent = (event: DownloadEvent): void => {
    hashFailed = hashFailed || (event.kind === "verify" && !event.ok);
    options.onEvent?.(event);
  };
  const folder = `${partial}.${process.pid}-${threadId}.${randomUUID()}`;
  inUse.push(path.basename(folder));
  try {
    claimFolder(folder, partial);
    if (!canResume(folder, snapshot)) {
      emptyFolder(folder);
    }
    await downloadHubSnapshot(snapshot, folder, { chunkBytes: CHUNK_BYTES, ...options, onEvent });
    install(folder);
  } catch (err) {
    const problem = hashFailed ? "wrong-hash" : problemOf(err);
    if (problem === "wrong-hash" || problem === "disk-full") {
      tidyUp(folder);
    } else {
      keepForNextTime(folder, partial);
    }
    options.signal?.throwIfAborted();
    throw new ModelDownloadError(problem, MESSAGES[problem](snapshot, err as Error), err);
  } finally {
    inUse.splice(inUse.indexOf(path.basename(folder)), 1);
  }
  [partial, ...abandonedFolders(partial)].forEach(tidyUp);
}

/** Makes `folder`, for this call alone. It is the partial download when there
 *  is one, then one that a stopped process left behind, then a new folder.
 *  Taking a folder is a rename, so two downloads can never take the same one. */
function claimFolder(folder: string, partial: string): void {
  fs.mkdirSync(path.dirname(partial), { recursive: true });
  const claimed = [partial, ...abandonedFolders(partial)].some((found) => renamed(found, folder));
  if (!claimed) {
    fs.mkdirSync(folder);
  }
}

function renamed(from: string, to: string): boolean {
  try {
    fs.renameSync(from, to);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return false;
    }
    throw err;
  }
}

/** Working folders that no download is using. A working folder is named
 *  `<partial>.<process id>-<thread id>.<random>`. */
function abandonedFolders(partial: string): string[] {
  const parent = path.dirname(partial);
  const prefix = `${path.basename(partial)}.`;
  return fs
    .readdirSync(parent)
    .filter((name) => name.startsWith(prefix))
    .filter((name) => !isOwned(name, name.slice(prefix.length).split(".")[0]))
    .map((name) => path.join(parent, name));
}

/** Whether `owner`, a process id and thread id, may still be using the folder
 *  called `name`. This thread knows which folders it is using, and has to
 *  look: in a container, a program can get the process id of the one that
 *  left the folder. */
function isOwned(name: string, owner: string): boolean {
  if (owner === `${process.pid}-${threadId}`) {
    return inUse.includes(name);
  }
  return isRunning(Number(owner.split("-")[0]));
}

function isRunning(processId: number): boolean {
  try {
    process.kill(processId, 0);
    return true;
  } catch (err) {
    // EPERM means the process is there and belongs to someone else.
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Whether the files in `folder` belong to this snapshot, and every file the
 *  record says is there really is. */
function canResume(folder: string, snapshot: HubSnapshot): boolean {
  const record = readMlxModelRecord(folder);
  if (record === null || record.revision !== snapshot.revision) {
    return false;
  }
  return snapshot.files.every((file) => {
    const saved = record.files[file.path];
    const hasBytes = saved?.complete === true || (saved?.chunks ?? []).length > 0;
    return !hasBytes || fs.existsSync(path.join(folder, file.path));
  });
}

/** Leaves a stopped download where the next one looks for it. When another
 *  stopped download is there already, this one is dropped. */
function keepForNextTime(folder: string, partial: string): void {
  if (fs.existsSync(partial)) {
    tidyUp(folder);
    return;
  }
  try {
    fs.renameSync(folder, partial);
  } catch (err) {
    // It keeps its working name, and the next download finds it there.
    console.warn(`Could not rename ${folder}: ${(err as Error).message}`);
  }
}

/** Deletes a folder nobody needs. When that fails, the download has still
 *  ended the way it did, so this only warns. */
function tidyUp(folder: string): void {
  try {
    fs.rmSync(folder, { recursive: true, force: true });
  } catch (err) {
    console.warn(`Could not delete ${folder}: ${(err as Error).message}`);
  }
}

function emptyFolder(folder: string): void {
  fs.rmSync(folder, { recursive: true, force: true });
  fs.mkdirSync(folder);
}

function problemOf(err: unknown): DownloadProblem {
  const { code } = err as NodeJS.ErrnoException;
  if (code === "ENOSPC" || code === "EDQUOT") {
    return "disk-full";
  }
  // Every other error with a code comes from the file system. `fetch` puts
  // the code of a network error in the error's cause.
  return code === undefined ? "connection" : "other";
}

const MESSAGES: Record<DownloadProblem, (snapshot: HubSnapshot, err: Error) => string> = {
  connection: ({ repo }, err) =>
    `The download of ${repo} stopped: ${err.message}${causeOf(err)}. ` +
    "Try again, and it carries on from where it stopped.",
  "disk-full": () =>
    "There was not enough room on the disk, so what had arrived was deleted. " +
    "Free some space and try again.",
  "wrong-hash": ({ repo }) =>
    `A file from ${repo} did not match its pinned SHA-256 hash, so it was deleted. ` +
    "Try again. If it happens twice, the file on the server is not the pinned one.",
  other: (_snapshot, err) => `The download could not be saved: ${err.message}`,
};

/** `fetch` only says "fetch failed". Why is in the error's cause. */
function causeOf(err: Error): string {
  return err.cause instanceof Error && err.cause.message !== "" ? ` (${err.cause.message})` : "";
}
