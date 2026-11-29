import { describe, expect, it } from "vitest";
import { _learnableModules, learnableModulesIn } from "./learnableModules.js";

describe("_learnableModules", () => {
  it("reads learnable-tools.md in its order, as module ids", async () => {
    expect((await _learnableModules())[0]).toEqual({
      module: "std::data/finance/fred",
      note: "Read FRED economic series and their metadata. Needs FRED_API_KEY.",
    });
  });

  it("keeps only the list's lines", () => {
    const text = "An opening sentence: not a file.\n\nweather.agency: Look up the weather.\n";
    expect(learnableModulesIn(text)).toEqual([
      { module: "std::weather", note: "Look up the weather." },
    ]);
  });
});
