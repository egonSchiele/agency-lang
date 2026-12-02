import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import { describe, expect, it } from "vitest";

import { threeCallLines } from "@/statelog/threadMessages/testFixtures.js";
import type { EventEnvelope } from "@/statelog/wireTypes.js";

import {
  matchTrace,
  matchTraceId,
  readTraces,
  readTracesFromChunks,
  readTracesFromSources,
  resolveTraceIdArgument,
  traceDigest,
} from "./traces.js";
import { tracesOf } from "./testFixtures.js";

function line(traceId: string, type: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    format_version: 1,
    trace_id: traceId,
    project_id: "p",
    span_id: null,
    parent_span_id: null,
    data: { type, timestamp: "2026-08-18T00:00:00Z", ...extra },
  });
}

function writeLog(text: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "traces-"));
  const file = path.join(dir, "statelog.jsonl");
  fs.writeFileSync(file, text);
  return file;
}

describe("readTraces", () => {
  it("groups events by trace id in first-seen order", () => {
    const file = writeLog(
      [line("aaa", "agentStart"), line("bbb", "agentStart"), line("aaa", "agentEnd")].join("\n") +
        "\n",
    );
    const { traces, errors } = readTraces(file);
    expect(errors).toEqual([]);
    expect(traces.map((trace) => trace.traceId)).toEqual(["aaa", "bbb"]);
    expect(traces[0].events).toHaveLength(2);
    expect(traces[0].lines).toHaveLength(2);
    expect(traces[1].events).toHaveLength(1);
  });

  it("keeps a trace's stored events next to the rebuilt ones", () => {
    const { traces } = readTraces(writeLog(threeCallLines().join("\n") + "\n"));
    expect(traces[0].events[2].data.messages).toHaveLength(5);
    expect(traces[0].storedEvents[2].data.newMessages).toHaveLength(2);
    expect(traces[0].storedEvents[2].data.messages).toBeUndefined();
  });

  it("drops a duplicated identical line", () => {
    const first = line("aaa", "agentStart");
    const { traces } = readTraces(
      writeLog([first, first, line("aaa", "agentEnd")].join("\n") + "\n"),
    );
    expect(traces[0].events).toHaveLength(2);
  });

  it("ignores a torn last line and keeps the rest", () => {
    const { traces, errors } = readTraces(
      writeLog(line("aaa", "agentStart") + "\n" + line("aaa", "agentEnd").slice(0, 20)),
    );
    expect(errors).toEqual([]);
    expect(traces[0].events).toHaveLength(1);
  });

  it("returns nothing for an empty file", () => {
    expect(readTraces(writeLog(""))).toEqual({ traces: [], errors: [] });
  });

  it("keeps a complete last line that has no newline", () => {
    const file = writeLog(line("aaa", "agentStart") + "\n" + line("aaa", "agentEnd"));
    const { traces, errors } = readTraces(file);
    expect(errors).toEqual([]);
    expect(traces[0].events.map((event) => event.data.type)).toEqual(["agentStart", "agentEnd"]);
    expect(traces[0].lines[1]).toBe(line("aaa", "agentEnd"));
  });

  it("numbers a bad line by its place in the file across read chunks", () => {
    // Enough lines to span several of the reader's chunks.
    const padding = "p".repeat(2000);
    const lines = Array.from({ length: 600 }, (_, index) =>
      line("aaa", "note", { index, padding }),
    );
    lines[450] = "not json";
    const { traces, errors } = readTraces(writeLog(lines.join("\n") + "\n"));
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ line: 451, kind: "invalid_json" });
    expect(traces[0].events).toHaveLength(599);
  });

  it("throws for a missing file", () => {
    expect(() => readTraces(path.join(os.tmpdir(), "no-such-statelog.jsonl"))).toThrow(/ENOENT/);
  });
});

