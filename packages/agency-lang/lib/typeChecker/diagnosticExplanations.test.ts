import { describe, it, expect } from "vitest";
import { DIAGNOSTICS, type DiagnosticName } from "./diagnostics.js";
import { DIAGNOSTIC_EXPLANATIONS } from "./diagnosticExplanations.js";
import { parseAgency } from "../parser.js";

const names = Object.keys(DIAGNOSTICS) as DiagnosticName[];

describe("diagnostic explanations", () => {
  it("has one entry per diagnostic (exhaustive)", () => {
    // The Record type guarantees this at compile time; this pins it at
    // runtime and guards against an accidental `as any` cast.
    for (const name of names) {
      expect(DIAGNOSTIC_EXPLANATIONS[name], `missing explanation: ${name}`).toBeTruthy();
    }
    expect(Object.keys(DIAGNOSTIC_EXPLANATIONS).sort()).toEqual([...names].sort());
  });

  it("every explanation is substantial (no stubs)", () => {
    for (const name of names) {
      expect(DIAGNOSTIC_EXPLANATIONS[name].trim().length, name).toBeGreaterThanOrEqual(100);
    }
  });

  it("every decorator shown in an explanation says decorator def", () => {
    // A def whose parameters end in the call record and a block is a
    // decorator only with the keyword; an example without it fails AG6044.
    // AG6045 is the one explanation whose example leaves the keyword off on
    // purpose: it shows the def the diagnostic is about.
    const decoratorDef = /(?<!decorator )def \w+\([^)]*\bcall\b[^)]*\bblock\b/g;
    for (const name of names) {
      if (name === "decoratorMissingKeyword") continue;
      const stale = DIAGNOSTIC_EXPLANATIONS[name].match(decoratorDef) ?? [];
      expect(stale, name).toEqual([]);
    }
  });

  it("no explanation leaks a TS interpolation", () => {
    // An Agency code sample may interpolate, so fenced code is left out.
    for (const name of names) {
      const prose = DIAGNOSTIC_EXPLANATIONS[name].replace(/```[\s\S]*?```/g, "");
      expect(prose, name).not.toContain("${");
    }
  });

  it("no unrendered {placeholder} outside a code span", () => {
    // Reuse the registry's brace rule: strip fenced/inline code, then any
    // remaining {word} is an accidental raw-template quote.
    for (const name of names) {
      const withoutCode = DIAGNOSTIC_EXPLANATIONS[name]
        .replace(/```[\s\S]*?```/g, "")
        .replace(/`[^`]*`/g, "");
      const withoutEscapes = withoutCode.replace(/\{\{|\}\}/g, "");
      expect(withoutEscapes.replace(/\{\w+\}/g, ""), name).not.toMatch(/[{}]/);
    }
  });

  it("every ```agency fenced snippet parses", () => {
    for (const name of names) {
      const blocks = extractAgencyBlocks(DIAGNOSTIC_EXPLANATIONS[name]);
      for (const block of blocks) {
        expect(() => parseAgency(block), `${name} snippet failed to parse`).not.toThrow();
      }
    }
  });
});

function extractAgencyBlocks(md: string): string[] {
  const out: string[] = [];
  const re = /```agency\n([\s\S]*?)```/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(md)) !== null) out.push(m[1]);
  return out;
}
