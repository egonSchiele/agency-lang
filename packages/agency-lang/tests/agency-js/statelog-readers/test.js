import { work, inspect, inspectSplit, refused } from "./agent.js";
import { readFileSync, unlinkSync } from "fs";
import { writeFileSync } from "fs";
import * as path from "path";

for (const file of ["statelog.log", "older.log", "current.log"]) {
  try {
    unlinkSync(file);
  } catch {
    // ignore ENOENT
  }
}

// Longer than the 100-character cap, so logRow has to cut its user row.
const QUESTION =
  "Please look up the zephyrine notes and tell me what they say. " +
  "I need the whole summary, with every detail the notes hold, because the " +
  "meeting tomorrow depends on it and nobody else has read them yet.";

await work(QUESTION);
await work(QUESTION);
const inspected = (await inspect("zephyrine")).data;
const rejected = (await refused()).data;

// The log as if it had been moved aside in the middle of the first trace.
const lines = readFileSync("statelog.log", "utf8")
  .split("\n")
  .filter((line) => line !== "");
const firstTrace = JSON.parse(lines[0]).trace_id;
const ofFirst = lines.flatMap((line, index) =>
  JSON.parse(line).trace_id === firstTrace ? [index] : [],
);
const cut = ofFirst[Math.floor(ofFirst.length / 2)];
writeFileSync("older.log", lines.slice(0, cut).join("\n") + "\n");
writeFileSync("current.log", lines.slice(cut).join("\n") + "\n");
const split = (await inspectSplit("zephyrine")).data;
for (const file of ["older.log", "current.log"]) {
  unlinkSync(file);
}

writeFileSync(
  "__result.json",
  JSON.stringify(
    {
      failed: inspected.failed ?? null,
      atLeastTwoTraces: inspected.traceCount >= 2,
      workTraces: inspected.workTraces,
      toolCalls: inspected.toolCalls,
      outlineHasToolRow: inspected.toolRows > 0,
      searchMatched: inspected.searchMatched > 0,
      rowAddressMatches: inspected.rowAddressMatches,
      rowTruncated: inspected.rowTruncated,
      rowFitsCap: inspected.rowLength <= 100,
      payloadFilenames: [...new Set(inspected.filenames)],
      payloadDirIsAbsolute:
        inspected.dirs.length === 4 && inspected.dirs.every((dir) => path.isAbsolute(dir)),
      rejectedReadFailed: rejected,
      split: {
        failed: split.failed ?? null,
        workTraces: split.workTraces,
        eachTraceOnce: new Set(split.traceIds).size === split.traceIds.length,
        toolCalls: split.toolCalls,
        outlineHasToolRow: split.toolRows > 0,
        payloadFilenames: [...new Set(split.filenames)].sort(),
      },
    },
    null,
    2,
  ),
);
