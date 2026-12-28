import { describe, it, expect } from "vitest";
import { formatSource } from "@/formatter.js";
import { generateAgency } from "@/backends/agencyGenerator.js";
import { parseAgency } from "@/parser.js";
import type { AgencyNode, AgencyProgram, HandleBlock } from "@/types.js";

function inMain(body: string): string {
  return `node main() {\n${body}\n}\n`;
}

/** Parse, let `edit` change the first `handle` block of `main`, and print. */
function printedAfter(body: string, edit: (block: HandleBlock) => void): string {
  const parsed = parseAgency(inMain(body), {}, false);
  if (!parsed.success) throw new Error(parsed.message);
  const program = parsed.result as AgencyProgram;
  const main = program.nodes.find((node) => node.type === "graphNode") as { body: AgencyNode[] };
  edit(main.body.find((node) => node.type === "handleBlock") as HandleBlock);
  return generateAgency(program);
}

const LIST = "  handle {\n    foo()\n  } with (first, second)";

describe("agency fmt and lists of handler functions", () => {
  it.each([
    ["a list of two", LIST],
    ["a list of three", "  handle {\n    foo()\n  } with (first, second, third)"],
    ["a comment after the list", `${LIST} // both must agree`],
    [
      "a list inside a list",
      "  handle {\n    handle {\n      foo()\n    } with (first, second)\n  } with (third, fourth)",
    ],
    [
      "hand-written nested blocks",
      "  handle {\n    handle {\n      foo()\n    } with first\n  } with second",
    ],
    [
      "a list inside a hand-written block",
      "  handle {\n    handle {\n      foo()\n    } with (first, second)\n  } with third",
    ],
  ])("leaves %s as written", (_name, body) => {
    expect(formatSource(inMain(body))).toBe(inMain(body));
  });

  it("puts a list written over several lines on one line", () => {
    const written = "  handle {\n    foo()\n  } with (\n    first,\n    second,\n  )";
    expect(formatSource(inMain(written))).toBe(inMain(LIST));
  });

  // A tree a program edited may no longer be a list. Printing it as one would
  // drop the edit from the source.
  it("prints nested blocks when a statement was added between them", () => {
    const printed = printedAfter(LIST, (outer) => {
      outer.body.push({ type: "functionCall", functionName: "added", arguments: [] });
    });
    expect(printed).toContain("added()");
    expect(printed).toContain("} with first\n");
    expect(printed).toContain("} with second\n");
  });

  it("prints nested blocks when the outer handler became an inline one", () => {
    const printed = printedAfter(LIST, (outer) => {
      outer.handler = {
        kind: "inline",
        param: { type: "functionParameter", name: "intr" },
        body: [{ type: "functionCall", functionName: "log", arguments: [] }],
      };
    });
    expect(printed).toContain("} with first\n");
    expect(printed).toContain("} with (intr) {\n    log()\n  }");
  });
});
