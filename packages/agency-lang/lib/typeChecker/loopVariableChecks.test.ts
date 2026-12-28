import { describe, expect, it } from "vitest";
import { parseAgency } from "../parser.js";
import { allCodes } from "./castTestUtils.js";
import { loopVariableRefusals } from "./loopVariableChecks.js";

const inMain = (body: string) => `node main() {\n${body}\n}\n`;
const inLoop = (statement: string) =>
  inMain(`  for (n, i in [1, 2]) {\n    ${statement}\n    print(n)\n  }`);

/** The codes the compile path reports. It runs on the parsed tree with the
 *  type checker off, so a guard block is still a `guardBlock`. */
const compilePathCodes = (source: string) => {
  const parsed = parseAgency(source, {}, false);
  if (!parsed.success) throw new Error(parsed.message);
  return loopVariableRefusals(parsed.result.nodes).map((error) => error.code);
};

const loopCodes = (source: string) =>
  allCodes(source).filter((code) => code === "AG4005" || code === "AG4015");

describe("assigning a for loop's variable inside its loop (AG4005)", () => {
  const refused: [string, string][] = [
    ["an assignment", inLoop("n = 5")],
    ["`+=`", inLoop("n += 1")],
    ["`++`", inLoop("n++")],
    ["`++` inside an expression", inLoop("print(n++)")],
    ["the second variable", inLoop("i = 0")],
    ["inside an if that narrows it", inLoop("if (n != null) {\n      n += 1\n    }")],
    ["inside a while", inLoop("while (n < 5) {\n      n += 1\n    }")],
    [
      "inside a block that does not declare the name",
      inLoop("map([1]) as q {\n      n = 5\n      return q\n    }"),
    ],
    [
      "after an inner loop that uses the same name",
      inMain(`  for (n in [1]) {\n    for (n in [2]) {\n      print(n)\n    }\n    n = 5\n  }`),
    ],
    [
      "in a loop inside a block that declares the name outside the loop",
      inMain(
        `  map([1]) as q {\n    let n = 5\n    for (n in [2]) {\n      n = 6\n    }\n    return n\n  }`,
      ),
    ],
    [
      "when the outer variable of the same name is a const",
      inMain(`  const n = 5\n  for (n in [1]) {\n    n = 6\n  }`),
    ],
    [
      "when only a nested block declares the name",
      inLoop(
        "map([1]) as q {\n      map([2]) as r {\n        let n = 7\n        return n\n      }\n      n = 5\n      return q\n    }",
      ),
    ],
  ];

  for (const [where, source] of refused) {
    it(`is refused: ${where}`, () => {
      expect(loopCodes(source)).toEqual(["AG4005"]);
      expect(compilePathCodes(source)).toEqual(["AG4005"]);
    });
  }
});

describe("declaring a for loop's variable again inside its loop (AG4015)", () => {
  const refused: [string, string][] = [
    ["let", inLoop("let n = 1")],
    ["const", inLoop("const n = 1")],
    ["inside an if", inLoop("if (true) {\n      let n = 1\n    }")],
    ["a destructuring pattern", inLoop("const { n } = { n: 5 }")],
    [
      "a name a match arm binds",
      inLoop(
        'match({ kind: "a", n: 5 }) {\n      { kind: "a", n } => print(n)\n      _ => print(i)\n    }',
      ),
    ],
    // The name is still visible after the `parallel` block.
    ["in a parallel arm", inLoop("parallel {\n      let n = 1\n      print(i)\n    }")],
  ];

  for (const [where, source] of refused) {
    it(`is refused: ${where}`, () => {
      expect(loopCodes(source)).toEqual(["AG4015"]);
      expect(compilePathCodes(source)).toEqual(["AG4015"]);
    });
  }
});

describe("writes near a for loop that are allowed", () => {
  const allowed: [string, string][] = [
    ["a field of the item", inMain(`  for (r in [{ v: 1 }]) {\n    r.v = 2\n    r.v += 1\n  }`)],
    ["an index of the item", inMain(`  for (r in [[1]]) {\n    r[0] = 2\n  }`)],
    [
      "a block's own variable",
      inLoop("map([1]) as q {\n      let n = 7\n      n = 8\n      n += 1\n      return n\n    }"),
    ],
    [
      "a block's own variable, written in a nested block",
      inLoop(
        "map([1]) as q {\n      let n = 7\n      map([1]) as r {\n        n = 8\n        return r\n      }\n      return n\n    }",
      ),
    ],
    ["a block's parameter", inLoop("map([1]) as n {\n      n = 8\n      return n\n    }")],
    [
      "a guard block's own variable",
      inLoop("guard(cost: 1.0) {\n      let n = 7\n      n = 8\n    }"),
    ],
    [
      "an inline handler function's own variable",
      inLoop("handle {\n      print(i)\n    } with (e) {\n      let n = 7\n      n = 8\n    }"),
    ],
    [
      "an inline handler function's parameter",
      inLoop("handle {\n      print(i)\n    } with (n) {\n      n = null\n    }"),
    ],
    [
      "an outer variable of the same name, before and after the loop",
      inMain(`  let n = 5\n  n = 6\n  for (n in [1]) {\n    print(n)\n  }\n  n = 7`),
    ],
    [
      "an outer variable of the same name, in the loop's list",
      inMain(`  let n = 5\n  for (n in [n++]) {\n    print(n)\n  }`),
    ],
    ["another variable", inMain(`  let sum = 0\n  for (n in [1]) {\n    sum += n\n  }`)],
  ];

  for (const [what, source] of allowed) {
    it(what, () => {
      expect(loopCodes(source)).toEqual([]);
      expect(compilePathCodes(source)).toEqual([]);
    });
  }
});
