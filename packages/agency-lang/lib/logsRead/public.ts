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

// For a program that gets log lines through `onLog`: reading one, and
// telling which run it belongs under.
export { parseStatelogLine } from "../statelog/parse.js";
export type { ParsedStatelogLine } from "../statelog/parse.js";
export { isServedRunOf, isServedUnder } from "../runtime/connections/messages.js";

// Sending a log's turns to an OpenTelemetry backend. See
// docs/dev/hosting/otel-export.md.
export { otlpSegments } from "../otel/segments.js";
export type { OtlpContent, OtlpOptions, Segment as OtlpSegment } from "../otel/segments.js";
export { sendOtlp, splitRequest } from "../otel/send.js";
export type { OtlpDestination, SendOutcome as OtlpSendOutcome } from "../otel/send.js";
export { MAX_REQUEST_BYTES as OTLP_MAX_REQUEST_BYTES } from "../otel/exportLog.js";
export type { OtlpRequest } from "../otel/otlpTypes.js";

/** A trace's summary, as `agency logs traces --json` prints it. */
export function logTraceRecord(trace: LogTrace): TraceRecord {
  return traceRecord(traceSummaries([openedOf(trace).root], {})[0]);
}
