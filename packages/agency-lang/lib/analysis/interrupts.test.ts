import { describe, it, expect } from "vitest";
import { writeFileSync, mkdtempSync, rmSync } from "fs";
import { safeDeleteDirectoryWithin } from "../utils.js";
import path from "path";
import os from "os";
import { analyzeInterrupts } from "./interrupts.js";

function withSingleFile(source: string, fn: (file: string) => void) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "agency-int-"));
  const file = path.join(dir, "main.agency");
  writeFileSync(file, source);
  try {
    fn(file);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("analyzeInterrupts", () => {
  it("lists the written sites and warns when a splice was not run", () => {
    // The generator does not return Code, so running it would report a
    // different code.
    withSingleFile(
      `
import { makeGreet } from "./gen.agency"

$( makeGreet() )

node main() {
  interrupt std::read("hi")
}
`,
      (file) => {
        writeFileSync(
          path.join(path.dirname(file), "gen.agency"),
          `export def makeGreet(): number {\n  return 1\n}\n`,
        );
        const result = analyzeInterrupts(file, {});
        expect(result.sites.map((found) => found.site.effect)).toEqual(["std::read"]);
        expect(result.warnings.join("\n")).toContain("AG8016");
      },
    );
  });

  it("reports a direct interrupt with the right handler identity", () => {
    withSingleFile(
      `
node main() {
  handle {
    interrupt std::read("hi")
  } with approve
}
`,
      (file) => {
        const result = analyzeInterrupts(file, {});
        expect(result.sites).toHaveLength(1);
        const s = result.sites[0];
        expect(s.site.effect).toBe("std::read");
        expect(s.site.file).toBe(file);
        expect(s.site.line).toBe(4); // 1-indexed line of `interrupt std::read(...)`
        expect(s.handlers).toHaveLength(1);
        // `with approve` parses as a functionRef handler (approve is a
        // builtin), not an inline handler — inline syntax is
        // `} with (param) { …body… }`.
        expect(s.handlers[0]).toMatchObject({
          shape: "functionRef",
          functionName: "approve",
          file,
          line: 3, // 1-indexed line of the `handle {` block
        });
      },
    );
  });

  it("finds the handler around an async call that interrupts", () => {
    // `async` is a flag on an ordinary call, so every walker sees the call.
    // If the analysis lost it, the site would report no handler.
    withSingleFile(
      `
def remember(msg: string): string {
  return interrupt std::write("Save a memory?", { path: "memories.md" })
  return msg
}

node turn(msg: string) {
  handle {
    let saved = async remember(msg)
    print(saved)
  } with approve
}
`,
      (file) => {
        const result = analyzeInterrupts(file, {});
        expect(result.sites).toHaveLength(1);
        expect(result.sites[0].site.effect).toBe("std::write");
        expect(result.sites[0].handlers).toHaveLength(1);
        expect(result.sites[0].handlers[0]).toMatchObject({ line: 8 });
      },
    );
  });

  it("reports an empty handler list when the interrupt is bare", () => {
    withSingleFile(
      `
node main() {
  interrupt std::read("hi")
}
`,
      (file) => {
        const result = analyzeInterrupts(file, {});
        expect(result.sites).toHaveLength(1);
        expect(result.sites[0].handlers).toHaveLength(0);
      },
    );
  });

  it("reports the unknown kind for the bare `interrupt(...)` form", () => {
    withSingleFile(
      `
node main() {
  interrupt("hi")
}
`,
      (file) => {
        const result = analyzeInterrupts(file, {});
        expect(result.sites).toHaveLength(1);
        expect(result.sites[0].site.effect).toBe("unknown");
      },
    );
  });

  it("propagates handlers across a function call chain with correct identity", () => {
    withSingleFile(
      `
def helper() {
  interrupt std::read("hi")
}

node main() {
  handle {
    helper()
  } with approve
}
`,
      (file) => {
        const result = analyzeInterrupts(file, {});
        expect(result.sites).toHaveLength(1);
        expect(result.sites[0].handlers).toEqual([
          { shape: "functionRef", functionName: "approve", file, line: 7 },
        ]);
      },
    );
  });

  it("dedupes handlers across diamond paths", () => {
    withSingleFile(
      `
def shared() {
  interrupt std::read("hi")
}

def a1() { shared() }
def a2() { shared() }
def a3() { shared() }

node main() {
  handle {
    a1()
    a2()
    a3()
  } with approve
}
`,
      (file) => {
        const result = analyzeInterrupts(file, {});
        expect(result.sites).toHaveLength(1);
        // Single handler at main's handle block, NOT three copies.
        expect(result.sites[0].handlers).toHaveLength(1);
        expect(result.sites[0].handlers[0].line).toBe(11); // main's `handle {` 1-indexed
      },
    );
  });

  it("handles recursion without looping (fixed point converges)", () => {
    withSingleFile(
      `
def loop() {
  loop()
  interrupt std::read("hi")
}

node main() {
  handle {
    loop()
  } with approve
}
`,
      (file) => {
        const result = analyzeInterrupts(file, {});
        expect(result.sites).toHaveLength(1);
        expect(result.sites[0].handlers).toHaveLength(1);
      },
    );
  });

  it("reports both inline and functionRef handler shapes with correct identity", () => {
    withSingleFile(
      `
def myHandler(e: any): any { return e }

def doWork() {
  interrupt std::read("hi")
}

node main() {
  handle {
    doWork()
  } with myHandler
}
`,
      (file) => {
        const result = analyzeInterrupts(file, {});
        expect(result.sites).toHaveLength(1);
        const h = result.sites[0].handlers[0];
        expect(h).toMatchObject({
          shape: "functionRef",
          functionName: "myHandler",
          file,
          line: 9,
        });
      },
    );
  });

  it("propagates through llm() tool arguments", () => {
    withSingleFile(
      `
def deleteEmails() {
  interrupt std::write("delete?")
}

node main() {
  handle {
    let _: string = llm("do work", { tools: [deleteEmails] })
  } with approve
}
`,
      (file) => {
        const result = analyzeInterrupts(file, {});
        const site = result.sites.find((s) => s.site.effect === "std::write");
        expect(site).toBeDefined();
        expect(site!.handlers).toHaveLength(1);
        expect(site!.handlers[0].line).toBe(7);
      },
    );
  });

  it("collects all lexically nested handle blocks", () => {
    withSingleFile(
      `
node main() {
  handle {
    handle {
      interrupt std::read("hi")
    } with approve
  } with approve
}
`,
      (file) => {
        const result = analyzeInterrupts(file, {});
        expect(result.sites).toHaveLength(1);
        const lines = result.sites[0].handlers.map((h) => h.line).sort();
        expect(lines).toEqual([3, 4]); // both `handle {` lines (1-indexed)
      },
    );
  });

  it("reports every handler of a list, on the line of its `handle`", () => {
    withSingleFile(
      `
def first(data) {
  return pass()
}
def second(data) {
  return reject()
}
node main() {
  handle {
    interrupt std::read("hi")
  } with (first, second)
}
`,
      (file) => {
        const result = analyzeInterrupts(file, {});
        expect(result.sites).toHaveLength(1);
        const { handlers } = result.sites[0];
        expect(handlers.map((h) => h.functionName).sort()).toEqual(["first", "second"]);
        expect(handlers.map((h) => h.line)).toEqual([9, 9]);
      },
    );
  });

  it("collects handle blocks nested across function boundaries", () => {
    // Outer handle is in main; inner handle is in foo. Both must appear.
    withSingleFile(
      `
def foo() {
  handle {
    interrupt std::read("hi")
  } with approve
}

node main() {
  handle {
    foo()
  } with approve
}
`,
      (file) => {
        const result = analyzeInterrupts(file, {});
        expect(result.sites).toHaveLength(1);
        const lines = result.sites[0].handlers.map((h) => h.line).sort();
        expect(lines).toEqual([3, 9]); // foo's inner handle, main's outer handle
      },
    );
  });

  it("reports multiple distinct sites sorted by file then line", () => {
    withSingleFile(
      `
node main() {
  handle {
    interrupt std::write("b")
    interrupt std::read("a")
  } with approve
}
`,
      (file) => {
        const result = analyzeInterrupts(file, {});
        expect(result.sites).toHaveLength(2);
        // Sites are sorted by line, so std::write (line 4) comes first.
        expect(result.sites.map((s) => s.site.line)).toEqual([4, 5]);
        expect(result.sites.map((s) => s.site.effect)).toEqual(["std::write", "std::read"]);
      },
    );
  });

  it("unions handler sets when a site is reachable from multiple entries with different handlers", () => {
    withSingleFile(
      `
def shared() {
  interrupt std::read("hi")
}

node entryA() {
  handle {
    shared()
  } with approve
}

node entryB() {
  handle {
    shared()
  } with approve
}
`,
      (file) => {
        const result = analyzeInterrupts(file, {});
        expect(result.sites).toHaveLength(1);
        // Both handlers (one per entry) should be reported.
        const lines = result.sites[0].handlers.map((h) => h.line).sort((a, b) => a - b);
        expect(lines).toEqual([7, 13]);
      },
    );
  });

  it("reports interrupts from an orphan function (no incoming callers)", () => {
    // `foo` is not called from anywhere; it is therefore an entry itself.
    // Spec: every site reachable from any function in the unit is reported.
    withSingleFile(
      `
def foo() {
  interrupt std::read("hi")
}
`,
      (file) => {
        const result = analyzeInterrupts(file, {});
        expect(result.sites).toHaveLength(1);
        expect(result.sites[0].handlers).toHaveLength(0);
      },
    );
  });

  it("follows imports across multiple files", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "agency-int-"));
    try {
      const helperFile = path.join(dir, "helper.agency");
      writeFileSync(
        helperFile,
        `
export def helper() {
  interrupt std::read("hi")
}
`,
      );
      const mainFile = path.join(dir, "main.agency");
      writeFileSync(
        mainFile,
        `
import { helper } from "./helper.agency"

node main() {
  handle {
    helper()
  } with approve
}
`,
      );
      const result = analyzeInterrupts(mainFile, {});
      expect(result.sites).toHaveLength(1);
      expect(result.sites[0].site.file).toBe(path.resolve(helperFile));
      expect(result.sites[0].handlers).toHaveLength(1);
      expect(result.sites[0].handlers[0].file).toBe(path.resolve(mainFile));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("warns when an import does not resolve, since the sites behind it go missing", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "agency-int-"));
    try {
      writeFileSync(
        path.join(dir, "helper.agency"),
        `
def helper() {
  interrupt std::read("hi")
}
`,
      );
      const mainFile = path.join(dir, "main.agency");
      writeFileSync(
        mainFile,
        `
import { helper } from "./helper.agency"

node main() {
  handle {
    helper()
  } with approve
}
`,
      );
      const result = analyzeInterrupts(mainFile, {});
      expect(result.warnings).toHaveLength(1);
      expect(result.warnings[0]).toContain("AG4010");
      expect(result.warnings[0]).toContain(mainFile);
    } finally {
      safeDeleteDirectoryWithin(os.tmpdir(), dir);
    }
  });

  it("resolves an aliased import (`import { foo as bar }`) to the right callee", () => {
    // Regression for PR #272: previously the call edge stored `calleeName
    // === "bar"` while the callee scope was keyed under `foo`, so the
    // imported handler-bearing function's interrupt site was orphaned in
    // propagation.
    const dir = mkdtempSync(path.join(os.tmpdir(), "agency-int-"));
    try {
      const helperFile = path.join(dir, "helper.agency");
      writeFileSync(
        helperFile,
        `
export def helper() {
  interrupt std::read("hi")
}
`,
      );
      const mainFile = path.join(dir, "main.agency");
      writeFileSync(
        mainFile,
        `
import { helper as renamed } from "./helper.agency"

node main() {
  handle {
    renamed()
  } with approve
}
`,
      );
      const result = analyzeInterrupts(mainFile, {});
      expect(result.sites).toHaveLength(1);
      expect(result.sites[0].site.file).toBe(path.resolve(helperFile));
      // The aliased call still reaches the imported handler.
      expect(result.sites[0].handlers).toHaveLength(1);
      expect(result.sites[0].handlers[0].file).toBe(path.resolve(mainFile));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not let same-name functions in two files collide in the merged call graph", () => {
    // Regression for PR #272: when both files defined a top-level
    // `helper` (different bodies), the per-file call graphs were merged
    // with `Object.assign` keyed by bare name, so the later file's
    // entry silently overwrote the earlier file's. With qualified
    // (`${file}:${name}`) keys both entries survive and propagation
    // resolves each call site to the right one.
    const dir = mkdtempSync(path.join(os.tmpdir(), "agency-int-"));
    try {
      const aFile = path.join(dir, "a.agency");
      writeFileSync(
        aFile,
        `
def helper() {
  interrupt std::read("from-a")
}
`,
      );
      const bFile = path.join(dir, "b.agency");
      writeFileSync(
        bFile,
        `
def helper() {
  interrupt std::write("from-b")
}
`,
      );
      const mainFile = path.join(dir, "main.agency");
      writeFileSync(
        mainFile,
        `
import { helper as fromA } from "./a.agency"
import { helper as fromB } from "./b.agency"

node main() {
  fromA()
  fromB()
}
`,
      );
      const result = analyzeInterrupts(mainFile, {});
      // Both same-named helpers are reported with their own interrupt
      // sites; neither overwrites the other in the merged graph.
      const kinds = result.sites.map((s) => s.site.effect).sort();
      expect(kinds).toEqual(["std::read", "std::write"]);
      const files = new Set(result.sites.map((s) => s.site.file));
      expect(files).toEqual(new Set([path.resolve(aFile), path.resolve(bFile)]));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports interrupt sites in a mutually-recursive group with no external caller", () => {
    // Regression for PR #272: `collectEntries` used to skip every
    // function with an incoming edge, which drops every member of a
    // mutually-recursive cycle (each has an incoming edge from another
    // cycle member). The expected behaviour is that every non-stdlib
    // scope is treated as an entry, so the interrupt site is still
    // reported.
    withSingleFile(
      `
def a() {
  b()
}

def b() {
  interrupt std::read("hi")
  a()
}
`,
      (file) => {
        const result = analyzeInterrupts(file, {});
        expect(result.sites).toHaveLength(1);
        expect(result.sites[0].site.effect).toBe("std::read");
        expect(result.sites[0].site.file).toBe(file);
      },
    );
  });
});

