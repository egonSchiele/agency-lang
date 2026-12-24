import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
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

/** This computer or container, as it appears in the name of a working folder. */
const HOST = os.hostname().replace(/[^A-Za-z0-9-]/g, "-").slice(0, 63) || "unknown";

/** What follows `<target>.download.` in the name of a working folder: the
 *  host, the process id, the thread id, and what randomUUID gives. */
const WORKING_NAME =
  /^([A-Za-z0-9-]+)\.(\d+)-(\d+)\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** Longer than the downloader waits for a silent server, so a folder that is
 *  untouched for this long has no download running in it. */
const ABANDONED_AFTER_MS = 60 * 60 * 1000;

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
 *  Rejects with the signal's reason when cancelled, with the caller's own
 *  error when its `onEvent` throws, and with a ModelDownloadError for
 *  everything else. */
export async function downloadPinned(
  snapshot: HubSnapshot,
  target: string,
  options: DownloadOptions,
  install: (folder: string) => void,
): Promise<void> {
  options.signal?.throwIfAborted();
  const partial = `${target}${PARTIAL_SUFFIX}`;
  const stop = new AbortController();
  const signal = AbortSignal.any([stop.signal, options.signal ?? stop.signal]);
  let hashFailed = false;
  const onEvent = (event: DownloadEvent): void => {
    hashFailed = hashFailed || (event.kind === "verify" && !event.ok);
    try {
      options.onEvent?.(event);
    } catch (err) {
      // Thrown into the downloader, this would look like a lost connection.
      stop.abort(err);
    }
  };
  const name = `${path.basename(partial)}.${HOST}.${process.pid}-${threadId}.${randomUUID()}`;
  const folder = path.join(path.dirname(partial), name);
  inUse.push(name);
  try {
    claimFolder(folder, partial);
    if (!canResume(folder, snapshot)) {
      emptyFolder(folder);
    }
    await downloadHubSnapshot(snapshot, folder, {
      chunkBytes: CHUNK_BYTES,
      ...options,
      signal,
      onEvent,
    });
    signal.throwIfAborted();
    install(folder);
  } catch (err) {
    const problem = problemOf(err, hashFailed);
    if (problem === "wrong-hash" || problem === "disk-full") {
      tidyUp(folder);
    } else {
      keepForNextTime(folder, partial);
    }
    signal.throwIfAborted();
    throw new ModelDownloadError(problem, MESSAGES[problem](snapshot, err as Error), err);
  } finally {
    inUse.splice(inUse.indexOf(name), 1);
  }
  leftovers(partial).forEach(tidyUp);
}

/** Makes `folder`, for this call alone. It is a stopped download's folder
 *  when there is one, and otherwise a new one. Taking a folder is a rename,
 *  so two downloads can never take the same one. */
function claimFolder(folder: string, partial: string): void {
  fs.mkdirSync(path.dirname(partial), { recursive: true });
  if (!leftovers(partial).some((found) => claimed(found, folder))) {
    fs.mkdirSync(folder);
  }
}

/** Reasons a folder cannot be had: another download took it first, or it
 *  belongs to another user. */
const UNAVAILABLE = ["ENOENT", "EACCES", "EPERM"];

/** Moves `found` to `folder`. It is marked as touched before the move, so a
 *  download on another host never sees it looking abandoned. */
function claimed(found: string, folder: string): boolean {
  try {
    const now = new Date();
    fs.utimesSync(found, now, now);
    fs.renameSync(found, folder);
    return true;
  } catch (err) {
    if (UNAVAILABLE.includes((err as NodeJS.ErrnoException).code ?? "")) {
      return false;
    }
    throw err;
  }
}

/** The folders that stopped downloads left: `partial`, then working folders
 *  that no download is using. Everything else beside the target belongs to
 *  someone else, whatever it is called. A browser, for one, keeps its own
 *  half of a file in `<file>.download`. */
function leftovers(partial: string): string[] {
  const parent = path.dirname(partial);
  const working = fs
    .readdirSync(parent, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && isAbandoned(parent, entry.name, partial))
    .map((entry) => path.join(parent, entry.name));
  return holdsRecord(partial) ? [partial, ...working] : working;
}

/** Whether `folder` is a real folder with the downloader's record in it. */
function holdsRecord(folder: string): boolean {
  // existsSync is also false for a path that cannot exist, where lstatSync throws.
  if (!fs.existsSync(folder)) {
    return false;
  }
  const info = fs.lstatSync(folder, { throwIfNoEntry: false });
  return info !== undefined && info.isDirectory() && readMlxModelRecord(folder) !== null;
}

/** Whether `name` is a working folder that no download is using.
 *
 *  This thread knows which folders it is using, and has to look: a program in
 *  a container can get the process id of the one that left the folder. The
 *  process id settles it only when it has ended on this host. It says nothing
 *  about another host, and it can be given to a new process. */
function isAbandoned(parent: string, name: string, partial: string): boolean {
  const prefix = `${path.basename(partial)}.`;
  const match = name.startsWith(prefix) ? WORKING_NAME.exec(name.slice(prefix.length)) : null;
  if (match === null) {
    return false;
  }
  const [host, processId, thread] = [match[1], Number(match[2]), Number(match[3])];
  if (host === HOST && processId === process.pid && thread === threadId) {
    return !inUse.includes(name);
  }
  if (host === HOST && !isRunning(processId)) {
    return true;
  }
  return Date.now() - lastTouched(path.join(parent, name)) > ABANDONED_AFTER_MS;
}

/** When anything in `folder` last changed. */
function lastTouched(folder: string): number {
  try {
    const inside = fs.readdirSync(folder, { recursive: true, encoding: "utf8" });
    const all = [folder, ...inside.map((name) => path.join(folder, name))];
    return Math.max(...all.map((file) => fs.statSync(file).mtimeMs));
  } catch {
    // It is changing as we look, or belongs to another user. Leave it alone.
    return Date.now();
  }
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

/** Leaves a stopped download where the next one looks for it. It is dropped
 *  when it has nothing in it yet, or another stopped download is there. When
 *  something else has that name, this one keeps its working name, and the
 *  next download finds it there. */
function keepForNextTime(folder: string, partial: string): void {
  if (!holdsRecord(folder) || holdsRecord(partial)) {
    tidyUp(folder);
    return;
  }
  if (fs.lstatSync(partial, { throwIfNoEntry: false }) !== undefined) {
    return;
  }
  try {
    fs.renameSync(folder, partial);
  } catch (err) {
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

function problemOf(err: unknown, hashFailed: boolean): DownloadProblem {
  const { code } = err as NodeJS.ErrnoException;
  if (code === "ENOSPC" || code === "EDQUOT") {
    return "disk-full";
  }
  // Every other error with a code comes from the file system, including one
  // for a file that could not be read to check its hash. `fetch` puts the
  // code of a network error in the error's cause.
  if (code !== undefined) {
    return "other";
  }
  return hashFailed ? "wrong-hash" : "connection";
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
