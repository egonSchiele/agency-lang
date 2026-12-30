import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { compileSource } from "../compiler/compile.js";
import { SymbolTable } from "../symbolTable.js";
import { makeAgencyTempDir } from "../utils/agencyTempDir.js";
import { safeDeleteDirectory } from "../utils.js";
import { parseAgency } from "../parser.js";
import { errorsWithCode } from "./castTestUtils.js";
import { typeCheck } from "./index.js";

/** The program from issue #1764, with a few more functions to use in
 *  conditions. `confirmDelete` is the function whose rejection is a failure. */
const DECLARATIONS = `effect my::delete { path: string }

def confirmDelete(): boolean {
  return interrupt my::delete("Delete the files?", { path: "/data" })
  return true
}

def confirmPath(path: string): boolean {
  return interrupt my::delete("Delete this path?", { path: path })
  return true
}

def ready(): boolean {
  return true
}

def deleteFiles(): boolean {
  return true
}
`;

// eslint-disable-next-line no-control-regex
const withoutColor = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "");

/** How often `compileSource` reports AG3032 for `source`, with the type
 *  checker off. A program that fails for another reason throws, so a mistake
 *  in a test program cannot pass as "allowed". */
function refusalCount(source: string): number {
  const result = compileSource(source, {});
  if (result.success) {
    return 0;
  }
  const errors = withoutColor(result.errors.join("\n"));
  const count = errors.split("AG3032").length - 1;
  if (count === 0) {
    throw new Error(`The test program does not compile:\n${errors}\n${source}`);
  }
  return count;
}

const inMain = (body: string) => `${DECLARATIONS}\nnode main() {\n${body}\n}\n`;

/** A program that uses `asked`, declared by `declaration`, as a condition. */
const askedInIf = (declaration: string) =>
  `${DECLARATIONS}\n${declaration}\n\nnode main() {\n  if (asked()) {\n    deleteFiles()\n  }\n}\n`;

describe("a call that can hand back a rejection is refused as a condition (AG3032)", () => {
  const refused: [string, string][] = [
    ["if", `  if (confirmDelete()) {\n    deleteFiles()\n  }`],
    [
      "else if",
      `  if (ready()) {\n    print("ready")\n  } else if (confirmDelete()) {\n    deleteFiles()\n  }`,
    ],
    ["while", `  while (confirmDelete()) {\n    deleteFiles()\n  }`],
    ["if ... then ... else", `  const word = if confirmDelete() then "deleted" else "kept"`],
    [
      "a match guard",
      `  const word = match(1) {\n    count if (confirmDelete()) => "deleted"\n    _ => "kept"\n  }`,
    ],
    ["the operand of !", `  const kept = !confirmDelete()`],
    ["a negated condition", `  while (!confirmDelete()) {\n    print("again")\n  }`],
    ["left of && in a condition", `  if (confirmDelete() && ready()) {\n    deleteFiles()\n  }`],
    ["right of && in a condition", `  if (ready() && confirmDelete()) {\n    deleteFiles()\n  }`],
    ["right of || in a condition", `  if (ready() || confirmDelete()) {\n    deleteFiles()\n  }`],
    ["left of && as a statement", `  confirmDelete() && deleteFiles()`],
    ["left of && in a const", `  const did = confirmDelete() && deleteFiles()`],
    ["left of || in a const", `  const did = confirmDelete() || deleteFiles()`],
    ["left of && in a return", `  return confirmDelete() && deleteFiles()`],
    ["left of && in a call argument", `  print(confirmDelete() && deleteFiles())`],
    ["extra parentheses", `  if ((confirmDelete())) {\n    deleteFiles()\n  }`],
    ["a cast", `  if (confirmDelete() as boolean) {\n    deleteFiles()\n  }`],
    ["the end of a pipe", `  if ("/data" |> confirmPath) {\n    deleteFiles()\n  }`],
    ["the start of a pipe", `  if (confirmDelete() |> print) {\n    deleteFiles()\n  }`],
    [
      "a catch without parentheses that takes the && too",
      `  if (confirmDelete() && ready() catch false) {\n    deleteFiles()\n  }`,
    ],
    [
      "a condition inside a block",
      `  const answers = map([1]) as count {\n    if (confirmDelete()) {\n      return "deleted"\n    }\n    return "kept"\n  }`,
    ],
    [
      "a condition under a handler",
      `  handle {\n    if (confirmDelete()) {\n      deleteFiles()\n    }\n  } with approve`,
    ],
  ];

  for (const [where, body] of refused) {
    it(where, () => {
      expect(refusalCount(inMain(body))).toBe(1);
    });
  }

  it("reports each of two calls", () => {
    const body = `  if (confirmDelete() && confirmDelete()) {\n    deleteFiles()\n  }`;
    expect(refusalCount(inMain(body))).toBe(2);
  });
});

