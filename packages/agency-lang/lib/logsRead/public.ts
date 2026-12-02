// The public surface a TypeScript program imports to read statelogs:
//   import { readLogFiles, logTraceRecord } from "agency-lang/logs";
// See "Reading logs from TypeScript" in docs/dev/cli/logs-viewer.md.
import { traceRecord, type TraceRecord } from "../logsQuery/shared.js";
import { traceSummaries } from "../logsViewer/traceSummaries.js";
import { openedOf, readLogFiles, type LogRead, type LogTrace } from "./read.js";

export { readLogFiles };
export type { LogRead, LogTrace, TraceRecord };

/** A trace's summary, as `agency logs traces --json` prints it. */
export function logTraceRecord(trace: LogTrace): TraceRecord {
  return traceRecord(traceSummaries([openedOf(trace).root], {})[0]);
}
