import { describe, it, expect } from "vitest";
import { applyRequestRules, anyPart, type RequestRules, type Reshape } from "./requestRules.js";

const rules: RequestRules = {
  routes: [{ method: "POST", path: "/chat" }],
  parts: { text: anyPart, rejected: () => "Rejected by part check." },
  moved: [
    { from: "old", to: "new" },
    { from: "settings.enabled", to: "enabled" },
  ],
  refused: ["settings", "limit"],
};
const apply = (body: Record<string, unknown>, path = "/chat") =>
  applyRequestRules(rules, { method: "POST", path, body });

describe("request rules", () => {
  it("accepts an allowed route without messages", () => {
    expect(apply({ model: "a" })).toEqual({ body: { model: "a" } });
  });
  it("refuses another route", () => {
    expect(apply({}, "/other")).toMatchObject({ refusal: { status: 404 } });
  });
  it("accepts a listed part", () => {
    const body = { messages: [{ content: [{ type: "text", text: "hello" }] }] };
    expect(apply(body)).toEqual({ body });
  });
  it.each(["unknown", "rejected"])("refuses part %s", (type) => {
    expect(apply({ messages: [{ content: [{ type }] }] })).toMatchObject({
      refusal: { status: 400 },
    });
  });
  it("moves a top-level field", () => {
    expect(apply({ old: 0 })).toEqual({ body: { new: 0 } });
  });
  it("moves a nested field without mutating the original", () => {
    const body = { settings: { enabled: false } };
    expect(apply(body)).toEqual({ body: { enabled: false } });
    expect(body).toEqual({ settings: { enabled: false } });
  });
  it("refuses remaining nested fields", () => {
    expect(apply({ settings: { enabled: true, unknown: 1 } })).toMatchObject({
      refusal: { status: 400 },
    });
  });
  it("refuses an unsupported field even when false", () => {
    expect(apply({ limit: false })).toMatchObject({ refusal: { status: 400 } });
  });
  it("refuses conflicting aliases", () => {
    expect(apply({ old: 1, new: 2 })).toMatchObject({ refusal: { status: 400 } });
  });
  it.each([42, {}, [null], [{ content: {} }], [{ content: [null] }]])(
    "refuses malformed messages %j",
    (messages) => {
      expect(apply({ messages })).toMatchObject({ refusal: { status: 400 } });
    },
  );
});

describe("reshape steps", () => {
  const withSteps = (reshape: Reshape[]): RequestRules => ({ ...rules, reshape });
  const run = (steps: Reshape[], body: Record<string, unknown>) =>
    applyRequestRules(withSteps(steps), { method: "POST", path: "/chat", body });
  const addOne: Reshape = (body) => ({ body: { ...body, count: Number(body.count ?? 0) + 1 } });
  const refuse: Reshape = () => ({ refusal: { status: 400, message: "No." } });

  it("run after the drops and moves, and see the moved field", () => {
    const seen: Record<string, unknown>[] = [];
    const record: Reshape = (body) => {
      seen.push(body);
      return { body };
    };
    expect(run([record], { old: 1 })).toEqual({ body: { new: 1 } });
    expect(seen).toEqual([{ new: 1 }]);
  });
  it("run in order, each on the body the one before it returned", () => {
    expect(run([addOne, addOne], {})).toEqual({ body: { count: 2 } });
  });
  it("stop at the first refusal", () => {
    const seen: Record<string, unknown>[] = [];
    const record: Reshape = (body) => {
      seen.push(body);
      return { body };
    };
    expect(run([addOne, refuse, record], {})).toEqual({
      refusal: { status: 400, message: "No." },
    });
    expect(seen).toEqual([]);
  });
  it("do not run on a request the other rules refuse", () => {
    const seen: Record<string, unknown>[] = [];
    const record: Reshape = (body) => {
      seen.push(body);
      return { body };
    };
    expect(run([record], { limit: 1 })).toMatchObject({ refusal: { status: 400 } });
    expect(seen).toEqual([]);
  });
  it("change nothing when there are none", () => {
    expect(run([], { old: 0 })).toEqual(apply({ old: 0 }));
  });
});
