// A statelog trace split into turns, each one OTLP trace. See
// docs/dev/hosting/otel-export.md for why a turn and not the whole trace,
// and for when a turn counts as finished.
import { openedOf, type LogTrace } from "@/logsRead/read.js";
import type { EventEnvelope } from "@/logsViewer/types.js";
import type { Trace } from "@/runDirectory/traces.js";
import { VERSION } from "@/stdlib/version.js";
import { timestampMs } from "@/statelog/wireAccessors.js";

import { otlpTraceId, rowIdOf } from "./ids.js";
import { hasOpenWork, pairTurn, spanParentsOf, type KeyedEvent } from "./pairing.js";
import { turnSpans, type OtlpContent } from "./spans.js";
import type { OtlpKeyValue, OtlpRequest } from "./otlpTypes.js";

export type { OtlpContent } from "./spans.js";

export type OtlpOptions = {
  content: OtlpContent;
  serviceName: string;
  /** Leave out a segment whose last event is before this time, without
   *  building its request. Milliseconds since the epoch. */
  since?: number;
  /** Leave out the segments with these keys, without building their
   *  requests. */
  skipKeys?: string[];
};

/** One turn of a statelog trace, as one OTLP trace. */
export type Segment = {
  /** The row id of the segment's first event. */
  key: string;
  /** The statelog trace id. */
  traceId: string;
  /** A call or tool started and has not ended. */
  open: boolean;
  /** A later turn exists in the same statelog trace. */
  superseded: boolean;
  firstEventAt: number;
  lastEventAt: number;
  request: OtlpRequest;
};

/** Where each turn starts: at its `turnStart`, or earlier at the last
 *  `agentStart` since the turn before. A host that pauses a run between
 *  turns resumes it with an `agentStart` and does work of the new turn
 *  (a router's calls, say) before logging `turnStart`. */
function turnStartIndexes(events: readonly EventEnvelope[]): number[] {
  const starts: number[] = [];
  let resumedAt = -1;
  for (const [index, event] of events.entries()) {
    if (event.data.type === "agentStart") {
      resumedAt = index;
    } else if (event.data.type === "turnStart") {
      starts.push(resumedAt >= 0 ? resumedAt : index);
      resumedAt = -1;
    }
  }
  return starts;
}

/** The index ranges of the turns, each `[from, to)`. The events before the
 *  first turn are a range of their own. */
function turnRanges(events: readonly EventEnvelope[]): [number, number][] {
  const bounds = [0, ...turnStartIndexes(events), events.length];
  const ranges: [number, number][] = [];
  for (let index = 0; index + 1 < bounds.length; index++) {
    if (bounds[index] < bounds[index + 1]) {
      ranges.push([bounds[index], bounds[index + 1]]);
    }
  }
  return ranges;
}

function agentNameOf(events: readonly EventEnvelope[]): string {
  let name = "agent";
  for (const event of events) {
    if (
      event.data.type === "agentName" &&
      typeof event.data.name === "string" &&
      event.data.name !== ""
    ) {
      name = event.data.name;
    }
  }
  return name;
}

function resourceAttributes(serviceName: string): OtlpKeyValue[] {
  return [
    { key: "service.name", value: { stringValue: serviceName } },
    { key: "telemetry.sdk.name", value: { stringValue: "agency-lang" } },
    { key: "telemetry.sdk.version", value: { stringValue: VERSION } },
  ];
}

/**
 * A statelog trace's turns, oldest first, each as an OTLP request. A turn
 * with no model call and no tool call is left out: it has nothing to show.
 */
export function otlpSegments(trace: LogTrace, options: OtlpOptions): Segment[] {
  return segmentsOf(openedOf(trace).source, options);
}

/** `otlpSegments` for a trace as the readers inside agency-lang hold it. */
export function segmentsOf(source: Trace, options: OtlpOptions): Segment[] {
  const events = source.events;
  const parents = spanParentsOf(events);
  const agentName = agentNameOf(events);
  const skip: Record<string, true> = Object.create(null);
  for (const key of options.skipKeys ?? []) {
    skip[key] = true;
  }
  const ranges = turnRanges(events);
  const segments: Segment[] = [];
  for (const [position, [from, to]] of ranges.entries()) {
    // Only the first line is hashed before the checks: a host asks with
    // every turn it sent in `skipKeys`, and asks often.
    const key = rowIdOf(source.lines[from] ?? "");
    const lastEventAt = timestampMs(events[to - 1]);
    if (skip[key] === true || (options.since !== undefined && lastEventAt < options.since)) {
      continue;
    }
    const keyed: KeyedEvent[] = events.slice(from, to).map((event, offset) => ({
      event,
      rowId: offset === 0 ? key : rowIdOf(source.lines[from + offset] ?? ""),
    }));
    const paired = pairTurn(keyed, parents);
    if (paired.calls.length === 0 && paired.tools.length === 0) {
      continue;
    }
    const spans = turnSpans({
      events: keyed,
      paired,
      context: {
        statelogTraceId: source.traceId,
        segmentKey: key,
        otlpTraceId: otlpTraceId(source.traceId, key),
        agentName,
        content: options.content,
        lastEventAt,
        parents,
      },
    });
    segments.push({
      key,
      traceId: source.traceId,
      open: hasOpenWork(paired),
      superseded: position < ranges.length - 1,
      firstEventAt: timestampMs(keyed[0].event),
      lastEventAt,
      request: {
        resourceSpans: [
          {
            resource: { attributes: resourceAttributes(options.serviceName) },
            scopeSpans: [{ scope: { name: "agency-lang/statelog", version: VERSION }, spans }],
          },
        ],
      },
    });
  }
  return segments;
}
