// Reading several statelog files as one stream, for `agency-lang/logs`.
// A log that was rotated is two files, older first: read as one stream, a
// trace split between them is one trace, and a `promptCompletion` that
// logged only its changes to messages the older file holds is rebuilt.
// See "Reading logs from TypeScript" in docs/dev/cli/logs-viewer.md.
import * as fs from "fs";

import { buildForest } from "../logsViewer/tree.js";
import type { TreeNode } from "../logsViewer/types.js";
import { readTracesFromChunks, type Trace } from "../runDirectory/traces.js";

/** What a read keeps of one trace: its tree and its events and lines. */
export type OpenedTrace = { root: TreeNode; source: Trace };

// Exported for the declaration files only: `public.ts` doesn't export it,
// so a caller of `agency-lang/logs` can't reach what a trace holds.
export const OPENED: unique symbol = Symbol("agency-lang/logs opened trace");

/** One trace of a read. Only its id is for callers; the rest is passed
 *  back to the other functions of `agency-lang/logs`. */
export type LogTrace = { readonly traceId: string; readonly [OPENED]: OpenedTrace };

export type LogRead = { traces: LogTrace[]; skippedLines: number };

/** A file to read, and how many of its bytes. */
export type SizedFile = { path: string; size: number };

const BETWEEN_FILES = new Uint8Array([0x0a]);

export function openedOf(trace: LogTrace): OpenedTrace {
  return trace[OPENED];
}

/** Each file's size now, leaving out a file that isn't there. Any other
 *  failure rejects. */
async function sizesOf(paths: string[]): Promise<SizedFile[]> {
  const sized: SizedFile[] = [];
  for (const file of paths) {
    try {
      sized.push({ path: file, size: (await fs.promises.stat(file)).size });
    } catch (error) {
      if (isMissing(error)) {
        continue;
      }
      throw error;
    }
  }
  return sized;
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

/** The files' bytes, each up to its size, with a line break between two
 *  files so a file that doesn't end in one can't join its last line to
 *  the next file's first. */
async function* chunksOf(files: SizedFile[]): AsyncGenerator<Uint8Array> {
  for (const [index, file] of files.entries()) {
    if (index > 0) {
      yield BETWEEN_FILES;
    }
    if (file.size === 0) {
      continue;
    }
    // Opened for reading only, so a file that can't be read rejects here.
    for await (const chunk of fs.createReadStream(file.path, { start: 0, end: file.size - 1 })) {
      if (chunk instanceof Uint8Array) {
        yield chunk;
      }
    }
  }
}

/** The traces of `files`, each read up to the size given. */
export async function readLogFilesAt(files: SizedFile[]): Promise<LogRead> {
  const read = await readTracesFromChunks(chunksOf(files));
  return {
    traces: read.traces.map((source) => ({
      traceId: source.traceId,
      [OPENED]: { root: buildForest(source.events)[0], source },
    })),
    skippedLines: read.errors.length,
  };
}

/**
 * Every trace in `paths`, read as one stream in the order given: oldest
 * file first. Each file is read up to its size when the read starts, so a
 * log another run keeps appending to is read as it was then, and a
 * half-written last line is left out. A file that isn't there reads as
 * empty; any other failure rejects. A line that doesn't parse is counted
 * in `skippedLines` and the rest is read.
 */
export async function readLogFiles(paths: string[]): Promise<LogRead> {
  return readLogFilesAt(await sizesOf(paths));
}
