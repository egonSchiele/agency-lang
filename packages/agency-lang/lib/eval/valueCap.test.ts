import { describe, expect, it } from "vitest";

import { jsonBytes, keepEnd } from "./valueCap.js";

describe("keepEnd", () => {
  it("returns a text that fits as it is", () => {
    expect(keepEnd("short", 100)).toBe("short");
  });

  it("keeps the end within the limit, counted as JSON, and says how much is gone", () => {
    // Each quote and newline takes two bytes of JSON, so a cut that counted
    // characters would be over the limit.
    const source = `${'"line"\n'.repeat(100)}ANSWER`;
    const kept = keepEnd(source, 200);

    expect(jsonBytes(kept)).toBeLessThanOrEqual(200);
    expect(kept.endsWith("ANSWER")).toBe(true);
    const [, dropped, rest] = /^\[(\d+) bytes of earlier output dropped\]…([^]*)$/.exec(kept) ?? [];
    expect(Number(dropped) + rest.length).toBe(source.length);
  });

  it("counts what the caller had already dropped", () => {
    expect(keepEnd("tail", 100, 50)).toBe("[50 bytes of earlier output dropped]…tail");
  });

  it("does not split a character", () => {
    expect(keepEnd("🙂".repeat(100), 100)).not.toContain("\uFFFD");
  });
});