describe("the same calls are allowed where nothing reads them as true or false", () => {
  const allowed: [string, string][] = [
    [
      "the form the message suggests",
      `  if ((confirmDelete() catch false)) {\n    deleteFiles()\n  }`,
    ],
    [
      "that form beside &&",
      `  if ((confirmDelete() catch false) && ready()) {\n    deleteFiles()\n  }`,
    ],
    ["that form under !", `  const kept = !(confirmDelete() catch false)`],
    [
      "that form around a pipe",
      `  if ((("/data" |> confirmPath) catch false)) {\n    deleteFiles()\n  }`,
    ],
    ["== true", `  if (confirmDelete() == true) {\n    deleteFiles()\n  }`],
    ["the right of && in a return", `  return ready() && confirmDelete()`],
    ["the right of && in a const", `  const did = ready() && confirmDelete()`],
    ["a statement", `  confirmDelete()`],
    ["the body of an if", `  if (ready()) {\n    confirmDelete()\n  }`],
    ["the branch of an if expression", `  const did = if ready() then confirmDelete() else false`],
    [
      "an interrupt written in the condition",
      `  if (interrupt my::delete("?", { path: "/data" })) {\n    deleteFiles()\n  }`,
    ],
    [
      "a raise written in the condition",
      `  if (raise my::delete("?", { path: "/data" })) {\n    deleteFiles()\n  }`,
    ],
    ["a function that raises nothing", `  if (ready()) {\n    deleteFiles()\n  }`],
  ];

  for (const [where, body] of allowed) {
    it(where, () => {
      expect(refusalCount(inMain(body))).toBe(0);
    });
  }
});

