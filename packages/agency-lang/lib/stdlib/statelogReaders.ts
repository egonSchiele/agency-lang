// The std::statelog readers: logTraces, logOutline, logSearch and logRow,
// and logExport. Each is one of the `agency logs` query functions
// (lib/logsQuery/) called on the logs the Agency wrapper named, took the
// real paths of, and got approved under `std::read`: the log, after any
// moved aside before it. logExport's wrapper also asks to send.
import path from "path";

import type { Host } from "../host/host.js";
import { DEFAULT_SERVICE_NAME, logsExport } from "../logsQuery/export.js";
import { logsOutline } from "../logsQuery/outline.js";
import type { ExportOutcome } from "../otel/exportLog.js";
import type { OtlpRequest } from "../otel/otlpTypes.js";
import { sendOtlp, type OtlpDestination } from "../otel/send.js";
import { abortableSleep } from "./abortable.js";
import { logsRow } from "../logsQuery/row.js";
import { logsSearch } from "../logsQuery/search.js";
import type { QueryDeps, QueryResult } from "../logsQuery/shared.js";
import { logsTraces } from "../logsQuery/traces.js";
import { currentRunOrNone } from "../runtime/asyncContext.js";
import { currentHost } from "../runtime/currentHost.js";
import { FIELD_NAMES, type TraceSelectionFlags } from "../runDirectory/traceSelection.js";
import { readTracesFromSources, type ChunkSource } from "../runDirectory/traces.js";

/**
 * The log a reader's `log` argument names. A path is returned as given,
 * for the wrapper to take its real path. An empty string is the log this
 * run writes to, `log.logFile`: a failure when there is none, or when
 * observability is off, since then the file holds only what earlier runs
 * wrote.
 */
export function _logToRead(log: string): string {
  const frame = currentRunOrNone();
  if (log !== "") {
    return log;
  }
  const sink = frame?.ctx.getStatelogSink();
  if (sink?.logFile === undefined || sink.logFile === "") {
    throw new Error("This run has no log file. Pass a log path, or set log.logFile.");
  }
  if (!sink.observability) {
    throw new Error("This run is not writing its log: observability is off. Pass a log path.");
  }
  return sink.logFile;
}

/** One approved log file's bytes, through `fixedRoot` of the directory the
 *  approval named, so a link planted below it is refused
 *  (docs/dev/stdlib/contained-files.md). Its size now bounds the read:
 *  other runs may be appending. */
async function approvedSource(host: Host, logPath: string): Promise<ChunkSource> {
  const root = await host.files.fixedRoot(path.dirname(logPath));
  const name = path.basename(logPath);
  const size = (await host.files.stat(root, name))?.size ?? 0;
  return { chunks: () => host.files.readChunks(root, name), size };
}

/** The deps of a query on approved logs, read as one stream: the logs
 *  moved aside, oldest first, then the log itself, which names the read.
 *  One path is one log, as callers before `olderLogs` pass it. */
function approvedLogDeps(host: Host, logPaths: string | string[]): QueryDeps {
  const paths = typeof logPaths === "string" ? [logPaths] : logPaths;
  return {
    cwd: host.system.cwd(),
    loadLog: async () => {
      const sources = await Promise.all(paths.map((logPath) => approvedSource(host, logPath)));
      const read = await readTracesFromSources(sources);
      return { logPath: paths[paths.length - 1] ?? "", traces: read.traces };
    },
    now: () => host.clock.wallTime(),
    names: FIELD_NAMES,
  };
}

/** A query's result as the library returns it: its JSON and its text. A
 *  refusal throws, so the wrapper's `try` makes it the failure. */
function answerOf(result: QueryResult): Record<string, unknown> {
  if (result.exitCode !== 0) {
    throw new Error(result.text);
  }
  return { ...(result.json as Record<string, unknown>), text: result.text };
}

export async function _logTraces(
  logPaths: string | string[],
  select: TraceSelectionFlags,
  errorsOnly: boolean,
): Promise<Record<string, unknown>> {
  const deps = approvedLogDeps(currentHost(), logPaths);
  return answerOf(await logsTraces({ ...select, json: true, errors: errorsOnly }, deps));
}

export async function _logOutline(
  logPaths: string | string[],
  select: TraceSelectionFlags,
  approvals: boolean,
  admin: boolean,
): Promise<Record<string, unknown>> {
  const deps = approvedLogDeps(currentHost(), logPaths);
  return answerOf(await logsOutline({ ...select, json: true, approvals, admin }, deps));
}

export async function _logSearch(
  logPaths: string | string[],
  pattern: string,
  select: TraceSelectionFlags,
  kinds: string[],
  regex: boolean,
  caseSensitive: boolean,
  limit: number,
  context: number,
): Promise<Record<string, unknown>> {
  const deps = approvedLogDeps(currentHost(), logPaths);
  // In Agency an empty list searches every kind.
  const searched = kinds.length === 0 ? undefined : kinds;
  return answerOf(
    await logsSearch(
      { ...select, pattern, json: true, kinds: searched, regex, caseSensitive, limit, context },
      deps,
    ),
  );
}

/** `agency logs export` on approved logs, after the wrapper asked to send
 *  to `endpoint`. A turn that could not be sent is counted, not thrown, so
 *  the caller sees which; a bad selection throws, as the readers' do.
 *  Requests go through the host's network, as every `fetch` in the stdlib
 *  does, and the run's cancel ends the export at once. */
export async function _logExport(
  logPaths: string | string[],
  endpoint: string,
  headers: Record<string, string>,
  select: TraceSelectionFlags,
  content: boolean,
): Promise<Record<string, unknown>> {
  const host = currentHost();
  const run = currentRunOrNone();
  const signal = run?.ctx.getAbortSignal(run.stack);
  const deps = {
    ...approvedLogDeps(host, logPaths),
    send: (args: { destination: OtlpDestination; request: OtlpRequest }) =>
      sendOtlp({ ...args, fetchFn: host.network.fetch, signal }),
    wait: (ms: number) => abortableSleep(ms, signal),
  };
  const result = await logsExport(
    {
      ...select,
      json: true,
      endpoint,
      headers,
      content: content ? "full" : "none",
      serviceName: DEFAULT_SERVICE_NAME,
      dryRun: false,
    },
    deps,
  );
  const json = result.json as { error?: string; traces?: ExportOutcome[] };
  if (json.error !== undefined || json.traces === undefined) {
    throw new Error(result.text);
  }
  return {
    sent: json.traces.reduce((total, trace) => total + trace.turns, 0),
    refused: json.traces.filter((trace) => trace.problem !== undefined).length,
    traces: json.traces,
    text: result.text,
  };
}

export async function _logRow(
  logPaths: string | string[],
  address: string,
  maxChars: number,
  events: boolean,
): Promise<Record<string, unknown>> {
  const deps = approvedLogDeps(currentHost(), logPaths);
  return answerOf(await logsRow({ address, maxChars, events }, deps));
}
