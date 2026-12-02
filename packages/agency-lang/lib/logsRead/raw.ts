// The stored lines behind one row of a trace, for `agency-lang/logs`.
// A row's events are read as rebuilt (a `promptCompletion` that logged only
// its changes has its whole message list); the lines are what the file
// holds, so a reader can see exactly what was recorded.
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
  // The tree holds the same event objects as `source.events`, and
  // `source.lines` is parallel to it.
  return rowEvents(row)
    .map((event) => source.events.indexOf(event))
    .filter((index) => index >= 0)
    .sort((left, right) => left - right)
    .map((index) => source.lines[index]);
}