describe("which functions can hand a rejection back", () => {
  const refused: [string, string][] = [
    ["return f()", `def asked(): boolean {\n  return confirmDelete()\n}`],
    [
      "return f(), two calls away",
      `def middle(): boolean {\n  return confirmDelete()\n}\n\ndef asked(): boolean {\n  return middle()\n}`,
    ],
    [
      "f()?",
      `def asked(): Result<boolean> {\n  const did = confirmDelete()?\n  return success(did)\n}`,
    ],
    [
      "(try f())?",
      `def asked(): Result<boolean> {\n  const did = try confirmDelete()?\n  return success(did)\n}`,
    ],
    ["return try f()", `def asked(): any {\n  return try confirmDelete()\n}`],
    ["return f() with approve", `def asked(): boolean {\n  return confirmDelete() with approve\n}`],
    ["return f() as boolean", `def asked(): boolean {\n  return confirmDelete() as boolean\n}`],
    ["return ready && f()", `def asked(): boolean {\n  return ready() && confirmDelete()\n}`],
    ["return ready || f()", `def asked(): boolean {\n  return ready() || confirmDelete()\n}`],
    ["return f() ?? false", `def asked(): boolean {\n  return confirmDelete() ?? false\n}`],
    ["return x catch f()", `def asked(): boolean {\n  return ready() catch confirmDelete()\n}`],
    ["return x |> f", `def asked(): any {\n  return "/data" |> confirmPath\n}`],
    ["return f() |> print", `def asked(): any {\n  return confirmDelete() |> print\n}`],
    [
      "return f() in an if",
      `def asked(): boolean {\n  if (ready()) {\n    return confirmDelete()\n  }\n  return false\n}`,
    ],
    [
      "a raise in the function's own handle block",
      `def asked(): boolean {\n  handle {\n    interrupt my::delete("?", { path: "/data" })\n  } with approve\n  return true\n}`,
    ],
    [
      "a raise statement",
      `def asked(): boolean {\n  raise my::delete("?", { path: "/data" })\n  return true\n}`,
    ],
    [
      "a raise used as a value",
      `def asked(): any {\n  const word = raise my::delete("?", { path: "/data" })\n  return false\n}`,
    ],
    [
      "a raise inside a thread",
      `def asked(): boolean {\n  thread {\n    interrupt my::delete("?", { path: "/data" })\n  }\n  return false\n}`,
    ],
    [
      "a raise inside a seq with no parallel around it",
      `def asked(): boolean {\n  seq {\n    interrupt my::delete("?", { path: "/data" })\n  }\n  return false\n}`,
    ],
    [
      "two functions that call each other",
      `def other(count: number): boolean {\n  if (count == 0) {\n    return confirmDelete()\n  }\n  return asked()\n}\n\ndef asked(): boolean {\n  return other(0)\n}`,
    ],
  ];

  for (const [what, declaration] of refused) {
    it(`${what}: refused`, () => {
      expect(refusalCount(askedInIf(declaration))).toBe(1);
    });
  }

  const allowed: [string, string][] = [
    [
      "looks at the result with isSuccess",
      `def asked(): boolean {\n  const answer = read("sentinel.txt") with approve\n  return isSuccess(answer)\n}`,
    ],
    [
      "checks the result and then returns it",
      `def asked(): boolean {\n  const answer = confirmDelete()\n  if (isFailure(answer)) {\n    return false\n  }\n  return answer\n}`,
    ],
    ["return f() catch false", `def asked(): boolean {\n  return confirmDelete() catch false\n}`],
    ["return f() == true", `def asked(): boolean {\n  return confirmDelete() == true\n}`],
    [
      "a call whose result is dropped",
      `def asked(): boolean {\n  confirmDelete()\n  return false\n}`,
    ],
    [
      "return f() inside a map block",
      `def asked(): boolean {\n  const answers = map([1]) as count {\n    return confirmDelete()\n  }\n  return false\n}`,
    ],
    [
      "f()? inside a map block",
      `def asked(): boolean {\n  const answers = map([1]) as count {\n    const did = confirmDelete()?\n    return did\n  }\n  return false\n}`,
    ],
    [
      "a raise inside a map block",
      `def asked(): boolean {\n  const answers = map([1]) as count {\n    const did = interrupt my::delete("?", { path: "/data" })\n    return did\n  }\n  return false\n}`,
    ],
    [
      "a raise inside a fork block",
      `def asked(): boolean {\n  const answers = fork([1]) as count {\n    const did = interrupt my::delete("?", { path: "/data" })\n    return did\n  }\n  return false\n}`,
    ],
    [
      "a raise inside a guard",
      `def asked(): boolean {\n  const did = guard(cost: 1.0) {\n    interrupt my::delete("?", { path: "/data" })\n    return true\n  }\n  return false\n}`,
    ],
    [
      "a raise inside parallel",
      `def asked(): boolean {\n  parallel {\n    seq {\n      interrupt my::delete("?", { path: "/data" })\n    }\n    ready()\n  }\n  return false\n}`,
    ],
    [
      "a raise inside a handler function",
      `def asked(): boolean {\n  handle {\n    confirmDelete()\n  } with (request) {\n    raise my::delete("?", { path: "/data" })\n    return approve()\n  }\n  return false\n}`,
    ],
  ];

  for (const [what, declaration] of allowed) {
    it(`${what}: allowed`, () => {
      expect(refusalCount(askedInIf(declaration))).toBe(0);
    });
  }

  // A decorator can return the failure unchanged or turn it into a value. The
  // check does not read the decorator, so it refuses both.
  it("a decorator that returns the failure unchanged: refused", () => {
    const source = askedInIf(
      `decorator def logged(call, block) {\n  const answer = block()\n  print("called")\n  return answer\n}\n\n@logged\ndef asked(): boolean {\n  return interrupt my::delete("?", { path: "/data" })\n  return true\n}`,
    );
    expect(refusalCount(source)).toBe(1);
  });

  it("a decorator that turns the failure into false: refused, although it is correct", () => {
    const source = askedInIf(
      `decorator def noMeansFalse(call, block) {\n  const answer = block()\n  if (isFailure(answer)) {\n    return false\n  }\n  return answer\n}\n\n@noMeansFalse\ndef asked(): boolean {\n  return interrupt my::delete("?", { path: "/data" })\n  return true\n}`,
    );
    expect(refusalCount(source)).toBe(1);
  });

  it("env, which turns its own rejection into null: allowed", () => {
    const source = `import { env } from "std::system"\n\nnode main() {\n  if (env("HOME")) {\n    print("home")\n  }\n}\n`;
    expect(refusalCount(source)).toBe(0);
  });

  it("read, from the standard library: refused", () => {
    expect(refusalCount(inMain(`  if (read("notes.txt")) {\n    print("yes")\n  }`))).toBe(1);
  });
});