describe("readTracesFromChunks", () => {
  /** The bytes of `text` in chunks of `size`, as a host would hand them over. */
  async function* chunksOf(bytes: Uint8Array, size: number): AsyncIterable<Uint8Array> {
    for (let start = 0; start < bytes.length; start += size) {
      yield bytes.subarray(start, start + size);
    }
  }

  const text =
    [
      line("aaa", "agentStart"),
      line("bbb", "userMessage", { content: "café ☕ 日本語" }),
      line("aaa", "agentStart"),
      "not json",
      line("aaa", "agentEnd", { note: "naïve" }),
    ].join("\n") +
    "\n" +
    line("bbb", "agentEnd").slice(0, 30);

  it.each([1, 3, 7, 64, 100_000])(
    "matches readTraces when chunks are %d bytes, cutting lines and characters",
    async (size) => {
      const expected = readTraces(writeLog(text));
      const bytes = new TextEncoder().encode(text);
      expect(await readTracesFromChunks(chunksOf(bytes, size))).toEqual(expected);
    },
  );

  it("stops at the byte limit and closes the source, however much more arrives", async () => {
    const first = new TextEncoder().encode(line("aaa", "agentStart") + "\n");
    let closed = false;
    async function* endless(): AsyncIterable<Uint8Array> {
      try {
        yield first;
        while (true) {
          yield new TextEncoder().encode(line("zzz", "agentStart") + "\n");
        }
      } finally {
        closed = true;
      }
    }
    // The limit falls inside the second chunk.
    const { traces } = await readTracesFromChunks(endless(), first.length + 5);
    expect(traces.map((trace) => trace.traceId)).toEqual(["aaa"]);
    expect(closed).toBe(true);
  });

  it("cuts a chunk inside a multi-byte character", async () => {
    const bytes = new TextEncoder().encode(text);
    const inside = text.indexOf("☕");
    // The byte offset of the cup's second byte.
    const cut = new TextEncoder().encode(text.slice(0, inside)).length + 1;
    async function* twoChunks(): AsyncIterable<Uint8Array> {
      yield bytes.subarray(0, cut);
      yield bytes.subarray(cut);
    }
    const { traces } = await readTracesFromChunks(twoChunks());
    expect(traces[1].events[0].data.content).toBe("café ☕ 日本語");
  });
});

describe("readTracesFromSources", () => {
  const encoded = (text: string): Uint8Array => new TextEncoder().encode(text);

  async function* once(bytes: Uint8Array): AsyncIterable<Uint8Array> {
    yield bytes;
  }

  function source(text: string, size = encoded(text).length) {
    return { chunks: () => once(encoded(text)), size };
  }

  it("reads the sources as one stream, rebuilding a delta from an earlier one", async () => {
    const calls = threeCallLines({ trace: "t" });
    const { traces } = await readTracesFromSources([
      source(calls[0] + "\n"),
      source(calls.slice(1).join("\n") + "\n"),
    ]);
    expect(traces.map((trace) => trace.traceId)).toEqual(["t"]);
    expect(traces[0].events[2].data.messages).toHaveLength(5);
  });

  it("reads each source up to its size", async () => {
    const first = line("aaa", "agentStart") + "\n";
    const { traces } = await readTracesFromSources([
      source(first + line("late", "agentStart") + "\n", encoded(first).length),
      source(line("bbb", "agentStart") + "\n"),
    ]);
    expect(traces.map((trace) => trace.traceId)).toEqual(["aaa", "bbb"]);
  });

  it("doesn't join a source with no final line break to the next", async () => {
    const { traces, errors } = await readTracesFromSources([
      source(line("aaa", "agentStart")),
      source(line("bbb", "agentStart") + "\n"),
    ]);
    expect(errors).toEqual([]);
    expect(traces.map((trace) => trace.traceId)).toEqual(["aaa", "bbb"]);
  });
});

