import { describe, expect, it } from "vitest";
import { _plainBranchNameProblem, _plainRemoteNameProblem } from "./gitNames.js";

describe("_plainBranchNameProblem", () => {
  it.each(["main", "fix/x", "feature/a-b_c.1", "heads/main"])("accepts %s", (name) => {
    expect(_plainBranchNameProblem(name)).toBe("");
  });

  it.each([
    "",
    "HEAD",
    "-x",
    "+x",
    "main:main",
    "a..b",
    "a~1",
    "a^",
    "a?",
    "a*",
    "a[b",
    "a\\b",
    "a b",
    "refs/heads/main",
    "fix/",
    "x.lock",
    "fix$x",
    "a`b",
    "a'b",
    ".hidden",
  ])("refuses %j", (name) => {
    expect(_plainBranchNameProblem(name)).toBe(`\`${name}\` is not a plain branch name`);
  });
});

describe("_plainRemoteNameProblem", () => {
  it.each(["origin", "upstream", "my-fork", "a.b_c"])("accepts %s", (name) => {
    expect(_plainRemoteNameProblem(name)).toBe("");
  });

  it.each(["", ".", "..", "../other", "https://github.com/o/r", "git@github.com:o/r", "-x", "o/r"])(
    "refuses %j",
    (name) => {
      expect(_plainRemoteNameProblem(name)).toBe(`\`${name}\` is not a plain remote name`);
    },
  );
});
