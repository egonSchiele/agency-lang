import { describe, it, expect } from "vitest";
import { typecheckSource } from "./testUtils.js";

// An `expected def` is lowered to an ordinary function whose body holds one
// `interrupt` for each effect its `raises` clause lists. So its effects
// reach a caller the way any function's do.
const messages = (source: string): string[] => typecheckSource(source).map((e) => e.message);
const exceeds = (source: string): boolean => messages(source).some((m) => /exceeds/.test(m));

const openUrl = "expected def openUrl(url: string): string raises <app::open>\n";

describe("the effects of an expected function", () => {
  it("a function that raises nothing cannot call one with an interrupt", () => {
    const source = `${openUrl}def strict(): string raises <> {\n  return openUrl("x")\n}\n`;
    expect(exceeds(source)).toBe(true);
  });

  it("a caller that lists the effect can", () => {
    const source = `${openUrl}def careful(): string raises <app::open> {\n  return openUrl("x")\n}\n`;
    expect(exceeds(source)).toBe(false);
  });

  it("a declaration with no raises clause has no effects", () => {
    const source = `expected def displayImage(path: string): string\ndef strict(): string raises <> {\n  return displayImage("x")\n}\n`;
    expect(exceeds(source)).toBe(false);
  });

  it("the declaration itself passes its own raises check", () => {
    expect(messages(openUrl)).toEqual([]);
  });

  it("a fallback body is checked against the declared return type", () => {
    const source = `expected def displayImage(path: string): string {\n  return 5\n}\n`;
    expect(messages(source).length).toBeGreaterThan(0);
  });
});
