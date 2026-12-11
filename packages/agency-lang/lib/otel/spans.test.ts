import { describe, expect, it } from "vitest";

import { otlpSegments, type OtlpOptions, type Segment } from "./segments.js";
import type { OtlpSpan } from "./otlpTypes.js";
import type { EventEnvelope } from "@/logsViewer/types.js";
import {
  CONTENT_STRINGS,
  decisionForkEvents,
  subAgentEvents,
  T0,
  traceOf,
  twoTurnEvents,
} from "./testFixtures.js";

const full: OtlpOptions = { content: "full", serviceName: "test" };

function spansOf(segment: Segment): OtlpSpan[] {
  return segment.request.resourceSpans.flatMap((resource) =>
    resource.scopeSpans.flatMap((scope) => scope.spans),
  );
}

function attribute(span: OtlpSpan, key: string): unknown {
  const found = span.attributes.find((item) => item.key === key);
  return found === undefined ? undefined : Object.values(found.value)[0];
}

function named(spans: OtlpSpan[], prefix: string): OtlpSpan[] {
  return spans.filter((span) => span.name.startsWith(prefix));
}

async function secondTurn(options: OtlpOptions = full): Promise<OtlpSpan[]> {
  return spansOf(otlpSegments(await traceOf(twoTurnEvents()), options)[1]);
}

describe("the spans of a turn", () => {
  it("has one root, and the calls and tools under it", async () => {
    const spans = await secondTurn();
    const roots = spans.filter((span) => span.parentSpanId === undefined);
    expect(roots).toHaveLength(1);
    expect(roots[0].name).toBe("invoke_agent perry");
    expect(roots[0].kind).toBe(1);
    const chats = named(spans, "chat ");
    const tools = named(spans, "execute_tool ");
    expect(chats).toHaveLength(3);
    expect(tools).toHaveLength(1);
    for (const child of [...chats, ...tools]) {
      expect(child.parentSpanId).toBe(roots[0].spanId);
    }
    expect(chats[0].kind).toBe(3);
    expect(tools[0].name).toBe("execute_tool read");
  });

  it("makes one chat span per round of a call, each with its own tokens", async () => {
    const chats = named(await secondTurn(), "chat ");
    expect(chats.map((span) => attribute(span, "gen_ai.usage.input_tokens"))).toEqual([
      "20",
      undefined,
      "30",
    ]);
    expect(attribute(chats[0], "gen_ai.usage.output_tokens")).toBe("5");
    expect(attribute(chats[0], "gen_ai.request.model")).toBe("claude-sonnet-5-5");
    expect(attribute(chats[0], "gen_ai.operation.name")).toBe("chat");
    expect(attribute(chats[0], "gen_ai.provider.name")).toBe("anthropic");
    expect(attribute(chats[0], "gen_ai.system")).toBe("anthropic");
    expect(chats[0].name).toBe("chat claude-sonnet-5-5");
  });

  it("puts a sub-agent's calls under the tool that ran it", async () => {
    const [segment] = otlpSegments(await traceOf(subAgentEvents()), full);
    const spans = spansOf(segment);
    const tool = named(spans, "execute_tool ")[0];
    const root = spans.find((span) => span.parentSpanId === undefined)!;
    const chats = named(spans, "chat ");
    expect(chats).toHaveLength(4);
    expect(chats.filter((span) => span.parentSpanId === tool.spanId)).toHaveLength(2);
    expect(chats.filter((span) => span.parentSpanId === root.spanId)).toHaveLength(2);
  });

  it("records the approval on the tool span", async () => {
    const tool = named(await secondTurn(), "execute_tool ")[0];
    expect(tool.events.map((item) => item.name)).toEqual([
      "agency.approval.asked",
      "agency.approval.decided",
      "agency.approval.resolved",
    ]);
    expect(attribute(tool, "gen_ai.tool.name")).toBe("read");
    expect(attribute(tool, "gen_ai.tool.call.id")).toBe("call_1");
  });

  it("marks a failed call as an error and a cancelled one as cancelled", async () => {
    const failed = named(await secondTurn(), "chat ")[1];
    expect(failed.status).toMatchObject({ code: 2 });
    expect(failed.events.map((item) => item.name)).toEqual(["exception"]);
    const first = spansOf(otlpSegments(await traceOf(twoTurnEvents()), full)[0]);
    const cancelled = named(first, "chat ").find(
      (span) => attribute(span, "agency.thread_id") === "t9",
    )!;
    expect(attribute(cancelled, "agency.cancelled")).toBe(true);
    expect(cancelled.status.code).toBe(0);
  });

  it("gives hex ids that are the same on every translation", async () => {
    const once = await secondTurn();
    const again = await secondTurn();
    for (const span of once) {
      expect(span.traceId).toMatch(/^[0-9a-f]{32}$/);
      expect(span.spanId).toMatch(/^[0-9a-f]{16}$/);
    }
    expect(again.map((span) => span.spanId)).toEqual(once.map((span) => span.spanId));
    expect(new Set(once.map((span) => span.spanId)).size).toBe(once.length);
  });

  it("puts the operation and the conversation on every span", async () => {
    for (const span of await secondTurn()) {
      expect(attribute(span, "gen_ai.operation.name")).toBeTypeOf("string");
      expect(attribute(span, "gen_ai.conversation.id")).toBe("T");
      expect(attribute(span, "session.id")).toBe("T");
    }
  });

  it("sends a call's whole thread, not only what changed, as a JSON string", async () => {
    const last = named(await secondTurn(), "chat ")[2];
    const input = JSON.parse(String(attribute(last, "gen_ai.input.messages")));
    expect(input.map((message: { role: string }) => message.role)).toEqual([
      "user",
      "assistant",
      "user",
      "assistant",
      "tool",
    ]);
    expect(input[0].parts).toEqual([{ type: "text", content: "FIRST-QUESTION-TEXT" }]);
    expect(input[3].parts).toEqual([
      { type: "tool_call", id: "call_1", name: "read", arguments: { path: "notes-file-path.txt" } },
    ]);
    expect(input[4].parts).toEqual([
      { type: "tool_call_response", id: "call_1", response: "NOTE-CONTENT" },
    ]);
    const system = JSON.parse(String(attribute(last, "gen_ai.system_instructions")));
    expect(system).toEqual([{ type: "text", content: "SYSTEM-PROMPT-TEXT" }]);
    const output = JSON.parse(String(attribute(last, "gen_ai.output.messages")));
    expect(output).toEqual([
      {
        role: "assistant",
        parts: [{ type: "text", content: "FINAL-ANSWER-TEXT" }],
        finish_reason: "stop",
      },
    ]);
  });

  it("sends no text when content is none", async () => {
    const segments = otlpSegments(await traceOf(twoTurnEvents()), { ...full, content: "none" });
    const text = JSON.stringify(segments.map((segment) => segment.request));
    for (const content of CONTENT_STRINGS) {
      expect(text).not.toContain(content);
    }
    expect(text).toContain("gen_ai.usage.input_tokens");
  });

  it("describes the program that logged it", async () => {
    const [segment] = otlpSegments(await traceOf(twoTurnEvents()), full);
    const resource = segment.request.resourceSpans[0].resource.attributes;
    expect(resource).toContainEqual({ key: "service.name", value: { stringValue: "test" } });
    expect(resource).toContainEqual({
      key: "telemetry.sdk.name",
      value: { stringValue: "agency-lang" },
    });
  });
});

