import { describe, expect, it } from "vitest";

import { otlpSegments, type OtlpOptions, type Segment } from "./segments.js";
import type { OtlpSpan } from "./otlpTypes.js";
import { CONTENT_STRINGS, subAgentEvents, traceOf, twoTurnEvents } from "./testFixtures.js";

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
