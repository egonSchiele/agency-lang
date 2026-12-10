// The public surface a TypeScript program imports to read statelogs:
//   import { readLogFiles, logTraceRecord } from "agency-lang/logs";
// See "Reading logs from TypeScript" in docs/dev/cli/logs-viewer.md.
import { traceRecord, type TraceRecord } from "../logsQuery/shared.js";
import { traceSummaries } from "../logsViewer/traceSummaries.js";
import { logEntryRaw } from "./raw.js";
import { openedOf, readLogFiles, type LogRead, type LogTrace } from "./read.js";
import {
  logTranscript,
  logTurnStarts,
  type LogEntry,
  type LogEntryBody,
  type LogNoteKind,
  type LogThread,
  type LogToolResult,
} from "./transcript.js";

export { logEntryRaw, logTranscript, logTurnStarts, readLogFiles };
export type {
  LogEntry,
  LogEntryBody,
  LogNoteKind,
  LogRead,
  LogThread,
  LogToolResult,
  LogTrace,
  TraceRecord,
};
export type { ToolStatus as LogToolStatus } from "../logsViewer/story.js";

/** A trace's summary, as `agency logs traces --json` prints it. */
export function logTraceRecord(trace: LogTrace): TraceRecord {
  return traceRecord(traceSummaries([openedOf(trace).root], {})[0]);
}
