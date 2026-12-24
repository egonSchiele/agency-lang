import { describe, it, expect } from "vitest";
import { failedPart } from "./failedPart.js";
import { failure } from "./result.js";

describe("failedPart", () => {
  it("finds a rejected attachment among a message's parts", () => {
    const rejected = failure("not approved");
    expect(failedPart(["Summarize this", rejected])).toBe(rejected);
  });

  it("passes a message with no failure in it", () => {
    expect(failedPart("hello")).toBeNull();
    expect(failedPart(["hello", { type: "image", source: { kind: "path" } }])).toBeNull();
  });
});
