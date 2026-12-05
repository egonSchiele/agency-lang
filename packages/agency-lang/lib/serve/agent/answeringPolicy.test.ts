import { describe, expect, it } from "vitest";
import { recommendedAutoApprovePolicy } from "../../runtime/builtinPolicies.js";
import { ANSWERING_EFFECTS, NOT_FOR_ANSWERING, _answeringPolicy } from "./answeringPolicy.js";

// An answering run must stay read-only when `recommended` changes. So every
// effect `recommended` approves has to be sorted into one of the two lists
// by someone who decided which. A new one fails here until it is.
describe("the policy an answering run works under", () => {
  const recommended = Object.keys(recommendedAutoApprovePolicy);

  it("has sorted every effect recommended approves into exactly one list", () => {
    const unsorted = recommended.filter(
      (effect) => !ANSWERING_EFFECTS.includes(effect) && !NOT_FOR_ANSWERING.includes(effect),
    );
    const inBoth = ANSWERING_EFFECTS.filter((effect) => NOT_FOR_ANSWERING.includes(effect));
    expect({ unsorted, inBoth }).toEqual({ unsorted: [], inBoth: [] });
  });

  it("lists only effects recommended approves", () => {
    const unknown = [...ANSWERING_EFFECTS, ...NOT_FOR_ANSWERING].filter(
      (effect) => !recommended.includes(effect),
    );
    expect(unknown).toEqual([]);
  });

  it("keeps recommended's own rules for the effects that read", () => {
    const policy = _answeringPolicy();
    expect(Object.keys(policy).sort()).toEqual([...ANSWERING_EFFECTS].sort());
    for (const effect of ANSWERING_EFFECTS) {
      expect(policy[effect]).toEqual(recommendedAutoApprovePolicy[effect]);
    }
  });

  it.each(["std::write", "std::memory::remember", "std::clipboardCopy", "std::exec"])(
    "has no rule for %s, so it is declined",
    (effect) => {
      expect(_answeringPolicy()[effect]).toBeUndefined();
    },
  );
});
