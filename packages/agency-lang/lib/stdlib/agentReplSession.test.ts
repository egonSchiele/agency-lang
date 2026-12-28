import { describe, expect, it } from "vitest";
import { makeCheckpoint } from "../runtime/checkpointTestHelpers.js";
import { _checkpointFitsThisCode } from "./agentReplSession.js";

describe("_checkpointFitsThisCode", () => {
  it("accepts a session saved in this version's format", () => {
    expect(_checkpointFitsThisCode(makeCheckpoint({ note: "text" }).toJSON())).toBe(true);
  });

  // `agency agent --resume` then says that the session can't be continued.
  it.each([undefined, 1])("refuses a session saved in format %s", (format) => {
    const saved = { ...makeCheckpoint({ note: "text" }).toJSON(), format };
    expect(_checkpointFitsThisCode(saved)).toBe(false);
  });
});