/** Each of these takes the wrong branch after a rejection, and the compiler
 *  does not see it. The guide lists them. A program that starts to be refused
 *  moves to the tests above. */
describe("what the rule does not catch", () => {
  const gaps: [string, string][] = [
    [
      "the result stored first",
      inMain(`  const allowed = confirmDelete()\n  if (allowed) {\n    deleteFiles()\n  }`),
    ],
    [
      "the result stored first, inside the called function",
      askedInIf(`def asked(): boolean {\n  const answer = confirmDelete()\n  return answer\n}`),
    ],
    [
      "a method",
      inMain(
        `  const holder = { allowed: confirmDelete }\n  if (holder.allowed()) {\n    deleteFiles()\n  }`,
      ),
    ],
    [
      "an indexed call",
      inMain(`  const checks = [confirmDelete]\n  if (checks[0]()) {\n    deleteFiles()\n  }`),
    ],
    [
      "a function in a variable",
      inMain(`  const ask = confirmDelete\n  if (ask()) {\n    deleteFiles()\n  }`),
    ],
    [
      "a partial application",
      inMain(
        `  const ask = confirmPath.partial(path: "/data")\n  if (ask()) {\n    deleteFiles()\n  }`,
      ),
    ],
    [
      "a function parameter",
      `${DECLARATIONS}\ndef run(ask: () -> boolean): string {\n  if (ask()) {\n    return "deleted"\n  }\n  return "kept"\n}\n\nnode main() {\n  return run(confirmDelete)\n}\n`,
    ],
    ["?? false", inMain(`  if (confirmDelete() ?? false) {\n    deleteFiles()\n  }`)],
    ["!= false", inMain(`  if (confirmDelete() != false) {\n    deleteFiles()\n  }`)],
    [
      "== false",
      inMain(
        `  if (confirmDelete() == false) {\n    print("kept")\n  } else {\n    deleteFiles()\n  }`,
      ),
    ],
    ["try", inMain(`  if (try confirmDelete()) {\n    deleteFiles()\n  }`)],
    [
      "the right side of catch",
      inMain(`  if ((confirmPath("/data") catch confirmDelete())) {\n    deleteFiles()\n  }`),
    ],
    [
      "a block passed to filter",
      inMain(`  const kept = filter([1]) as count {\n    return confirmDelete()\n  }`),
    ],
    [
      "the if of a comprehension",
      inMain(`  const kept = [count for count in [1] if confirmDelete()]`),
    ],
    [
      "return if ... then f()",
      askedInIf(`def asked(): boolean {\n  return if ready() then confirmDelete() else false\n}`),
    ],
    [
      "return match with f() in an arm",
      askedInIf(
        `def asked(): boolean {\n  return match (ready()) {\n    true => confirmDelete()\n    _ => false\n  }\n}`,
      ),
    ],
    [
      "return guard",
      askedInIf(
        `def asked(): any {\n  return guard(cost: 1.0) {\n    interrupt my::delete("?", { path: "/data" })\n    return true\n  }\n}`,
      ),
    ],
  ];

  for (const [what, source] of gaps) {
    it(`${what}: allowed`, () => {
      expect(refusalCount(source)).toBe(0);
    });
  }
});

