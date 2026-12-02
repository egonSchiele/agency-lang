import * as fs from "fs";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { queryDeps, writeLog } from "@/logsQuery/queryFixture.js";
import { logsTraces } from "@/logsQuery/traces.js";
import { traceEvents } from "@/logsViewer/traceFixture.js";
import { tempDir } from "@/runDirectory/testFixtures.js";
import { threeCallLines } from "@/statelog/threadMessages/testFixtures.js";

import { logTraceRecord, readLogFiles } from "./public.js";
import { openedOf, readLogFilesAt } from "./read.js";

function lines(traceId: string): string[] {
  return traceEvents(traceId, { answer: "hi", toolOutput: "out" }).map((event) =>
    JSON.stringify(event),
  );
}

function write(dir: string, name: string, content: string): string {
  const file = path.join(dir, name);
  fs.writeFileSync(file, content);
  return file;
}

describe("readLogFiles", () => {
  let dir: string;
  beforeEach(() => {
    dir = tempDir("logs-read-");
  });
  afterEach(() => {
    fs.chmodSync(dir, 0o755);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("reads files in order as one stream", async () => {
    const all = lines("T");
    const older = write(dir, "old.jsonl", all.slice(0, 3).join("\n") + "\n");
    const newer = write(dir, "new.jsonl", all.slice(3).join("\n") + "\n");
    const read = await readLogFiles([older, newer]);
    expect(read.traces.map((trace) => trace.traceId)).toEqual(["T"]);
    const events = openedOf(read.traces[0]).source.events;
    expect(events.map((event) => event.data.type)).toEqual(
      traceEvents("T", { answer: "hi", toolOutput: "out" }).map((event) => event.data.type),
    );
  });

  it("rebuilds a delta across the two files", async () => {
    const calls = threeCallLines({ trace: "T" });
    const older = write(dir, "old.jsonl", calls[0] + "\n");
    const newer = write(dir, "new.jsonl", calls.slice(1).join("\n") + "\n");
    const read = await readLogFiles([older, newer]);
    const events = openedOf(read.traces[0]).source.events;
    expect(events[2].data.messages).toHaveLength(5);
    expect(events[2].data.missingMessages).toBeUndefined();
  });

  it("a missing file reads as empty", async () => {
    const newer = write(dir, "new.jsonl", lines("T").join("\n") + "\n");
    const withMissing = await readLogFiles([path.join(dir, "missing.jsonl"), newer]);
    const alone = await readLogFiles([newer]);
    expect(withMissing.traces.map((trace) => trace.traceId)).toEqual(["T"]);
    expect(openedOf(withMissing.traces[0]).source.lines).toEqual(
      openedOf(alone.traces[0]).source.lines,
    );
    expect(await readLogFiles([path.join(dir, "missing.jsonl")])).toEqual({
      traces: [],
      skippedLines: 0,
    });
  });

  it("an unreadable file rejects", async () => {
    const file = write(dir, "new.jsonl", lines("T").join("\n") + "\n");
    fs.chmodSync(file, 0o000);
    await expect(readLogFiles([file])).rejects.toThrow();
  });

  it("reads a growing file up to its size at the start", async () => {
    const whole = lines("T").join("\n") + "\n";
    const file = write(dir, "new.jsonl", whole + lines("U").join("\n") + "\n");
    // The size was taken before the second trace was appended.
    const read = await readLogFilesAt([{ path: file, size: Buffer.byteLength(whole) }]);
    expect(read.traces.map((trace) => trace.traceId)).toEqual(["T"]);
    expect(read.skippedLines).toBe(0);
  });

  it("drops a half-written last line and keeps every earlier record", async () => {
    const whole = lines("T").join("\n") + "\n";
    const file = write(dir, "new.jsonl", whole + '{"format_version":1,"tr');
    const read = await readLogFiles([file]);
    expect(read.traces.map((trace) => trace.traceId)).toEqual(["T"]);
    expect(openedOf(read.traces[0]).source.lines).toHaveLength(lines("T").length);
  });

  it("counts unparseable lines", async () => {
    const file = write(
      dir,
      "new.jsonl",
      [...lines("T"), "not json", ...lines("U")].join("\n") + "\n",
    );
    const read = await readLogFiles([file]);
    expect(read.skippedLines).toBe(1);
    expect(read.traces.map((trace) => trace.traceId)).toEqual(["T", "U"]);
  });

  it("a file with no trailing newline doesn't glue lines", async () => {
    const older = write(dir, "old.jsonl", lines("T").join("\n"));
    const newer = write(dir, "new.jsonl", lines("U").join("\n") + "\n");
    const read = await readLogFiles([older, newer]);
    expect(read.skippedLines).toBe(0);
    expect(openedOf(read.traces[0]).source.lines).toHaveLength(lines("T").length);
    expect(openedOf(read.traces[1]).source.lines).toHaveLength(lines("U").length);
  });
});

describe("logTraceRecord", () => {
  it("matches the CLI's record", async () => {
    const dir = tempDir("logs-read-");
    const logPath = writeLog(dir, "log.jsonl", [{ traceId: "only", minutesAgo: 10, error: true }]);
    const read = await readLogFiles([logPath]);
    const cli = await logsTraces(
      { log: "log.jsonl", all: true, json: true, errors: false },
      queryDeps(dir),
    );
    expect(cli.json).toMatchObject({ traces: [logTraceRecord(read.traces[0])] });
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
