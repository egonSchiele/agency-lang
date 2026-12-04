import { describe, expect, it } from "vitest";
import { _jqProblem } from "./jqCheck.js";

describe("_jqProblem", () => {
  it("passes fields, pipes, builtins, formats and object keys", () => {
    for (const expression of [
      ".title",
      ".files[].path",
      '.[] | select(.state == "OPEN") | .number',
      "[.reviews[] | {author: .author.login, state}] | length",
      'map(.name) | join(", ")',
      ".statusCheckRollup[] | [.name, .conclusion] | @tsv",
      "reduce .[] as $x (0; . + $x.additions)",
      'if .isDraft then "draft" else .state end',
      '.body | test("env")',
      "{env}",
      ".env",
      "1e3 + .count",
    ]) {
      expect(_jqProblem(expression), expression).toBe("");
    }
  });

  it("refuses anything that can read the environment or is not on the list", () => {
    expect(_jqProblem("env.HOME")).toBe("`env` is not a jq builtin with a rule");
    expect(_jqProblem(".x | env")).toBe("`env` is not a jq builtin with a rule");
    expect(_jqProblem("{a: env}")).toBe("`env` is not a jq builtin with a rule");
    expect(_jqProblem("[env]")).toBe("`env` is not a jq builtin with a rule");
    expect(_jqProblem("$ENV.HOME")).toBe("`$ENV` reads outside the data");
    expect(_jqProblem("$__loc__")).toBe("`$__loc__` reads outside the data");
    expect(_jqProblem("input_filename")).toBe("`input_filename` is not a jq builtin with a rule");
    expect(_jqProblem('include "x"; .')).toBe("`include` is not a jq builtin with a rule");
    expect(_jqProblem("def f: env; f")).toBe("`def` is not a jq builtin with a rule");
    expect(_jqProblem("@evil")).toBe("`@evil` is not a jq format with a rule");
  });

  it("refuses what it can't read with certainty", () => {
    expect(_jqProblem('"\\(env.HOME)"')).toBe(
      "a --jq expression with string interpolation has no rule",
    );
    expect(_jqProblem(". # env")).toBe("a --jq expression with a `#` (a comment) has no rule");
    expect(_jqProblem('"open')).toBe("a --jq expression with an unclosed string has no rule");
  });
});