describe("a variable with the name of a function that raises", () => {
  it("is not that function when a for loop declares it", () => {
    const body = `  for (confirmDelete in [ready]) {\n    if (confirmDelete()) {\n      print("yes")\n    }\n  }`;
    expect(refusalCount(inMain(body))).toBe(0);
  });

  it("is not that function when a block takes it as a parameter", () => {
    const body = `  const answers = map([ready]) as confirmDelete {\n    if (confirmDelete()) {\n      return "yes"\n    }\n    return "no"\n  }`;
    expect(refusalCount(inMain(body))).toBe(0);
  });

  // The generated code calls the function here, and not the constant.
  it("is still that function when a const declares it", () => {
    const body = `  const confirmDelete = ready\n  if (confirmDelete()) {\n    print("yes")\n  }`;
    expect(refusalCount(inMain(body))).toBe(1);
  });

  // In the next two, `confirmDelete()` inside `run` calls the parameter.
  it("is not that function in a condition", () => {
    const source = `${DECLARATIONS}\ndef run(confirmDelete: () -> boolean): string {\n  if (confirmDelete()) {\n    return "yes"\n  }\n  return "no"\n}\n\nnode main() {\n  return run(ready)\n}\n`;
    expect(refusalCount(source)).toBe(0);
  });

  it("is not that function in a return", () => {
    const source = `${DECLARATIONS}\ndef run(confirmDelete: () -> boolean): boolean {\n  return confirmDelete()\n}\n\nnode main() {\n  if (run(ready)) {\n    print("yes")\n  }\n}\n`;
    expect(refusalCount(source)).toBe(0);
  });
});

describe("the message", () => {
  const messages = (source: string) =>
    errorsWithCode(source, "AG3032").map((error) => error.message);

  it("names the function, the effect and what to write", () => {
    expect(messages(inMain(`  if (confirmDelete()) {\n    deleteFiles()\n  }`))).toEqual([
      "'confirmDelete' can raise an interrupt [my::delete]. If the interrupt is rejected, the call returns a failure, and a failure counts as true here. Write `(confirmDelete() catch false)` instead.",
    ]);
  });

  it("leaves the brackets out when the interrupt has no effect name", () => {
    const source = `def sure(): boolean {\n  interrupt("sure?")\n  return true\n}\n\nnode main() {\n  if (sure()) {\n    print("yes")\n  }\n}\n`;
    expect(messages(source)[0]).toContain("'sure' can raise an interrupt. If");
  });

  it("shows that a call has arguments", () => {
    const [message] = messages(inMain(`  if (confirmPath("/data")) {\n    deleteFiles()\n  }`));
    expect(message).toContain("Write `(confirmPath(...) catch false)` instead.");
  });

  it("puts parentheses around a pipe, because catch binds tighter than |>", () => {
    const [message] = messages(inMain(`  if ("/data" |> confirmPath) {\n    deleteFiles()\n  }`));
    expect(message).toContain("Write `((... |> confirmPath) catch false)` instead.");
  });

  it("points at the call", () => {
    const [error] = errorsWithCode(
      `def sure(): boolean {\n  interrupt("sure?")\n  return true\n}\n\nnode main() {\n  if (true && sure()) {\n    print("yes")\n  }\n}\n`,
      "AG3032",
    );
    // `loc` lines count from 0.
    expect(error.loc).toMatchObject({ line: 6, col: 14 });
  });
});

