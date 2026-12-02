import * as fs from "fs";

import { makeLineReader, makeLineSplitter } from "@/statelog/lineReader.js";
import {
  parseStatelogLines,
  type ParsedEventLine,
  type ParseError,
  type ParseWithLinesResult,
} from "@/statelog/parse.js";
import type { RebuildState } from "@/statelog/threadMessages/read.js";
import type { EventEnvelope } from "@/statelog/wireTypes.js";
import { canonicalize } from "@/utils/canonicalize.js";
import { sha256Text } from "@/utils/hash.js";

/** One trace: every event sharing a `trace_id`, in file order, with the raw
 *  lines it came from and a digest of its content. */
export type Trace = {
  traceId: string;
  /** The events with every `promptCompletion`'s whole message list rebuilt:
   *  what a reader shows. */
  events: EventEnvelope[];
  /** The same events as the file holds them: what an upload sends. */
  storedEvents: EventEnvelope[];
  lines: string[];
  digest: string;
};

export type ReadTracesResult = { traces: Trace[]; errors: ParseError[] };

/** sha256 over the sha256 of each canonicalized event, in order, so two
 *  serializations of the same events (different key order, different
 *  whitespace) share a digest. Each event is hashed on its own, so no string
 *  ever holds a whole trace. The digest is only compared in memory (the merge
 *  planner, the run directory's snapshot check), never stored. */
export function traceDigest(events: readonly EventEnvelope[]): string {
  return sha256Text(events.map((event) => sha256Text(canonicalize(event))).join("\n"));
}

/**
 * Read a statelog file into traces, grouped by `trace_id` in first-seen order.
 *
 * This is the many-trace, byte-preserving reader; `StatelogParser`
 * (lib/eval/statelogParser.ts) is the one-trace, one-file view for graders.
 * Both parse lines with `parseStatelogLine`, and a trace's eval record is
 * still `extractEvalRecord` (see `evalRecord.ts`). What is new here is only
 * grouping by id, keeping raw lines for merging, and the digest.
 *
 * The file is read one chunk of lines at a time, so its text is never one
 * string, and its partial last line follows the line reader's rule for a
 * finished file (`LineReader.finish`). A line
 * byte-identical to one already seen for its trace is dropped: that is the
 * harmless result of `cat`-ing two copies of one trace. Nothing more is
 * checked here — two different streams sharing an id cannot be told apart once
 * concatenated; `mergeStatelog` refuses that while they are still separate.
 */
export function readTraces(statelogPath: string): ReadTracesResult {
  // The line reader reads a missing file as empty; a missing statelog is an
  // error here.
  fs.statSync(statelogPath);
  const reader = makeLineReader(statelogPath, 0);
  const collector = makeTraceCollector();
  reader.readToEnd(collector.addLines);
  collector.addLines(reader.finish());
  return collector.result();
}

/**
 * `readTraces` over bytes from any source, such as `host.files.readChunks`,
 * which `std::statelog` reads an approved log through. A chunk may end in
 * the middle of a line or of a character; the splitter keeps the partial
 * line for the next chunk. The lines are grouped and parsed exactly as
 * `readTraces` does, and the partial last line follows the same rule.
 *
 * Reading stops after `byteLimit` bytes, and leaving the loop closes the
 * source. A caller passes the file's size from before the read, so a log
 * another run keeps appending to is read as it was then and the read ends.
 */
export async function readTracesFromChunks(
  chunks: AsyncIterable<Uint8Array>,
  byteLimit: number = Infinity,
): Promise<ReadTracesResult> {
  const splitter = makeLineSplitter();
  const collector = makeTraceCollector();
  let left = byteLimit;
  for await (const chunk of chunks) {
    const taken = chunk.byteLength <= left ? chunk : chunk.subarray(0, left);
    collector.addLines(
      splitter.push(Buffer.from(taken.buffer, taken.byteOffset, taken.byteLength)),
    );
    left -= taken.byteLength;
    if (left <= 0) {
      break;
    }
  }
  collector.addLines(splitter.finish());
  return collector.result();
}

/** Bytes to read and how many of them: a file's size taken before the read,
 *  so a log another run keeps appending to is read as it was then. */
export type ChunkSource = { chunks: () => AsyncIterable<Uint8Array>; size: number };

/**
 * `readTracesFromChunks` over several sources read as one stream, in
 * order, such as a log and the one moved aside before it, oldest first. A
 * trace split between them is one trace, and a `promptCompletion` that
 * logged only its changes is rebuilt from an earlier source. A line break
 * goes between sources, so a source that doesn't end in one can't join its
 * last line to the next source's first. Each source is read up to its
 * `size`.
 */
export function readTracesFromSources(sources: readonly ChunkSource[]): Promise<ReadTracesResult> {
  return readTracesFromChunks(joined(sources));
}

const LINE_BREAK = new Uint8Array([0x0a]);

async function* joined(sources: readonly ChunkSource[]): AsyncGenerator<Uint8Array> {
  for (const [index, source] of sources.entries()) {
    if (index > 0) {
      yield LINE_BREAK;
    }
    yield* bounded(source);
  }
}

/** A source's chunks up to its size. Leaving the loop closes the source. */
async function* bounded(source: ChunkSource): AsyncGenerator<Uint8Array> {
  let left = source.size;
  if (left <= 0) {
    return;
  }
  for await (const chunk of source.chunks()) {
    const taken = chunk.byteLength <= left ? chunk : chunk.subarray(0, left);
    yield taken;
    left -= taken.byteLength;
    if (left <= 0) {
      break;
    }
  }
}

