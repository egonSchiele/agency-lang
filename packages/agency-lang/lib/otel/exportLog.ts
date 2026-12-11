// Sends whole traces' turns to a backend, once, waiting out a busy one: what
// `agency logs export` and `std::statelog`'s `logExport` do. A host that
// sends as a log grows (Perry) calls `otlpSegments` and `sendOtlp` itself.
import type { Trace } from "@/runDirectory/traces.js";

import { segmentsOf, type OtlpOptions } from "./segments.js";
import { splitRequest, type OtlpDestination, type SendOutcome } from "./send.js";
import type { OtlpRequest } from "./otlpTypes.js";

/** The most bytes one request's protobuf encoding may have. */
export const MAX_REQUEST_BYTES = 4 * 1024 * 1024;
/** How many times a busy backend is tried again before a turn is given up. */
export const MAX_RETRIES = 3;
/** The longest one wait before a retry. */
export const MAX_RETRY_WAIT_MS = 60_000;

export type ExportDeps = {
  send(args: { destination: OtlpDestination; request: OtlpRequest }): Promise<SendOutcome>;
  wait(ms: number): Promise<void>;
};

/** What became of one trace: how many of its turns were sent, and why the
 *  rest were not. */
export type ExportOutcome = { traceId: string; turns: number; problem?: string };

/** What a failed turn means for the rest. A refusal, or a backend still busy
 *  after its retries, stops the export: the next request would most likely
 *  get the same, and each trace would wait through the same retries. A turn
 *  the backend can't take is skipped. */
type Then = "stopExport" | "nextTurn";

type Delivery = { kind: "sent" } | { kind: "failed"; reason: string; then: Then };

async function deliver(
  request: OtlpRequest,
  destination: OtlpDestination,
  deps: ExportDeps,
): Promise<Delivery> {
  for (let attempt = 0; ; attempt++) {
    const outcome = await deps.send({ destination, request });
    switch (outcome.kind) {
      case "sent":
        return { kind: "sent" };
      case "refused":
        return { kind: "failed", reason: `refused: ${outcome.reason}`, then: "stopExport" };
      case "rejected":
        return { kind: "failed", reason: `not taken: ${outcome.reason}`, then: "nextTurn" };
      case "retry":
        if (attempt >= MAX_RETRIES) {
          return { kind: "failed", reason: `gave up: ${outcome.reason}`, then: "stopExport" };
        }
        await deps.wait(Math.min(outcome.afterMs, MAX_RETRY_WAIT_MS));
    }
  }
}

/** Sends every turn of each trace, open ones included, in order. */
export async function exportTraces(args: {
  traces: readonly Trace[];
  destination: OtlpDestination;
  options: OtlpOptions;
  deps: ExportDeps;
}): Promise<ExportOutcome[]> {
  const outcomes: ExportOutcome[] = [];
  let stopped = false;
  for (const trace of args.traces) {
    if (stopped) {
      outcomes.push({
        traceId: trace.traceId,
        turns: 0,
        problem: "not sent: the backend refused or stayed busy on an earlier request",
      });
      continue;
    }
    const outcome: ExportOutcome = { traceId: trace.traceId, turns: 0 };
    for (const segment of segmentsOf(trace, args.options)) {
      const parts = splitRequest(segment.request, MAX_REQUEST_BYTES);
      let delivery: Delivery = { kind: "sent" };
      for (const part of parts) {
        delivery = await deliver(part, args.destination, args.deps);
        if (delivery.kind === "failed") {
          break;
        }
      }
      if (delivery.kind === "failed") {
        outcome.problem = delivery.reason;
        stopped = delivery.then === "stopExport";
        if (delivery.then === "nextTurn") {
          continue;
        }
        break;
      }
      outcome.turns++;
    }
    outcomes.push(outcome);
  }
  return outcomes;
}

/** Every turn of each trace as its request, for a dry run. */
export function exportRequests(traces: readonly Trace[], options: OtlpOptions): OtlpRequest[] {
  return traces.flatMap((trace) => segmentsOf(trace, options).map((segment) => segment.request));
}