describe("a program with no symbol table", () => {
  /** The codes `typeCheck` reports when the caller passes a parsed program and
   *  nothing else, as `agency doc` does when it cannot build a symbol table. */
  const codes = (source: string) => {
    const parsed = parseAgency(source, {}, false);
    if (!parsed.success) {
      throw new Error(parsed.message);
    }
    return typeCheck(parsed.result).errors.map((error) => error.code);
  };

  it("is still refused for the file's own functions", () => {
    const body = `  if (confirmDelete()) {\n    deleteFiles()\n  }`;
    expect(codes(inMain(body))).toContain("AG3032");
  });

  it("is still refused through a wrapper", () => {
    expect(codes(askedInIf(`def asked(): boolean {\n  return confirmDelete()\n}`))).toContain(
      "AG3032",
    );
  });
});

describe("across files", () => {
  let dir: string;
  beforeEach(() => {
    dir = makeAgencyTempDir("rejection-conditions");
  });
  afterEach(() => {
    safeDeleteDirectory(dir, false);
  });

  const CONFIRM = `effect my::delete { path: string }\n\nexport def confirmDelete(): boolean {\n  return interrupt my::delete("Delete the files?", { path: "/data" })\n  return true\n}\n`;

  function write(name: string, source: string): string {
    const file = path.join(dir, name);
    fs.writeFileSync(file, source, "utf-8");
    return file;
  }

  function errorsOf(file: string): string {
    const result = compileSource("", { sourcePath: file });
    return result.success ? "" : withoutColor(result.errors.join("\n"));
  }

  it("compileSource refuses an imported function, under the name the import gives it", () => {
    write("confirm.agency", CONFIRM);
    const main = write(
      "main.agency",
      `import { confirmDelete as mayDelete } from "./confirm.agency"\n\nnode main() {\n  if (mayDelete()) {\n    return "deleted"\n  }\n  return "kept"\n}\n`,
    );
    expect(errorsOf(main)).toContain("AG3032: 'mayDelete' can raise an interrupt [my::delete]");
  });

  it("follows a wrapper in a second file and a re-export in a third", () => {
    write("confirm.agency", CONFIRM);
    write("barrel.agency", `export { confirmDelete } from "./confirm.agency"\n`);
    write(
      "wrapper.agency",
      `import { confirmDelete } from "./barrel.agency"\n\nexport def wrapped(): boolean {\n  return confirmDelete()\n}\n`,
    );
    const main = write(
      "main.agency",
      `import { wrapped } from "./wrapper.agency"\nimport { confirmDelete } from "./barrel.agency"\n\nnode main() {\n  if (wrapped()) {\n    print("one")\n  }\n  if (confirmDelete()) {\n    print("two")\n  }\n}\n`,
    );
    const errors = errorsOf(main);
    expect(errors).toContain("'wrapped' can raise an interrupt");
    expect(errors).toContain("'confirmDelete' can raise an interrupt");
  });

  it("refuses a function that a splice generated, which the symbol table does not hold", () => {
    write(
      "generator.agency",
      `import { Code } from "std::agency"\n\nexport def makeConfirm(): Code {\n  return [|\n    def confirmDelete(): boolean {\n      interrupt("Delete the files?")\n      return true\n    }\n  |]\n}\n`,
    );
    const main = write(
      "main.agency",
      `import { makeConfirm } from "./generator.agency"\n\n$( makeConfirm() )\n\nnode main() {\n  if (confirmDelete()) {\n    print("deleted")\n  }\n}\n`,
    );
    expect(errorsOf(main)).toContain("AG3032: 'confirmDelete' can raise an interrupt.");
  });

  it("records the direct raises apart from everything a function can reach", () => {
    const main = write(
      "main.agency",
      `${DECLARATIONS}\ndef handled(): boolean {\n  return confirmDelete() catch false\n}\n\nnode main() {\n  return confirmDelete()\n}\n`,
    );
    const symbols = SymbolTable.build(main, {}).getFile(main) ?? {};
    const deleteEffect = [{ effect: "my::delete" }];
    expect(symbols.confirmDelete).toMatchObject({ returnedRejections: deleteEffect });
    expect(symbols.handled).toMatchObject({
      interruptEffects: deleteEffect,
      returnedRejections: [],
    });
    expect(symbols.main).not.toHaveProperty("returnedRejections");
  });
});
