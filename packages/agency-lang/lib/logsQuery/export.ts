// `agency logs export` and `std::statelog`'s `logExport`: send the picked
// traces' turns to an OpenTelemetry backend. See
// docs/dev/hosting/otel-export.md.
import { exportRequests, exportTraces, type ExportDeps } from "@/otel/exportLog.js";
import type { OtlpContent } from "@/otel/segments.js";
import { endpointProblem } from "@/otel/send.js";
import type { TraceSelectionFlags } from "@/runDirectory/traceSelection.js";

import {
  countOf,
  logLine,
  MOST_RECENT_ONLY,
  refusal,
  withPickedTraces,
  type QueryDeps,
  type QueryResult,
} from "./shared.js";

export type ExportOptions = TraceSelectionFlags & {
  log?: string;
  json: boolean;
  /** Where to send. Not needed for a dry run. */
  endpoint?: string;
  headers: Record<string, string>;
  content: OtlpContent;
  serviceName: string;
  /** Build the requests and give them back instead of sending them. */
  dryRun: boolean;
};

/** The service name traces carry when none is given. */
export const DEFAULT_SERVICE_NAME = "agency";

export function logsExport(
  options: ExportOptions,
  deps: QueryDeps & ExportDeps,
): Promise<QueryResult> {
  if (!options.dryRun) {
    if (options.endpoint === undefined || options.endpoint === "") {
      return Promise.resolve(refusal(`${deps.names.endpoint} is needed, unless it is a dry run`));
    }
    // A URL that can't be sent to fails every request: refuse it before
    // reading the log, not after waiting through each turn's retries.
    const problem = endpointProblem(options.endpoint);
    if (problem !== null) {
      return Promise.resolve(refusal(problem));
    }
  }
  const otlpOptions = { content: options.content, serviceName: options.serviceName };
  return withPickedTraces(options, { defaultLast: MOST_RECENT_ONLY }, deps, async (found) => {
    const traces = found.picked.map((trace) => trace.source);
    if (options.dryRun) {
      const requests = exportRequests(traces, otlpOptions);
      return { text: JSON.stringify(requests, null, 2), json: requests, exitCode: 0 };
    }
    const outcomes = await exportTraces({
      traces,
      destination: { endpoint: options.endpoint!, headers: options.headers },
      options: otlpOptions,
      deps,
    });
    const lines = [
      logLine(found.log, `${countOf(outcomes.length, "trace")} to ${options.endpoint}`),
    ];
    for (const outcome of outcomes) {
      const sent = `${countOf(outcome.turns, "turn")} sent`;
      lines.push(
        `${outcome.traceId}: ${outcome.problem === undefined ? sent : `${sent}; ${outcome.problem}`}`,
      );
    }
    return {
      text: lines.join("\n"),
      json: { log: found.log.logPath, endpoint: options.endpoint, traces: outcomes },
      exitCode: outcomes.some((outcome) => outcome.problem !== undefined) ? 1 : 0,
    };
  });
}
