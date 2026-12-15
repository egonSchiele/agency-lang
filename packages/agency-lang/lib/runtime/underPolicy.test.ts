import { describe, it, expect, afterEach } from "vitest";
import { getSubprocessRunInfo, setSubprocessRunInfo } from "./subprocessRunInfo.js";
import { RuntimeContext } from "./state/context.js";
import { StateStack } from "./state/stateStack.js";
import { inFrameOf } from "./__tests__/testHelpers.js";
import type { Policy } from "./policy.js";
import { isUnderPolicy, noteCliPolicyHandler } from "./underPolicy.js";

/** What a new run says, after `before` has run in it. */
async function answerIn(
  policy: Policy | null,
  before: (run: Parameters<typeof isUnderPolicy>[0]) => void = () => {},
): Promise<boolean> {
  const ctx = new RuntimeContext({
    statelogConfig: { host: "", apiKey: "", projectId: "", debugMode: false },
    smoltalkDefaults: {},
    dirname: process.cwd(),
  });
  ctx.runPolicy = policy;
  return inFrameOf(ctx, new StateStack(), (run) => {
    before(run);
    return isUnderPolicy(run);
  });
}

describe("isUnderPolicy", () => {
  const original = getSubprocessRunInfo();
  afterEach(() => setSubprocessRunInfo(original));

  it("is false for a run with no policy, in a child process too", async () => {
    expect(await answerIn(null)).toBe(false);
    expect(await answerIn({})).toBe(false);
    setSubprocessRunInfo({ depth: 1 });
    expect(await answerIn(null)).toBe(false);
  });

  it("is true for a run given a policy, and for a child whose parent is under one", async () => {
    expect(await answerIn({ "std::read": [{ action: "approve" }] })).toBe(true);
    setSubprocessRunInfo({ depth: 1, underPolicy: true });
    expect(await answerIn(null)).toBe(true);
  });

  it("is true for a run that builds a cliPolicyHandler, and not for the next run", async () => {
    expect(await answerIn(null, noteCliPolicyHandler)).toBe(true);
    expect(await answerIn(null)).toBe(false);
  });
});
