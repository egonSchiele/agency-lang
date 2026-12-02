// See "Reading logs from TypeScript" in docs/dev/cli/logs-viewer.md.
import { findRow } from "../logsViewer/detailTarget.js";
import { rowEvents } from "../logsViewer/story.js";
import { openedOf, type LogTrace } from "./read.js";

/** The lines of the file the row's events came from, in file order, or
 *  undefined when the trace has no such row. The row id is looked up,
 *  never parsed (see "Row IDs are a contract"). */
export function logEntryRaw(trace: LogTrace, rowId: string): string[] | undefined {
  const { root, source } = openedOf(trace);
  const row = findRow(root, rowId);
  if (row === undefined) {
    return undefined;
  }
  // The tree holds the very event objects of `source.events`, which is
  // parallel to `source.lines`.
  return rowEvents(row)
    .map((event) => source.events.indexOf(event))
    .filter((index) => index >= 0)
    .sort((left, right) => left - right)
    .map((index) => source.lines[index]);
}
