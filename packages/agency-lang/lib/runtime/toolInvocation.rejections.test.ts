import { describe, expect, it } from "vitest";
import { MAX_TOOL_REJECTIONS, removedByRejections } from "./toolInvocation.js";

describe("removedByRejections", () => {
  it("removes a tool once its rejections in a row reach the limit", () => {
    expect(removedByRejections(MAX_TOOL_REJECTIONS - 1, MAX_TOOL_REJECTIONS)).toBe(false);
    expect(removedByRejections(MAX_TOOL_REJECTIONS, MAX_TOOL_REJECTIONS)).toBe(true);
    expect(removedByRejections(2, 2)).toBe(true);
    expect(removedByRejections(6, 8)).toBe(false);
  });

  it("never removes a tool when the limit is 0", () => {
    // Without the `limit > 0` check, 0 would remove a tool at its first
    // rejection: the opposite of what the option's docs promise.
    expect(removedByRejections(1, 0)).toBe(false);
    expect(removedByRejections(5, 0)).toBe(false);
    expect(removedByRejections(1000, 0)).toBe(false);
  });

  it("keeps five as the default", () => {
    expect(MAX_TOOL_REJECTIONS).toBe(5);
  });
});
