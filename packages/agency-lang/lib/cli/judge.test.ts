import { expect, it, vi } from "vitest";

const { mockCompile } = vi.hoisted(() => ({ mockCompile: vi.fn() }));
vi.mock("@/compiler/defaultSession.js", () => ({ compile: mockCompile }));

import { executeJudgeAsync } from "./util.js";

// Runs that use the test LLM client skip `llmJudge` cases, so no CLI test
// reaches this compile. A progress line on stdout would break `--json`.
it("the judge compiles without a progress line", async () => {
  mockCompile.mockImplementation(() => {
    throw new Error("stop before the judge runs");
  });
  await expect(
    executeJudgeAsync("unused", { actualOutput: "a", expectedOutput: "b", judgePrompt: "c" }),
  ).rejects.toThrow("stop before the judge runs");
  expect(mockCompile).toHaveBeenCalledWith(
    {},
    expect.stringContaining("judge.agency"),
    undefined,
    expect.objectContaining({ quiet: true }),
  );
});
