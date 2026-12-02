// See "Reading logs from TypeScript" in docs/dev/cli/logs-viewer.md.
import * as fs from "fs";

import { buildForest } from "../logsViewer/tree.js";
import type { TreeNode } from "../logsViewer/types.js";
import { readTracesFromSources, type Trace } from "../runDirectory/traces.js";

/** What a read keeps of one trace: its tree and its events and lines. */
export type OpenedTrace = { root: TreeNode; source: Trace };

// Exported for the declaration files only: `public.ts` doesn't export it,
// so a caller of `agency-lang/logs` can't reach what a trace holds.
export const OPENED: unique symbol = Symbol("agency-lang/logs opened trace");

/** One trace of a read. Only its id is for callers; the rest is passed
 *  back to the other functions of `agency-lang/logs`. */
export type LogTrace = { readonly traceId: string; readonly [OPENED]: OpenedTrace };

export type LogRead = { traces: LogTrace[]; skippedLines: number };

export type SizedFile = { path: string; size: number };

export function openedOf(trace: LogTrace): OpenedTrace {
  return trace[OPENED];
}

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

async function* fileChunks(file: string): AsyncGenerator<Uint8Array> {
  for await (const chunk of fs.createReadStream(file)) {
    if (chunk instanceof Uint8Array) {
      yield chunk;
    }
  }
}

export async function readLogFilesAt(files: SizedFile[]): Promise<LogRead> {
  const read = await readTracesFromSources(
    files.map((file) => ({ chunks: () => fileChunks(file.path), size: file.size })),
  );
  return {
    traces: read.traces.map((source) => ({
      traceId: source.traceId,
      [OPENED]: { root: buildForest(source.events)[0], source },
    })),
    skippedLines: read.errors.length,
  };
}

/**
 * Every trace in `paths`, read as one stream, oldest file first. Each file
 * is read up to its size when the read starts, so a log another run keeps
 * appending to is read as it was then. A file that isn't there reads as
 * empty; any other failure rejects. Lines that don't parse are counted in
 * `skippedLines`.
 */
export async function readLogFiles(paths: string[]): Promise<LogRead> {
  return readLogFilesAt(await sizesOf(paths));
}
