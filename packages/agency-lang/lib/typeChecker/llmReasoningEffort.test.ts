import { describe, it, expect } from "vitest";
import { typecheckSource } from "./testUtils.js";

const program = (effort: string) => `node main() {
  const reply: string = llm("hi", { reasoningEffort: "${effort}" })
  return reply
}
`;

describe("llm() reasoningEffort option", () => {
  it.each(["none", "minimal", "low", "medium", "high", "xhigh", "max"])("accepts %s", (effort) => {
    expect(typecheckSource(program(effort))).toEqual([]);
  });

  it("refuses a level that does not exist", () => {
    const messages = typecheckSource(program("extreme")).map((error) => error.message);
    expect(messages.join("\n")).toContain("extreme");
  });
});
