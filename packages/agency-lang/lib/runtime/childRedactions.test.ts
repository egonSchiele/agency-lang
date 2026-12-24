import { describe, it, expect } from "vitest";
import { argRedactions, redactionMarks } from "./childRedactions.js";
import { GlobalStore } from "./state/globalStore.js";

/** What the child marks, given what the parent marked: the arguments cross
 *  as JSON, so the child holds copies. */
function marksInChild(args: Record<string, unknown>, parent: GlobalStore) {
  const sent = JSON.parse(JSON.stringify({ args, redactions: argRedactions(args, parent) }));
  return { args: sent.args, marks: redactionMarks(sent.args, sent.redactions) };
}

describe("redact() marks on a child's arguments", () => {
  it("sends nothing when nothing is marked", () => {
    const parent = GlobalStore.withTokenStats();
    expect(argRedactions({ token: "abc" }, parent)).toEqual([]);
    expect(argRedactions({ token: "abc" }, undefined)).toEqual([]);
  });

  it("sends only marks on values the child is given", () => {
    const parent = GlobalStore.withTokenStats();
    parent.markRedacted("token-abc");
    parent.markRedacted("not-passed");
    expect(marksInChild({ token: "token-abc" }, parent).marks).toEqual([
      { value: "token-abc", label: "[REDACTED]" },
    ]);
  });

  it("finds a marked string inside a longer one, and keeps its label", () => {
    const parent = GlobalStore.withTokenStats();
    parent.markRedacted("token-abc", "[TOKEN]");
    const { marks } = marksInChild({ notes: ["use token-abc here"] }, parent);
    expect(marks).toEqual([{ value: "token-abc", label: "[TOKEN]" }]);
  });

  it("marks the child's own copy of an object", () => {
    const parent = GlobalStore.withTokenStats();
    const account = { number: 7 };
    parent.markRedacted(account);
    const { args, marks } = marksInChild({ list: [{ account }] }, parent);
    expect(marks).toHaveLength(1);
    expect(marks[0].value).toBe(args.list[0].account);
  });

  it("sends a marked number", () => {
    const parent = GlobalStore.withTokenStats();
    parent.markRedacted(1234);
    expect(marksInChild({ pin: 1234 }, parent).marks).toEqual([
      { value: 1234, label: "[REDACTED]" },
    ]);
  });
});