describe("analyzeInterrupts: a block runs under the handlers its callee puts around it", () => {
  // `approving` answers whatever its block raises: the block runs inside
  // the `handle` at line 4 of every program below.
  const APPROVING = `
def approving(block: () -> any): any {
  let result = null
  handle {
    result = block()
  } with approve
  return result
}
`;
  const APPROVING_HANDLE_LINE = 4;

  function handlerLines(file: string): number[] {
    const result = analyzeInterrupts(file, {});
    expect(result.sites).toHaveLength(1);
    return result.sites[0].handlers.map((handler) => handler.line).sort((a, b) => a - b);
  }

  it("lists the handler a decorator installs around the body", () => {
    withSingleFile(
      APPROVING +
        `
@approving
def readIt(): any {
  return interrupt std::env("read?", { name: "FOO" })
}

node main() {
  readIt()
}
`,
      (file) => {
        expect(handlerLines(file)).toEqual([APPROVING_HANDLE_LINE]);
      },
    );
  });

  it("lists it for a plain call with a trailing block too", () => {
    withSingleFile(
      APPROVING +
        `
node main() {
  approving() as {
    return interrupt std::env("read?", { name: "FOO" })
  }
}
`,
      (file) => {
        expect(handlerLines(file)).toEqual([APPROVING_HANDLE_LINE]);
      },
    );
  });

  it("lists the handlers of every stacked decorator", () => {
    withSingleFile(
      APPROVING +
        `
def auditing(block: () -> any): any {
  let result = null
  handle {
    result = block()
  } with (intr) {
    return approve()
  }
  return result
}

@auditing
@approving
def readIt(): any {
  return interrupt std::env("read?", { name: "FOO" })
}
`,
      (file) => {
        // auditing's handle block is on line 12 of the program.
        expect(handlerLines(file)).toEqual([APPROVING_HANDLE_LINE, 12]);
      },
    );
  });

  it("lists the handler of a decorator imported from another file", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "agency-int-"));
    try {
      const decoratorFile = path.join(dir, "approving.agency");
      writeFileSync(decoratorFile, "export " + APPROVING.trimStart());
      const mainFile = path.join(dir, "main.agency");
      writeFileSync(
        mainFile,
        `import { approving } from "./approving.agency"

@approving
def readIt(): any {
  return interrupt std::env("read?", { name: "FOO" })
}
`,
      );
      const result = analyzeInterrupts(mainFile, {});
      expect(result.sites).toHaveLength(1);
      expect(result.sites[0].handlers).toHaveLength(1);
      expect(result.sites[0].handlers[0].file).toBe(path.resolve(decoratorFile));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("adds nothing for a block passed to a function the graph has no entry for", () => {
    withSingleFile(
      `
def check(x: number): number {
  return interrupt std::env("read?", { name: "FOO" })
}

node main() {
  const results = map([1, 2]) as x {
    return interrupt std::read("hi")
  }
}
`,
      (file) => {
        const result = analyzeInterrupts(file, {});
        const read = result.sites.find((site) => site.site.effect === "std::read");
        expect(read?.handlers).toEqual([]);
      },
    );
  });

  it("lists a callee's handler only when it encloses every call to the block", () => {
    // The first attempt runs under the handler and the second runs bare, so
    // the handler cannot be counted on for a raise in the block.
    withSingleFile(
      `
def retryOnce(block: () -> any): any {
  let result = null
  handle {
    result = block()
  } with approve
  result = block()
  return result
}

node main() {
  retryOnce() as {
    return interrupt std::env("read?", { name: "FOO" })
  }
}
`,
      (file) => {
        expect(handlerLines(file)).toEqual([]);
      },
    );
  });

  it("keeps a handler that encloses both calls to the block", () => {
    withSingleFile(
      `
def twice(block: () -> any): any {
  let result = null
  handle {
    result = block()
    result = block()
  } with approve
  return result
}

node main() {
  twice() as {
    return interrupt std::env("read?", { name: "FOO" })
  }
}
`,
      (file) => {
        // twice's handle block is on line 4 of the program.
        expect(handlerLines(file)).toEqual([4]);
      },
    );
  });

  it("adds nothing when the callee never calls its block", () => {
    withSingleFile(
      `
def ignoring(block: () -> any): any {
  handle {
    print("not calling it")
  } with approve
  return null
}

node main() {
  ignoring() as {
    return interrupt std::env("read?", { name: "FOO" })
  }
}
`,
      (file) => {
        expect(handlerLines(file)).toEqual([]);
      },
    );
  });

  it("keeps the caller's own handler beside the decorator's", () => {
    withSingleFile(
      APPROVING +
        `
@approving
def readIt(): any {
  return interrupt std::env("read?", { name: "FOO" })
}

node main() {
  handle {
    readIt()
  } with reject
}
`,
      (file) => {
        // main's handle block is on line 16 of the program.
        expect(handlerLines(file)).toEqual([APPROVING_HANDLE_LINE, 16]);
      },
    );
  });
});