/** What both readers share: parse each batch of lines, numbering them from
 *  1 across batches, and group them by trace. */
function makeTraceCollector(): {
  addLines(lines: string[]): void;
  result(): ReadTracesResult;
} {
  const grouper = makeTraceGrouper();
  const errors: ParseError[] = [];
  const rebuild: RebuildState = {};
  let lineCount = 0;
  return {
    addLines(lines: string[]): void {
      addParsedLines(parseStatelogLines(lines, lineCount + 1, rebuild), grouper, errors);
      lineCount += lines.length;
    },
    result: () => ({ traces: grouper.traces(), errors }),
  };
}

/** For writers: a statelog with any unparseable line is refused whole, since a
 *  trace stored without its bad lines would look complete and be judged as
 *  such. Readers stay tolerant (`readTraces`). */
export function readTracesOrThrow(statelogPath: string): Trace[] {
  const { traces, errors } = readTraces(statelogPath);
  if (errors.length > 0) {
    const shown = errors
      .slice(0, 3)
      .map((error) => `line ${error.line}: ${error.kind} (${error.detail})`)
      .join("; ");
    const more = errors.length > 3 ? ` and ${errors.length - 3} more` : "";
    throw new Error(
      `Refusing to add ${statelogPath}: ${errors.length} line(s) could not be parsed as ` +
        `statelog events (${shown}${more}). Nothing was written.`,
    );
  }
  return traces;
}

type TraceGrouper = {
  add(entry: ParsedEventLine): void;
  traces(): Trace[];
};

/** `seen` holds a hash of each line already kept, so a long line is not also
 *  an object key. */
type TraceGroup = {
  events: EventEnvelope[];
  storedEvents: EventEnvelope[];
  lines: string[];
  seen: Record<string, true>;
};

function makeTraceGrouper(): TraceGrouper {
  const byId: Record<string, TraceGroup> = Object.create(null);
  const order: string[] = [];
  return {
    add(entry: ParsedEventLine): void {
      const traceId = entry.event.trace_id;
      let group = byId[traceId];
      if (group === undefined) {
        group = { events: [], storedEvents: [], lines: [], seen: Object.create(null) };
        byId[traceId] = group;
        order.push(traceId);
      }
      const lineHash = sha256Text(entry.raw);
      if (group.seen[lineHash]) {
        return;
      }
      group.seen[lineHash] = true;
      group.events.push(entry.event);
      group.storedEvents.push(entry.stored);
      group.lines.push(entry.raw);
    },
    traces(): Trace[] {
      return order.map((traceId) => {
        const group = byId[traceId];
        // Computed on first use: it is most of a read's time, and only the
        // merge planner and the snapshot check use it.
        let digest: string | undefined;
        return {
          traceId,
          events: group.events,
          storedEvents: group.storedEvents,
          lines: group.lines,
          get digest(): string {
            digest ??= traceDigest(group.events);
            return digest;
          },
        };
      });
    },
  };
}

function addParsedLines(
  parsed: ParseWithLinesResult,
  grouper: TraceGrouper,
  errors: ParseError[],
): void {
  for (const entry of parsed.lines) {
    grouper.add(entry);
  }
  for (const error of parsed.errors) {
    errors.push(error);
  }
}

export type TraceMatch =
  { kind: "one"; trace: Trace } | { kind: "none" } | { kind: "ambiguous"; ids: string[] };

/** Resolve a full id or a unique prefix (the viewer shows shortened ids). */
export function matchTrace(traces: readonly Trace[], idOrPrefix: string): TraceMatch {
  const match = matchTraceId(
    traces.map((trace) => trace.traceId),
    idOrPrefix,
  );
  if (match.kind === "one") {
    return { kind: "one", trace: traces.find((trace) => trace.traceId === match.id)! };
  }
  return match;
}

export type TraceIdMatch =
  { kind: "one"; id: string } | { kind: "none" } | { kind: "ambiguous"; ids: string[] };

/** The one rule for what a trace id argument means, over ids alone, so the
 *  viewer and the CLI agree on which trace `7f3a` is. */
export function matchTraceId(ids: readonly string[], idOrPrefix: string): TraceIdMatch {
  if (ids.includes(idOrPrefix)) return { kind: "one", id: idOrPrefix };
  const matches = ids.filter((id) => id.startsWith(idOrPrefix));
  if (matches.length === 1) return { kind: "one", id: matches[0] };
  if (matches.length === 0) return { kind: "none" };
  return { kind: "ambiguous", ids: matches };
}

export type TraceIdArgument = { kind: "one"; id: string } | { kind: "problem"; message: string };

/** The trace a `--trace-id` value names, or the message to show when it
 *  names none or several. The CLI prints the message; the viewer shows it. */
export function resolveTraceIdArgument(
  ids: readonly string[],
  idOrPrefix: string,
): TraceIdArgument {
  const match = matchTraceId(ids, idOrPrefix);
  if (match.kind === "one") {
    return match;
  }
  if (match.kind === "ambiguous") {
    return {
      kind: "problem",
      message: `--trace-id ${idOrPrefix} is ambiguous: ${match.ids.join(", ")}`,
    };
  }
  const found = ids.length === 0 ? "the log holds no traces" : `found: ${ids.join(", ")}`;
  return { kind: "problem", message: `No trace matches --trace-id ${idOrPrefix} (${found})` };
}
