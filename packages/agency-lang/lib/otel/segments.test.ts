import { describe, expect, it } from "vitest";

import { event } from "@/logsViewer/storyFixture.js";

import { otlpSegments, type OtlpOptions } from "./segments.js";
import type { OtlpSpan } from "./otlpTypes.js";
import { T0, traceOf, twoTurnEvents, without } from "./testFixtures.js";

const options: OtlpOptions = { content: "full", serviceName: "test" };

function spansOf(segment: {
  request: { resourceSpans: { scopeSpans: { spans: OtlpSpan[] }[] }[] };
}) {
  return segment.request.resourceSpans.flatMap((resource) =>
    resource.scopeSpans.flatMap((scope) => scope.spans),
  );
}

function attribute(span: OtlpSpan, key: string): unknown {
  const found = span.attributes.find((item) => item.key === key);
  return found === undefined ? undefined : Object.values(found.value)[0];
}

describe("otlpSegments", () => {
  it("splits a chat into one segment per turn", async () => {
    const segments = otlpSegments(await traceOf(twoTurnEvents()), options);
    expect(segments).toHaveLength(2);
    expect(segments[0]).toMatchObject({ traceId: "T", open: false, superseded: true });
    expect(segments[1]).toMatchObject({ open: false, superseded: false });
  });

  it("starts a turn at the resume before its turnStart, not at the turnStart", async () => {
    const segments = otlpSegments(await traceOf(twoTurnEvents()), options);
    expect(segments[0].lastEventAt).toBe(T0 + 1200);
    expect(segments[1].firstEventAt).toBe(T0 + 60_000);
  });

  it("keeps a turn open while a tool waits at an approval", async () => {
    const events = twoTurnEvents();
    const cut = events.findIndex((item) => item.data.interruptId === "i1");
    const segments = otlpSegments(await traceOf(events.slice(0, cut + 1)), options);
    expect(segments[1]).toMatchObject({ open: true, superseded: false });
  });

  it("sends a crashed call as incomplete once a later turn starts", async () => {
    const events = without(
      twoTurnEvents(),
      (item) => item.data.type === "promptCompletion" && item.span_id === "L1",
    );
    const [first] = otlpSegments(await traceOf(events), options);
    expect(first).toMatchObject({ open: true, superseded: true });
    const chat = spansOf(first).find(
      (span) => span.name.startsWith("chat") && attribute(span, "agency.thread_id") === "t0",
    );
    expect(chat).toBeDefined();
    expect(attribute(chat!, "agency.incomplete")).toBe(true);
    expect(chat!.endTimeUnixNano).toBe(String(BigInt(first.lastEventAt) * 1_000_000n));
  });

  it("makes one segment of a run with no turnStart", async () => {
    const events = [
      event("agentStart", T0, "A", null, {}),
      event("promptStart", T0 + 10, "L", "A", { model: '"m"' }),
      event("promptCompletion", T0 + 20, "L", "A", { messages: [], completion: { output: "x" } }),
      event("agentEnd", T0 + 30, "A", null, {}),
    ];
    const segments = otlpSegments(await traceOf(events), options);
    expect(segments).toHaveLength(1);
    expect(segments[0]).toMatchObject({ firstEventAt: T0, lastEventAt: T0 + 30, open: false });
  });

  it("leaves out segments that ended before `since`", async () => {
    const trace = await traceOf(twoTurnEvents());
    const all = otlpSegments(trace, options);
    const later = otlpSegments(trace, { ...options, since: all[0].lastEventAt + 1 });
    expect(later.map((segment) => segment.key)).toEqual([all[1].key]);
  });

  it("leaves out segments whose keys it is given", async () => {
    const trace = await traceOf(twoTurnEvents());
    const all = otlpSegments(trace, options);
    const rest = otlpSegments(trace, { ...options, skipKeys: [all[0].key] });
    expect(rest.map((segment) => segment.key)).toEqual([all[1].key]);
  });

  it("closes a tool that ended in an error, as a declined approval or bad arguments end one", async () => {
    // Agency logs no `toolCall` for a tool that threw: its own span gets a
    // `toolError` instead.
    const events = [
      event("agentStart", T0, "A", null, {}),
      event("turnStart", T0 + 1, "N", "A", { message: "read it" }),
      event("promptStart", T0 + 2, "L", "N", { model: '"m"' }),
      event("promptCompletion", T0 + 3, "L", "N", { messages: [], completion: { output: "" } }),
      event("toolCallStart", T0 + 4, "T", "L", { toolName: "read", toolCallId: "c1" }),
      event("error", T0 + 5, "T", "L", { errorType: "toolError", message: "read refused" }),
      event("promptStart", T0 + 6, "L", "N", { model: '"m"' }),
      event("promptCompletion", T0 + 7, "L", "N", { messages: [], completion: { output: "ok" } }),
    ];
    const [segment] = otlpSegments(await traceOf(events), options);
    expect(segment.open).toBe(false);
    const tool = spansOf(segment).find((span) => span.name === "execute_tool read")!;
    expect(tool.status.code).toBe(2);
    expect(tool.endTimeUnixNano).toBe(String(BigInt(T0 + 5) * 1_000_000n));
    expect(attribute(tool, "agency.incomplete")).toBeUndefined();
  });
});