describe("traceDigest", () => {
  const event = (data: Record<string, unknown>): EventEnvelope => ({
    format_version: 1,
    trace_id: "t",
    project_id: "p",
    span_id: null,
    parent_span_id: null,
    data: { type: "x", timestamp: "now", ...data },
  });

  it("ignores key order", () => {
    expect(traceDigest([event({ a: 1, b: 2 })])).toBe(traceDigest([event({ b: 2, a: 1 })]));
  });

  it("changes when a value changes or events reorder", () => {
    const base = traceDigest([event({ a: 1 }), event({ a: 2 })]);
    expect(traceDigest([event({ a: 1 }), event({ a: 3 })])).not.toBe(base);
    expect(traceDigest([event({ a: 2 }), event({ a: 1 })])).not.toBe(base);
  });

  it("is the same for two serializations of the same events", () => {
    const compact = line("aaa", "agentStart", { a: 1, b: 2 });
    const reordered = JSON.stringify({
      data: { b: 2, a: 1, timestamp: "2026-08-18T00:00:00Z", type: "agentStart" },
      parent_span_id: null,
      span_id: null,
      project_id: "p",
      trace_id: "aaa",
      format_version: 1,
    }).replaceAll(',"', ', "');
    const [first] = readTraces(writeLog(compact + "\n")).traces;
    const [second] = readTraces(writeLog(reordered + "\n")).traces;
    expect(first.lines[0]).not.toBe(second.lines[0]);
    expect(first.digest).toBe(second.digest);
  });

  it("is the digest readTraces records", () => {
    const { traces } = readTraces(writeLog(line("aaa", "agentStart") + "\n"));
    expect(traces[0].digest).toBe(traceDigest(traces[0].events));
  });
});

describe("matchTrace", () => {
  const { traces } = readTraces(
    writeLog(
      [line("abc123", "agentStart"), line("abd456", "agentStart"), line("zzz", "agentStart")].join(
        "\n",
      ) + "\n",
    ),
  );

  it("matches a full id, a unique prefix, and reports ambiguity", () => {
    expect(matchTrace(traces, "zzz")).toMatchObject({ kind: "one" });
    expect(matchTrace(traces, "abc")).toMatchObject({ kind: "one" });
    expect(matchTrace(traces, "ab")).toEqual({ kind: "ambiguous", ids: ["abc123", "abd456"] });
    expect(matchTrace(traces, "nope")).toEqual({ kind: "none" });
  });
});

describe("matchTraceId", () => {
  it("prefers an exact id, then a unique prefix, and reports the rest", () => {
    const ids = ["k3Pq9abc", "k3Pzzzzz", "k3P"];
    expect(matchTraceId(ids, "k3P")).toEqual({ kind: "one", id: "k3P" });
    expect(matchTraceId(ids, "k3Pq")).toEqual({ kind: "one", id: "k3Pq9abc" });
    expect(matchTraceId(ids, "k3Pz")).toEqual({ kind: "one", id: "k3Pzzzzz" });
    expect(matchTraceId(ids, "k3")).toEqual({ kind: "ambiguous", ids });
    expect(matchTraceId(ids, "zz")).toEqual({ kind: "none" });
  });
});

describe("resolveTraceIdArgument", () => {
  const ids = ["k3Pq9abc", "k3Pzzzzz"];

  it("names the one trace a full id or a unique prefix matches", () => {
    expect(resolveTraceIdArgument(ids, "k3Pzzzzz")).toEqual({ kind: "one", id: "k3Pzzzzz" });
    expect(resolveTraceIdArgument(ids, "k3Pq")).toEqual({ kind: "one", id: "k3Pq9abc" });
  });

  it("explains an ambiguous prefix, a miss, and a log with no traces", () => {
    expect(resolveTraceIdArgument(ids, "k3P")).toEqual({
      kind: "problem",
      message: "--trace-id k3P is ambiguous: k3Pq9abc, k3Pzzzzz",
    });
    expect(resolveTraceIdArgument(ids, "nope")).toEqual({
      kind: "problem",
      message: "No trace matches --trace-id nope (found: k3Pq9abc, k3Pzzzzz)",
    });
    expect(resolveTraceIdArgument([], "nope")).toEqual({
      kind: "problem",
      message: "No trace matches --trace-id nope (the log holds no traces)",
    });
  });
});

describe("a trace's digest", () => {
  // Most readers never use the digest, and computing it is most of a read:
  // it canonicalizes and hashes every event.
  it("is computed when first asked for, not when the log is read", () => {
    const [trace] = tracesOf(...threeCallLines({ trace: "t" }));
    expect(Object.getOwnPropertyDescriptor(trace, "digest")?.get).toBeTypeOf("function");
    expect(trace.digest).toBe(traceDigest(trace.events));
    expect(trace.digest).toBe(trace.digest);
  });
});
