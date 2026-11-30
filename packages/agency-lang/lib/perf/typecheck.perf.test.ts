import { describe, it, expect } from "vitest";
import { parseAgency } from "../parser.js";
import { buildCompilationUnit } from "../compilationUnit.js";
import { typeCheck } from "../typeChecker/index.js";
import { deepNesting, manyFunctions, manyMatchArms } from "./fixtures.js";
import { growthFactor, expectPerf, GROWTH_BOUND } from "./harness.js";

// manyFunctions (n independent functions) is a LINEAR typecheck baseline, so
// this guards against a regression that makes typecheck super-linear. Note: the
// wideUnion fixture is deliberately NOT used here — the checker is already
// ~O(n^2) in union width (see the PR description), which makes it a poor
// regression fixture (a test already reading ~8 can't detect getting worse).
function buildFor(fixture: (n: number) => string) {
  return (n: number) => {
    const p = parseAgency(fixture(n), {}, false);
    if (!p.success) throw new Error("fixture did not parse");
    const prog = p.result;
    // typeCheck mutates program.nodes (desugarGuardsInBody), so each timed
    // call gets a fresh clone to measure cold work, not a warm re-run. (For
    // this fixture the desugar is a no-op, but the clone stops that from
    // being a silent correctness dependency on the fixture.)
    return () => {
      const c = structuredClone(prog);
      return typeCheck(c, {}, buildCompilationUnit(c));
    };
  };
}

describe("typecheck scaling", () => {
  it("scales linearly in file size", () => {
    const parsed = parseAgency(manyFunctions(4000), {}, false);
    if (!parsed.success) throw new Error("fixture did not parse");
    const program = parsed.result;
    expect(typeCheck(program, {}, buildCompilationUnit(program)).scopes.length).toBeGreaterThan(0);

    expectPerf(
      "typecheck:manyFunctions",
      growthFactor(buildFor(manyFunctions), 500, 4000),
      GROWTH_BOUND,
    );
  });

  // Small depths, as in compile.perf.test.ts (see DEPTH_SMALL there): the
  // checker is already about quadratic in depth from ~50 levels, so this
  // catches an exponential pass, not a quadratic one.
  for (const [name, fixture] of [
    ["manyMatchArms", manyMatchArms],
    ["deepNesting", deepNesting],
  ] as const) {
    it(`does not go exponential in nesting depth (${name})`, () => {
      expectPerf(`typecheck:${name}`, growthFactor(buildFor(fixture), 6, 12), GROWTH_BOUND);
    });
  }
});
