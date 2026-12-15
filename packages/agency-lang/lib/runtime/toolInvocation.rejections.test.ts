import { describe, expect, it } from "vitest";
import {
  MAX_TOOL_REJECTIONS,
  REJECTION_REMOVAL_SUFFIX,
  REJECTION_SUFFIX,
  rejectionReply,
  removedByRejections,
} from "./toolInvocation.js";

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

describe("rejectionReply", () => {
  it("tells the model not to retry while an identical retry is refused", () => {
    expect(rejectionReply("no", { removed: false, refusesRepeats: true })).toBe(
      `Tool call rejected: no\n${REJECTION_SUFFIX}`,
    );
  });

  it("is the reason alone when a retry is let through", () => {
    // "The call will not be executed" would be false with
    // `refuseRejectedRepeats` off.
    expect(rejectionReply("not yet", { removed: false, refusesRepeats: false })).toBe(
      "Tool call rejected: not yet",
    );
  });

  it("says the tool is gone once it is removed, whatever the option", () => {
    for (const refusesRepeats of [true, false]) {
      expect(rejectionReply("no", { removed: true, refusesRepeats })).toBe(
        `Tool call rejected: no\n${REJECTION_REMOVAL_SUFFIX}`,
      );
    }
  });
});