/** The fixture's events with no `decisionRequest`, as an older log has them. */
function withoutRequests(events: EventEnvelope[]): EventEnvelope[] {
  return events.map((item) => {
    const { decisionRequest: _dropped, ...data } = item.data;
    return { ...item, data: data as EventEnvelope["data"] };
  });
}

/** The fixture with the calls in `spans` failed: each completion becomes an
 *  `llmError` that keeps its request, as a failed batched call logs it. */
function failing(events: EventEnvelope[], spans: string[]): EventEnvelope[] {
  return events.map((item) => {
    if (item.data.type !== "promptCompletion" || !spans.includes(item.span_id ?? "")) {
      return item;
    }
    const data = {
      type: "error",
      timestamp: item.data.timestamp,
      errorType: "llmError",
      message: "JEV-IS-DOWN",
      decisionRequest: item.data.decisionRequest,
    };
    return { ...item, data: data as EventEnvelope["data"] };
  });
}

async function decisionChats(events: EventEnvelope[] = decisionForkEvents(), options = full) {
  return named(spansOf(otlpSegments(await traceOf(events), options)[0]), "chat ");
}

function nanosAt(seconds: number): string {
  return String(BigInt(T0 + seconds * 1000) * 1_000_000n);
}

describe("a batched decision request", () => {
  it("sends the calls of one request as one chat span, with summed tokens and cost", async () => {
    const chats = await decisionChats();
    expect(chats).toHaveLength(2);
    const [request] = chats;
    expect(request.name).toBe("chat jev-1.14");
    expect(request.kind).toBe(3);
    expect(attribute(request, "agency.decision.calls")).toBe("3");
    expect(attribute(request, "gen_ai.usage.input_tokens")).toBe("30");
    expect(attribute(request, "gen_ai.usage.output_tokens")).toBe("3");
    expect(attribute(request, "agency.cost_usd")).toBeCloseTo(33 / 1_000_000);
    expect(attribute(request, "agency.thread_id")).toBeUndefined();
    expect(request.startTimeUnixNano).toBe(nanosAt(0.2));
    expect(request.endTimeUnixNano).toBe(nanosAt(1.5));
    expect(request.status.code).toBe(0);
  });

  it("sends the shared state once, then each question, and each answer in order", async () => {
    const [request] = await decisionChats();
    const input = JSON.parse(String(attribute(request, "gen_ai.input.messages")));
    expect(
      input.map((message: { parts: Array<{ content: string }> }) => message.parts[0].content),
    ).toEqual(["STATE-TEXT", "QUESTION-1-TEXT", "QUESTION-2-TEXT", "QUESTION-3-TEXT"]);
    const output = JSON.parse(String(attribute(request, "gen_ai.output.messages")));
    expect(
      output.map((message: { parts: Array<{ content: string }> }) => message.parts[0].content),
    ).toEqual(["ANSWER-1-TEXT", "ANSWER-2-TEXT", "ANSWER-3-TEXT"]);
  });

  it("gives a request's span the same id on every translation", async () => {
    const [first] = await decisionChats();
    const [again] = await decisionChats();
    expect(again.spanId).toBe(first.spanId);
    expect(first.spanId).toMatch(/^[0-9a-f]{16}$/);
  });

  it("sends a request of one call as the call's own span", async () => {
    const [, single] = await decisionChats();
    expect(attribute(single, "agency.decision.calls")).toBeUndefined();
    expect(attribute(single, "agency.thread_id")).toBe("t4");
    const old = await decisionChats(withoutRequests(decisionForkEvents()));
    expect(single.spanId).toBe(old[3].spanId);
  });

  it("sends one span per call for decision calls logged without a request", async () => {
    const chats = await decisionChats(withoutRequests(decisionForkEvents()));
    expect(chats).toHaveLength(4);
    for (const chat of chats) {
      expect(attribute(chat, "agency.decision.calls")).toBeUndefined();
    }
  });

  it("sends a failed request as one error span", async () => {
    const chats = await decisionChats(failing(decisionForkEvents(), ["D1", "D2", "D3"]));
    expect(chats).toHaveLength(2);
    const [request] = chats;
    expect(attribute(request, "agency.decision.calls")).toBe("3");
    expect(request.status.code).toBe(2);
    // One request failed once: its calls share one error, sent once.
    expect(request.events.filter((note) => note.name === "exception")).toHaveLength(1);
    expect(attribute(request, "gen_ai.usage.input_tokens")).toBeUndefined();
  });

  it("keeps one exception event per distinct error in a request", async () => {
    const events = failing(decisionForkEvents(), ["D1", "D2", "D3"]).map((item) =>
      item.span_id === "D3" && item.data.type === "error"
        ? { ...item, data: { ...item.data, message: "ANSWER-DID-NOT-FIT" } }
        : item,
    );
    const [request] = await decisionChats(events);
    expect(request.events.filter((note) => note.name === "exception")).toHaveLength(2);
  });

  it("sends a partly failed request as one error span with the answered calls' tokens", async () => {
    const chats = await decisionChats(failing(decisionForkEvents(), ["D3"]));
    expect(chats).toHaveLength(2);
    const [request] = chats;
    expect(attribute(request, "agency.decision.calls")).toBe("3");
    expect(request.status.code).toBe(2);
    expect(attribute(request, "gen_ai.usage.input_tokens")).toBe("20");
    expect(request.endTimeUnixNano).toBe(nanosAt(1.5));
  });

  it("sends no state, question or answer text when content is none", async () => {
    const chats = await decisionChats(decisionForkEvents(), { ...full, content: "none" });
    const text = JSON.stringify(chats);
    for (const content of ["STATE-TEXT", "QUESTION-1-TEXT", "ANSWER-1-TEXT", "JEV-IS-DOWN"]) {
      expect(text).not.toContain(content);
    }
    expect(text).toContain("gen_ai.usage.input_tokens");
  });
});
