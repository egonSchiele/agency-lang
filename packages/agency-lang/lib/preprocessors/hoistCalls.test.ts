import { expressionToString } from "../utils/node.js";
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { parseAgency } from "../parser.js";
import { hoistCallsInScope } from "./hoistCalls.js";
import { AgencyGenerator } from "../backends/agencyGenerator.js";
import type { AgencyNode, AgencyProgram } from "../types.js";

function bodyOf(src: string): AgencyNode[] {
  const parsed = parseAgency(src, {}, true);
  if (!parsed.success) throw new Error(parsed.message);
  const fn = (parsed.result.nodes as any[]).find(
    (n) => n.type === "function" || n.type === "graphNode",
  );
  return fn.body;
}

const stmts = (body: AgencyNode[]) =>
  body.filter((n: any) => n.type !== "comment" && n.type !== "newLine");
const temps = (body: AgencyNode[]) =>
  stmts(body).filter((n: any) => n.variableName?.startsWith("__hoist"));
const lowered = (src: string) => stmts(hoistCallsInScope(bodyOf(src))) as any[];

describe("hoistCallsInScope: statements", () => {
  it("hoists a call in argument position into a const temp", () => {
    const body = stmts(
      hoistCallsInScope(
        bodyOf(`
def f(): string {
  return outer(inner(1))
}`),
      ),
    ) as any[];
    expect(body.map((n) => n.type)).toEqual(["assignment", "returnStatement"]);
    expect(body[0].declKind).toBe("const");
    expect(body[0].variableName).toBe("__hoist_0");
    expect(body[0].value.type).toBe("functionCall");
    expect(body[0].value.functionName).toBe("inner");
    expect(body[1].value.functionName).toBe("outer");
  });

  it("does not mutate its input", () => {
    const original = bodyOf(`
def f(): string {
  return outer(inner(1))
}`);
    const snapshot = JSON.stringify(original);
    hoistCallsInScope(original);
    expect(JSON.stringify(original)).toBe(snapshot);
  });

  it("unrolls nested calls innermost-first, left to right", () => {
    const body = temps(
      hoistCallsInScope(
        bodyOf(`
def f(): string {
  return combine(prepare(fetchRaw()), enrich())
}`),
      ),
    ) as any[];
    expect(body.map((n) => n.value.functionName)).toEqual(["fetchRaw", "prepare", "enrich"]);
  });

  it("the statement tail call is not hoisted", () => {
    const body = hoistCallsInScope(
      bodyOf(`
def f(): string {
  const x = solo(1)
  return x
}`),
    );
    expect(temps(body)).toHaveLength(0);
  });

  it("steps over comments between statements", () => {
    const body = hoistCallsInScope(
      bodyOf(`
def f(): string {
  // a comment sits here
  return outer(inner(1))
}`),
    );
    expect(temps(body)).toHaveLength(1);
  });

  it("copies loc onto every synthesized statement", () => {
    const body = temps(
      hoistCallsInScope(
        bodyOf(`
def f(): string {
  return outer(inner(1))
}`),
      ),
    ) as any[];
    expect(body[0].loc).toBeDefined();
    expect(body[0].loc.line).toBeGreaterThan(0);
  });

  it("numbering is per frame-owning scope, not per statement list", () => {
    // The loop body shares the function frame; frame locals are flat, so
    // a body-level __hoist_0 would clobber the iterable temp the loop
    // re-reads on resume.
    const body = hoistCallsInScope(
      bodyOf(`
def f(): number {
  let total = 0
  for (item in getItems()) { total = total + weigh(item, scale()) }
  return total
}`),
    );
    const names: string[] = JSON.stringify(body).match(/__hoist_\d+/g) ?? [];
    expect(names).toContain("__hoist_0");
    expect(names).toContain("__hoist_1");
    const unique = names.filter((n, i) => names.indexOf(n) === i);
    expect(unique.length).toBeGreaterThanOrEqual(2);
  });

  it("numbering starts above a __hoist name an earlier run of the pass left in the scope", () => {
    // A user cannot write `__hoist_0`: the parser refuses it. So the earlier
    // run is imitated by renaming a parsed declaration.
    const parsed = bodyOf(`
def f(): string {
  const earlier = "from a previous run"
  return outer(inner(1))
}`);
    (parsed[0] as any).variableName = "__hoist_0";
    const body = hoistCallsInScope(parsed);
    const temp = (stmts(body) as any[]).find((n) => n.value?.functionName === "inner");
    expect(temp.variableName).toBe("__hoist_1");
  });

  it("hoists calls inside object literals, arrays, spreads, and string interpolation", () => {
    const body = temps(
      hoistCallsInScope(
        bodyOf(`
def f(): string {
  const opts = { tools: [...searchTools()], label: "x: \${render(1)}" }
  return llm("q", opts)
}`),
      ),
    ) as any[];
    expect(body.map((n) => n.value.functionName)).toEqual(["searchTools", "render"]);
  });

  it("a temp emitted inside a block body lands in that body, never the enclosing one", () => {
    // Comprehensions desugar at parse time to map(...) with a block
    // argument; the per-item call must hoist INSIDE the block body
    // (evaluated per item), never to the enclosing body (evaluated once).
    const body = hoistCallsInScope(
      bodyOf(`
def f(xs: number[]): number[] {
  return [scaleBy(perItem(x)) for x in xs]
}`),
    );
    expect(temps(body)).toHaveLength(0);
    const flat = JSON.stringify(body);
    expect(flat).toContain("__hoist_0");
    expect(flat).toContain("perItem");
  });
});

describe("hoistCallsInScope: control flow", () => {
  it("hoists an if condition call to before the if", () => {
    const body = stmts(
      hoistCallsInScope(
        bodyOf(`
def f(n: number): number {
  if (score(n) > 3) { return 1 }
  return 0
}`),
      ),
    ) as any[];
    expect(body[0].value.functionName).toBe("score");
    expect(body[1].type).toBe("ifElse");
  });

  it("hoists a for iterable call to before the loop", () => {
    const body = stmts(
      hoistCallsInScope(
        bodyOf(`
def f(): number {
  let total = 0
  for (item in getItems()) { total = total + item }
  return total
}`),
      ),
    ) as any[];
    const idx = body.findIndex((n) => n.value?.functionName === "getItems");
    expect(idx).toBeGreaterThanOrEqual(0);
    expect(idx).toBeLessThan(body.findIndex((n) => n.type === "forLoop"));
  });

  it("rewrites a while with a condition call into while(true) + if/else-break", () => {
    const body = hoistCallsInScope(
      bodyOf(`
def f(): number {
  let i = 0
  while (check(i) < 5) { i = i + 1 }
  return i
}`),
    );
    const wl = (stmts(body) as any[]).find((n) => n.type === "whileLoop");
    expect(wl.condition).toMatchObject({ type: "boolean", value: true });
    const wb = stmts(wl.body) as any[];
    expect(wb[0].value.functionName).toBe("check");
    expect(wb[1].type).toBe("ifElse");
    expect(wb[1].thenBody.length).toBeGreaterThan(0);
    expect(wb[1].elseBody[0]).toMatchObject({ type: "keyword", value: "break" });
  });

  it("leaves a call-free while condition untouched", () => {
    const body = hoistCallsInScope(
      bodyOf(`
def f(): number {
  let i = 0
  while (i < 5) { i = i + 1 }
  return i
}`),
    );
    const wl = (stmts(body) as any[]).find((n) => n.type === "whileLoop");
    expect(wl.condition.type).not.toBe("boolean");
  });
});

describe("hoistCallsInScope: boundaries", () => {
  it("lifts a call in a try operand's argument into a try marked as an argument", () => {
    const body = stmts(
      hoistCallsInScope(
        bodyOf(`
def f(url: string): any {
  const t = try parse(fetchBody(url))
  return t
}`),
      ),
    ) as any[];
    expect(temps(body)).toHaveLength(1);
    expect(body[0]).toMatchObject({
      type: "assignment",
      variableName: "__hoist_0",
      value: {
        type: "tryExpression",
        isArgument: true,
        argumentTemps: [],
        call: { type: "functionCall", functionName: "fetchBody" },
      },
    });
    expect(body[1].value).toMatchObject({
      type: "tryExpression",
      argumentTemps: [{ type: "variableName", value: "__hoist_0" }],
      call: {
        functionName: "parse",
        arguments: [
          {
            type: "valueAccess",
            base: { type: "variableName", value: "__hoist_0" },
            chain: [{ kind: "property", name: "value" }],
          },
        ],
      },
    });
    expect(body[1].value.isArgument).toBeUndefined();
  });

  it("hands each lifted argument the temps before it", () => {
    const body = stmts(
      hoistCallsInScope(
        bodyOf(`
def f(): any {
  const t = try add(one(), two())
  return t
}`),
      ),
    ) as any[];
    expect(body[0].value.argumentTemps).toEqual([]);
    expect(body[1].value.argumentTemps).toMatchObject([{ value: "__hoist_0" }]);
    expect(body[2].value.argumentTemps).toMatchObject([
      { value: "__hoist_0" },
      { value: "__hoist_1" },
    ]);
  });

  it("reads an earlier temp through .value inside a later lifted argument", () => {
    const body = stmts(
      hoistCallsInScope(
        bodyOf(`
def f(url: string): any {
  const t = try parse(clean(fetchBody(url)))
  return t
}`),
      ),
    ) as any[];
    expect(body[1].value.call).toMatchObject({
      functionName: "clean",
      arguments: [{ type: "valueAccess", base: { value: "__hoist_0" } }],
    });
  });

  it("leaves a try with no call in its arguments exactly as it was", () => {
    const original = bodyOf(`
def f(url: string): any {
  const t = try parse(url)
  return t
}`);
    expect(hoistCallsInScope(original)).toEqual(original);
  });

  it("lifts the arguments of a try on the left of catch", () => {
    const body = stmts(
      hoistCallsInScope(
        bodyOf(`
def f(url: string): any {
  const t = try parse(fetchBody(url)) catch 0
  return t
}`),
      ),
    ) as any[];
    expect(temps(body)).toHaveLength(1);
    expect(body[1].value.left.argumentTemps).toMatchObject([{ value: "__hoist_0" }]);
  });

  it("leaves a try operand whole when it holds a checked cast, and uses no temp number", () => {
    const body = stmts(
      hoistCallsInScope(
        bodyOf(`
def f(url: string): any {
  const t = try parse(url as string!)
  const u = wrap(clean(url))
  return t
}`),
      ),
    ) as any[];
    expect(body[0].value.argumentTemps).toBeUndefined();
    expect(temps(body).map((temp: any) => temp.variableName)).toEqual(["__hoist_0"]);
  });

  it.each(["approve", "reject", "propagate"])(
    "rewrites a tried call with a call argument under with %s into a handle block",
    (handlerName) => {
      const body = stmts(
        hoistCallsInScope(
          bodyOf(`
def f(url: string): any {
  const t = try parse(fetchBody(url)) with ${handlerName}
  return t
}`),
        ),
      ) as any[];
      expect(body.map((statement) => statement.type)).toEqual(["handleBlock", "returnStatement"]);
      expect(body[0].handler).toEqual({ kind: "functionRef", functionName: handlerName });
      const inner = stmts(body[0].body) as any[];
      expect(inner.map((statement) => statement.variableName)).toEqual(["__hoist_0", "t"]);
      expect(inner[0].value).toMatchObject({ type: "tryExpression", isArgument: true });
      expect(inner[1].value).toMatchObject({
        type: "tryExpression",
        call: { functionName: "parse" },
      });
    },
  );

  it("leaves a tried call with no call argument under with approve untouched", () => {
    const original = bodyOf(`
def f(url: string): any {
  const t = try parse(url) with approve
  return t
}`);
    expect(hoistCallsInScope(original)).toEqual(original);
  });

  it("keeps the call on the left of catch as the statement tail, and lifts its arguments", () => {
    const body = stmts(
      hoistCallsInScope(
        bodyOf(`
def f(x: any): any {
  return risky(deep(x)) catch 0
}`),
      ),
    ) as any[];
    expect(body[0]).toMatchObject({ variableName: "__hoist_0", value: { functionName: "deep" } });
    expect(body[1].value).toMatchObject({ operator: "catch", left: { functionName: "risky" } });
  });

  it("hoists a pipe input but not pipe stages", () => {
    const body = hoistCallsInScope(
      bodyOf(`
def f(x: any): any {
  const piped = load(x) |> clean |> summarize
  return piped
}`),
    );
    // load(x) is the deep-left input of the nested |> chain, so it hoists.
    // Stages stay, and so does the chain: it is the value of an assignment.
    const t = temps(body) as any[];
    expect(t.map((n) => n.value.functionName)).toEqual(["load"]);
    const assigned = (stmts(body) as any[]).find((n) => n.variableName === "piped");
    expect(assigned.value.operator).toBe("|>");
    expect(assigned.value.left.operator).toBe("|>");
  });

  // Only an assigned pipe gets a step for each stage. Returned as it is,
  // the stages would run in one step, and a pause in a later stage would
  // be refused.
  it("makes a returned pipe a temp, so each stage gets a step", () => {
    const body = stmts(
      hoistCallsInScope(
        bodyOf(`
def f(x: any): any {
  return load(x) |> clean |> summarize
}`),
      ),
    ) as any[];
    expect(body.map((n) => n.type)).toEqual(["assignment", "assignment", "returnStatement"]);
    expect(body[0].value.functionName).toBe("load");
    // One temp for the whole chain, not one for each pipe in it.
    expect(body[1].variableName).toBe("__hoist_1");
    expect(body[1].value.operator).toBe("|>");
    expect(body[1].value.right.value).toBe("summarize");
    expect(body[1].value.left.operator).toBe("|>");
    expect(body[1].value.left.left.value).toBe("__hoist_0");
    expect(body[2].value.value).toBe("__hoist_1");
  });

  it("makes a pipe passed as an argument a temp", () => {
    const body = stmts(
      hoistCallsInScope(
        bodyOf(`
def f(x: any): any {
  return show(x |> clean |> summarize)
}`),
      ),
    ) as any[];
    expect(body.map((n) => n.type)).toEqual(["assignment", "returnStatement"]);
    expect(body[0].value.operator).toBe("|>");
    expect(body[1].value.functionName).toBe("show");
    expect(body[1].value.arguments[0].value).toBe("__hoist_0");
  });

  it("fork branches: hoists WITHIN the branch body, nothing crosses out", () => {
    const body = hoistCallsInScope(
      bodyOf(`
def f(): any {
  return fork [expensive(seed(x)) for x in [1, 2]]
}`),
    );
    expect(temps(body)).toHaveLength(0);
    const flat = JSON.stringify(body);
    expect(flat).toContain("__hoist_0");
    expect(flat).toContain("seed");
  });

  it("skips handler bodies entirely; the handle body still hoists", () => {
    const src = `
node main() {
  handle {
    return work(prep(1))
  } with (data) {
    return match(data.effect) {
      _ => approve(annotate(data))
    }
  }
}`;
    const parsed = parseAgency(src, {}, true);
    if (!parsed.success) throw new Error(parsed.message);
    const main = (parsed.result.nodes as any[]).find((n) => n.type === "graphNode");
    const out = hoistCallsInScope(main.body);
    const handle = (stmts(out) as any[]).find((n) => n.type === "handleBlock");
    expect(handle).toBeDefined();
    // Positive: the handle BODY hoisted prep into a temp.
    const handleBodyFlat = JSON.stringify(handle.body);
    expect(handleBodyFlat).toContain("__hoist_");
    expect(handleBodyFlat).toContain("prep");
    // Negative: the with-body subtree is untouched — annotate remains a
    // call argument and no temp name appears anywhere inside it.
    const handlerFlat = JSON.stringify(handle.handler);
    expect(handlerFlat).toContain("annotate");
    expect(handlerFlat).not.toContain("__hoist_");
  });

  it("never lifts a temp out of a with statement", () => {
    const body = stmts(
      hoistCallsInScope(
        bodyOf(`
def f(x: any): any {
  const text = dangerous(prep(x)) with approve
  return text
}`),
      ),
    ) as any[];
    expect(temps(body)).toHaveLength(0);
    expect(body.map((statement) => statement.type)).toEqual(["handleBlock", "returnStatement"]);
  });

  it("thread blocks in value position keep their statements inside", () => {
    // `const msgs = thread { ... }` is a statement-bearing construct in
    // EXPRESSION position. Hoisting its inner calls out of the thread
    // body would run them outside the thread (CI caught this: the
    // thread tests returned []). Bodies of such constructs recurse as
    // statement lists; nothing crosses the boundary.
    const body = hoistCallsInScope(
      bodyOf(`
node main() {
  const msgs = thread {
    const res1: number[] = llm("What are the first 5 prime numbers?")
    const res2: number = llm("Sum them.")
  }
  return msgs
}`),
    );
    expect(temps(body)).toHaveLength(0);
    const assign = (stmts(body) as any[]).find((n) => n.variableName === "msgs");
    const inner = JSON.stringify(assign.value);
    expect(inner).toContain("llm");
    expect(inner).not.toContain("__hoist_");
  });

  it("hoists goto arguments (the node call itself is control flow and stays)", () => {
    const parsed = parseAgency(
      `
node main() {
  goto second(wrap(side(1)))
}

node second(x: number) {
  return x
}`,
      {},
      true,
    );
    if (!parsed.success) throw new Error(parsed.message);
    const main = (parsed.result.nodes as any[]).find(
      (n) => n.type === "graphNode" && n.nodeName !== "second",
    );
    const out = hoistCallsInScope(main.body) as any[];
    const t = temps(out) as any[];
    expect(t.map((n) => n.value.functionName)).toEqual(["side", "wrap"]);
    const g = (stmts(out) as any[]).find((n) => n.type === "gotoStatement");
    expect(g.nodeCall.functionName).toBe("second");
    expect(g.nodeCall.arguments[0]).toMatchObject({ type: "variableName" });
  });

  it("hoists nested calls in match-expression arm values, inside the arm", () => {
    const body = hoistCallsInScope(
      bodyOf(`
def f(x: number): number {
  const r = match(x) {
    1 => big(small(1))
    _ => 0
  }
  return r
}`),
    );
    // The temp for small() lands INSIDE the arm body (conditional-
    // correct), not the enclosing body.
    expect(temps(body)).toHaveLength(0);
    const flat = JSON.stringify(body);
    expect(flat).toContain("__hoist_0");
    expect(flat).toContain("small");
  });

  it("hoists thread named-arg calls to before the thread statement", () => {
    const body = hoistCallsInScope(
      bodyOf(`
node main() {
  thread(label: makeLabel()) {
    const a = llm("hi")
  }
  return "ok"
}`),
    );
    const t = temps(body) as any[];
    expect(t.map((n) => n.value.functionName)).toEqual(["makeLabel"]);
    const th = (stmts(body) as any[]).find((n) => n.type === "messageThread");
    expect(th.label).toMatchObject({ type: "variableName" });
    // The thread BODY is untouched at this level (llm is its statement
    // tail inside the same-frame body).
    expect(JSON.stringify(th.body)).toContain("llm");
  });

  it("hoists a chain base call, and its arguments, out of an access chain", () => {
    const body = hoistCallsInScope(
      bodyOf(`
def f(): string {
  const x = outer(mk(inner()).field)
  return x
}`),
    );
    const t = temps(body) as any[];
    // inner() extracts first, then the base call mk(...) hoists as its
    // own step; the chain applies .field to the temp ref.
    expect(t.map((n) => n.value.functionName ?? n.value.type)).toEqual(["inner", "mk"]);
    const assign = (stmts(body) as any[]).find((n) => n.variableName === "x");
    const chainArg = assign.value.arguments[0];
    expect(chainArg.type).toBe("valueAccess");
    expect(chainArg.base).toMatchObject({ type: "variableName" });
  });

  it("hoists calls in assignment-target index expressions, before the value temps", () => {
    // `arr[pick(i)] = compute(i)`: the index evaluates before the
    // value, so the index temp comes first and the value call stays
    // as the statement tail.
    const body = hoistCallsInScope(
      bodyOf(`
def f(arr: number[], i: number): number {
  arr[pick(i)] = compute(i)
  return arr[0]
}`),
    );
    const t = temps(body) as any[];
    expect(t.map((n) => n.value.functionName)).toEqual(["pick"]);
    const assign = (stmts(body) as any[]).find((n) => n.variableName === "arr");
    expect(assign.accessChain[0].index).toMatchObject({ type: "variableName" });
    expect(assign.value.functionName).toBe("compute");
  });

  it("is idempotent, including the while rewrite", () => {
    const once = hoistCallsInScope(
      bodyOf(`
def f(n: number): number {
  if (score(n) > 3) { return outer(inner(1)) }
  let i = 0
  while (check(i) < 5) { i = i + weigh(scale(i)) }
  return 0
}`),
    );
    const twice = hoistCallsInScope(once);
    expect(JSON.stringify(twice)).toBe(JSON.stringify(once));
  });
});

describe("fixture shape pins (S6): the flagship fixtures exercise hoisted shapes", () => {
  // The resume-regression fixtures only prove anything if their llm
  // options argument actually becomes a hoisted temp. Pinning that here
  // makes the guarantee permanent — a one-time unwire-and-rerun proves
  // it once, this proves it on every CI run.
  it("resume-regression-args: the llm options argument is a __hoist temp reference", () => {
    const src = readFileSync(
      new URL("../../tests/agency/hoist/resume-regression-args.agency", import.meta.url),
      "utf8",
    );
    const parsed = parseAgency(src, {}, true);
    if (!parsed.success) throw new Error(parsed.message);
    const main = (parsed.result.nodes as any[]).find((n) => n.type === "graphNode");
    const out = hoistCallsInScope(main.body) as any[];
    const t = temps(out) as any[];
    expect(t).toHaveLength(1);
    expect(t[0].value.functionName).toBe("myOptions");
    const llmStmt = (stmts(out) as any[]).find((n) => n.value?.functionName === "llm");
    const optionsArg = llmStmt.value.arguments[1];
    expect(optionsArg).toMatchObject({ type: "variableName", value: t[0].variableName });
  });
});

describe("checked casts", () => {
  /** The hoisted body of the one function in `src`, printed back as Agency. */
  const hoisted = (src: string): string =>
    new AgencyGenerator().generate({
      type: "agencyProgram",
      nodes: hoistCallsInScope(bodyOf(src)),
    } as unknown as AgencyProgram).output;

  it("lifts a checked cast out of a call argument, before the call beside it", () => {
    const out = hoisted(`node main() {\n  const r = greet(x as Asked!, fetchThing())\n}`);
    expect(out).toContain("const __hoist_0 = x as Asked!");
    expect(out).toContain("const __hoist_1 = fetchThing()");
    expect(out).toContain("greet(__hoist_0, __hoist_1)");
  });

  it("leaves a checked cast that is the whole value of a declaration", () => {
    const out = hoisted(`node main() {\n  const p = x as Asked!\n}`);
    expect(out).not.toContain("__hoist_");
  });

  it("lifts the call inside a cast, and the checked cast around it", () => {
    const out = hoisted(`node main() {\n  const r = use(foo() as Asked!)\n}`);
    expect(out).toContain("const __hoist_0 = foo()");
    expect(out).toContain("const __hoist_1 = __hoist_0 as Asked!");
  });

  it("does not lift an unchecked cast, and still lifts the call inside it", () => {
    const out = hoisted(`node main() {\n  const r = use(foo() as Asked)\n}`);
    expect(out).toContain("const __hoist_0 = foo()");
    expect(out).toContain("use(__hoist_0 as Asked)");
  });

  it("rewrites a while loop whose condition holds a checked cast", () => {
    const out = hoisted(`node main() {\n  while (isSuccess(x as Asked!)) {\n    step()\n  }\n}`);
    expect(out).toContain("while (true)");
    expect(out).toContain("x as Asked!");
    expect(out).toContain("break");
  });

  it("keeps a lifted cast inside its handle block", () => {
    const out = hoisted(
      `node main() {\n  handle {\n    const r = use(x as Asked!)\n  } with approve\n}`,
    );
    const handleStart = out.indexOf("handle {");
    expect(handleStart).toBeGreaterThan(-1);
    expect(out.indexOf("__hoist_0 = x as Asked!")).toBeGreaterThan(handleStart);
  });
});

describe("hoistCallsInScope: the ? operator", () => {
  const ref = (value: string) => ({ type: "variableName", value });
  const valueOf = (temp: string) => ({
    type: "valueAccess",
    base: ref(temp),
    chain: [{ kind: "property", name: "value" }],
  });

  it("lowers const x = foo()? to a temp, a guard, and a value read", () => {
    const body = lowered(`
def f(): Result {
  const x = foo()?
  return success(x)
}`);
    expect(body.map((n) => n.type)).toEqual([
      "assignment",
      "assignment",
      "ifElse",
      "assignment",
      "returnStatement",
    ]);
    expect(body[0]).toMatchObject({ variableName: "__hoist_0", value: { functionName: "foo" } });
    expect(body[1]).toMatchObject({
      variableName: "__hoist_1",
      value: { type: "functionCall", functionName: "isFailure", arguments: [ref("__hoist_0")] },
    });
    expect(body[2].condition).toMatchObject(ref("__hoist_1"));
    expect(body[2].thenBody).toHaveLength(1);
    expect(body[2].thenBody[0]).toMatchObject({ type: "returnStatement", value: ref("__hoist_0") });
    expect(body[2].elseBody).toBeUndefined();
    expect(body[3]).toMatchObject({ variableName: "x", value: valueOf("__hoist_0") });
  });

  it("splits a()?.b()? into two temps and two guards in order", () => {
    const body = lowered(`
def f(): Result {
  const x = a()?.b()?
  return success(x)
}`);
    expect(body.map((n) => n.type)).toEqual([
      "assignment",
      "assignment",
      "ifElse",
      "assignment",
      "assignment",
      "ifElse",
      "assignment",
      "returnStatement",
    ]);
    expect(body[0]).toMatchObject({ variableName: "__hoist_0", value: { functionName: "a" } });
    expect(body[3]).toMatchObject({
      variableName: "__hoist_2",
      value: {
        type: "valueAccess",
        base: ref("__hoist_0"),
        chain: [
          { kind: "property", name: "value" },
          { kind: "methodCall", functionCall: { functionName: "b" } },
        ],
      },
    });
    expect(body[4]).toMatchObject({
      variableName: "__hoist_3",
      value: { functionName: "isFailure", arguments: [ref("__hoist_2")] },
    });
    expect(body[5].thenBody[0]).toMatchObject({ type: "returnStatement", value: ref("__hoist_2") });
    expect(body[6]).toMatchObject({ variableName: "x", value: valueOf("__hoist_2") });
  });

  it("keeps a trailing property access inline: foo()?.name", () => {
    const body = lowered(`
def f(): Result {
  const x = foo()?.name
  return success(x)
}`);
    expect(body.map((n) => n.type)).toEqual([
      "assignment",
      "assignment",
      "ifElse",
      "assignment",
      "returnStatement",
    ]);
    expect(body[3].value).toMatchObject({
      type: "valueAccess",
      base: ref("__hoist_0"),
      chain: [
        { kind: "property", name: "value" },
        { kind: "property", name: "name" },
      ],
    });
  });

  it("a trailing method call at the statement tail stays inline: const x = foo()?.name.trim()", () => {
    const body = lowered(`
def f(): Result {
  const x = foo()?.name.trim()
  return success(x)
}`);
    expect(body.map((n) => n.type)).toEqual([
      "assignment",
      "assignment",
      "ifElse",
      "assignment",
      "returnStatement",
    ]);
    expect(body[3]).toMatchObject({
      variableName: "x",
      value: {
        type: "valueAccess",
        base: ref("__hoist_0"),
        chain: [
          { kind: "property", name: "value" },
          { kind: "property", name: "name" },
          { kind: "methodCall", functionCall: { functionName: "trim" } },
        ],
      },
    });
  });

  it("a trailing method call in argument position hoists as a unit: g(foo()?.name.trim())", () => {
    const body = lowered(`
def f(): Result {
  const x = g(foo()?.name.trim())
  return success(x)
}`);
    expect(body.map((n) => n.type)).toEqual([
      "assignment",
      "assignment",
      "ifElse",
      "assignment",
      "assignment",
      "returnStatement",
    ]);
    expect(body[3]).toMatchObject({
      variableName: "__hoist_2",
      value: { type: "valueAccess", base: ref("__hoist_0") },
    });
    expect(body[4]).toMatchObject({
      variableName: "x",
      value: { functionName: "g", arguments: [ref("__hoist_2")] },
    });
  });

  it("lowers a bare statement foo(bar())?", () => {
    const body = lowered(`
def f(): Result {
  foo(bar())?
  return success(1)
}`);
    expect(body.map((n) => n.type)).toEqual([
      "assignment",
      "assignment",
      "assignment",
      "ifElse",
      "valueAccess",
      "returnStatement",
    ]);
    expect(body[0]).toMatchObject({ variableName: "__hoist_0", value: { functionName: "bar" } });
    expect(body[1]).toMatchObject({
      variableName: "__hoist_1",
      value: { functionName: "foo", arguments: [ref("__hoist_0")] },
    });
    expect(body[3].thenBody[0]).toMatchObject({ type: "returnStatement", value: ref("__hoist_1") });
    expect(body[4]).toMatchObject(valueOf("__hoist_1"));
  });

  it("lowers let and reassignment the same way", () => {
    const body = lowered(`
def f(): Result {
  let x = foo()?
  x = bar()?
  return success(x)
}`);
    expect(body.map((n) => n.type)).toEqual([
      "assignment",
      "assignment",
      "ifElse",
      "assignment",
      "assignment",
      "assignment",
      "ifElse",
      "assignment",
      "returnStatement",
    ]);
    expect(body[3]).toMatchObject({
      declKind: "let",
      variableName: "x",
      value: valueOf("__hoist_0"),
    });
    expect(body[7]).toMatchObject({ variableName: "x", value: valueOf("__hoist_2") });
    expect(body[7].declKind).toBeUndefined();
  });

  it("lowers a compound assignment: n += count()?", () => {
    const body = lowered(`
def f(): Result {
  let n = 0
  n += count()?
  return success(n)
}`);
    expect(body.map((n) => n.type)).toEqual([
      "assignment",
      "assignment",
      "assignment",
      "ifElse",
      "binOpExpression",
      "returnStatement",
    ]);
  });

  it("lowers a destructuring declaration: const { a, b } = pair()?", () => {
    // Destructuring lowers at parse time to a `__tmp_N` plus one assignment
    // per field; the `?` sits on the `__tmp_N` statement's value.
    const body = lowered(`
def f(): Result {
  const { a, b } = pair()?
  return success(a)
}`);
    expect(body.map((n) => n.type)).toEqual([
      "assignment",
      "assignment",
      "ifElse",
      "assignment",
      "assignment",
      "assignment",
      "returnStatement",
    ]);
    expect(body[3].value).toMatchObject(valueOf("__hoist_0"));
    expect(body[4]).toMatchObject({ variableName: "a" });
    expect(body[5]).toMatchObject({ variableName: "b" });
  });

  it("hoists the operand of return foo()?", () => {
    const body = lowered(`
def f(): Result {
  return foo()?
}`);
    expect(body.map((n) => n.type)).toEqual([
      "assignment",
      "assignment",
      "ifElse",
      "returnStatement",
    ]);
    expect(body[3].value).toMatchObject(valueOf("__hoist_0"));
  });

  it("hoists arguments before the operand: foo(bar())?", () => {
    const body = lowered(`
def f(): Result {
  const x = foo(bar())?
  return success(x)
}`);
    expect(body[0]).toMatchObject({ variableName: "__hoist_0", value: { functionName: "bar" } });
    expect(body[1]).toMatchObject({
      variableName: "__hoist_1",
      value: { functionName: "foo", arguments: [ref("__hoist_0")] },
    });
    expect(body[2]).toMatchObject({
      variableName: "__hoist_2",
      value: { functionName: "isFailure", arguments: [ref("__hoist_1")] },
    });
  });

  it("copies the operand loc onto every emitted statement", () => {
    const body = lowered(`
def f(): Result {
  const x = foo()?
  return success(x)
}`);
    const loc = body[0].loc;
    expect(loc).toBeDefined();
    expect(body[1].loc).toEqual(loc);
    expect(body[2].loc).toEqual(loc);
    expect(body[2].thenBody[0].loc).toEqual(loc);
  });

  it("uses a fresh counter inside a block argument", () => {
    const body = lowered(`
def f(): Result {
  const ys = map(xs) as x {
    return g(x)?
  }
  return success(ys)
}`);
    const block = body[0].value.block.body.filter((n: any) => n.type !== "newLine");
    expect(block[0]).toMatchObject({ variableName: "__hoist_0", value: { functionName: "g" } });
    expect(block.map((n: any) => n.type)).toEqual([
      "assignment",
      "assignment",
      "ifElse",
      "returnStatement",
    ]);
  });

  it("does not mutate its input", () => {
    const original = bodyOf(`
def f(): Result {
  const x = a()?.b()?
  return success(x)
}`);
    const snapshot = JSON.stringify(original);
    hoistCallsInScope(original);
    expect(JSON.stringify(original)).toBe(snapshot);
  });
});

describe("hoistCallsInScope: a call in an argument under with", () => {
  it.each([
    ["an assignment", "const r = use(target())", "assignment"],
    ["a return", "return use(target())", "returnStatement"],
    ["a bare call", "use(target())", "functionCall"],
  ])("puts the temp and %s in one handle block", (_name, statement, kind) => {
    const body = lowered(`def f(): any {\n  ${statement} with reject\n  return 1\n}`);
    expect(body[0]).toMatchObject({
      type: "handleBlock",
      handler: { kind: "functionRef", functionName: "reject" },
    });
    const inner = stmts(body[0].body) as any[];
    expect(inner.map((node) => node.type)).toEqual(["assignment", kind]);
    expect(inner[0]).toMatchObject({
      variableName: "__hoist_0",
      value: { functionName: "target" },
    });
  });

  it.each(["approve", "reject", "propagate"])("keeps the handler: %s", (handlerName) => {
    const body = lowered(`def f(): any {\n  use(target()) with ${handlerName}\n  return 1\n}`);
    expect(body[0].handler).toEqual({ kind: "functionRef", functionName: handlerName });
  });

  it("keeps the statements of an operator inside the handle block", () => {
    const body = lowered(`
def f(a: any): any {
  const r = a && use(target()) with approve
  return r
}`);
    expect(body[0].type).toBe("handleBlock");
    expect((stmts(body[0].body) as any[]).map((n) => n.type)).toEqual([
      "assignment",
      "ifElse",
      "assignment",
    ]);
  });

  it("lowers a block body and keeps the with statement", () => {
    const body = lowered(`
def f(xs: any): any {
  const r = map(xs) as x {
    return use(target())
  } with approve
  return r
}`);
    expect(body[0].type).toBe("withModifier");
    const block = stmts(body[0].statement.value.block.body) as any[];
    expect(block[0]).toMatchObject({
      variableName: "__hoist_0",
      value: { functionName: "target" },
    });
  });
});

describe("hoistCallsInScope: the ? operator under with", () => {
  it("expands const x = foo()? with approve into a handle block", () => {
    const body = lowered(`
def f(): Result {
  const x = foo()? with approve
  return success(x)
}`);
    expect(body.map((n) => n.type)).toEqual(["handleBlock", "returnStatement"]);
    expect(body[0].handler).toEqual({ kind: "functionRef", functionName: "approve" });
    expect(stmts(body[0].body).map((n: any) => n.type)).toEqual([
      "assignment",
      "assignment",
      "ifElse",
      "assignment",
    ]);
  });

  it("keeps every temp inside the handle block: foo(bar())? with approve", () => {
    const body = lowered(`
def f(): Result {
  const x = foo(bar())? with approve
  return success(x)
}`);
    expect(body[0].type).toBe("handleBlock");
    const inner = stmts(body[0].body) as any[];
    expect(inner[0]).toMatchObject({ variableName: "__hoist_0", value: { functionName: "bar" } });
    expect(inner[1]).toMatchObject({ variableName: "__hoist_1", value: { functionName: "foo" } });
  });

  it("leaves a with statement that lowers to itself as it was", () => {
    const original = bodyOf(`
def f(a: any): Result {
  use(a) with approve
  const r = use(a) with reject
  return use(r) with propagate
}`);
    expect(hoistCallsInScope(original)).toEqual(original);
  });

  it.each(["reject", "propagate"])("preserves %s", (handlerName) => {
    const body = lowered(`
def f(): Result {
  const x = foo()? with ${handlerName}
  return success(x)
}`);
    expect(body[0]).toMatchObject({
      type: "handleBlock",
      handler: { kind: "functionRef", functionName: handlerName },
    });
  });
});

/** The body as text, one line per statement, so that a test can state the
 *  whole result. */
function shown(source: string): string[] {
  const show = (nodes: any[], indent: string): string[] =>
    (stmts(nodes) as any[]).flatMap((node) => {
      if (node.type === "ifElse") {
        return [
          `${indent}if (${expressionToString(node.condition)}) {`,
          ...show(node.thenBody, `${indent}  `),
          ...(node.elseBody ? [`${indent}} else {`, ...show(node.elseBody, `${indent}  `)] : []),
          `${indent}}`,
        ];
      }
      if (node.type === "whileLoop") {
        return [
          `${indent}while (${expressionToString(node.condition)}) {`,
          ...show(node.body, `${indent}  `),
          `${indent}}`,
        ];
      }
      if (node.type === "assignment") {
        const keyword = node.declKind ? `${node.declKind} ` : "";
        return [`${indent}${keyword}${node.variableName} = ${showValue(node.value)}`];
      }
      if (node.type === "returnStatement") {
        return [`${indent}return ${showValue(node.value)}`];
      }
      if (node.type === "keyword") {
        return [`${indent}${node.value}`];
      }
      return [`${indent}${showValue(node)}`];
    });
  return show(lowered(source), "");
}

/** A tried value, with the temps that must not have thrown before it runs. */
function showValue(value: any): string {
  if (value.type !== "tryExpression") {
    return expressionToString(value);
  }
  const kind = value.isArgument ? "try-argument" : "try";
  const earlier = (value.argumentTemps ?? []).map(expressionToString).join(", ");
  return `${kind}[${earlier}] ${showValue(value.call)}`;
}

describe("an operator with a call on its right becomes statements", () => {
  it("&&: a chain works in one temp", () => {
    expect(
      shown(`def f(ready: any): any {\n  const r = ready && load() && confirm(id())\n}`),
    ).toEqual([
      "let __hoist_0 = ready",
      "if (__hoist_0) {",
      "  __hoist_0 = load()",
      "}",
      "if (__hoist_0) {",
      "  const __hoist_1 = id()",
      "  __hoist_0 = confirm(__hoist_1)",
      "}",
      "const r = __hoist_0",
    ]);
  });

  it("||: the right side goes in the else", () => {
    expect(shown(`def f(a: any): any {\n  return a || load()\n}`)).toEqual([
      "let __hoist_0 = a",
      "if (__hoist_0) {",
      "} else {",
      "  __hoist_0 = load()",
      "}",
      "return __hoist_0",
    ]);
  });

  it("??: the right side runs on null", () => {
    expect(shown(`def f(a: any): any {\n  return a ?? load()\n}`)).toEqual([
      "let __hoist_0 = a",
      "if (__hoist_0 == null) {",
      "  __hoist_0 = load()",
      "}",
      "return __hoist_0",
    ]);
  });

  it("catch: the fallback runs on a failure, and a success gives its value", () => {
    expect(shown(`def f(): any {\n  return load() catch ask()\n}`)).toEqual([
      "let __hoist_0 = load()",
      "const __hoist_1 = isFailure(__hoist_0)",
      "if (__hoist_1) {",
      "  __hoist_0 = ask()",
      "} else {",
      "  __hoist_0 = __hoist_0 catch null",
      "}",
      "return __hoist_0",
    ]);
  });

  it("one operator inside another", () => {
    expect(shown(`def f(a: any): any {\n  return a && (isAdmin() || ask())\n}`)).toEqual([
      "let __hoist_0 = a",
      "if (__hoist_0) {",
      "  __hoist_0 = isAdmin()",
      "  if (__hoist_0) {",
      "  } else {",
      "    __hoist_0 = ask()",
      "  }",
      "}",
      "return __hoist_0",
    ]);
  });

  it("a while condition is worked out on every round", () => {
    expect(shown(`def f(a: any): any {\n  while (a && more()) {\n    step()\n  }\n}`)).toEqual([
      "while (true) {",
      "  let __hoist_0 = a",
      "  if (__hoist_0) {",
      "    __hoist_0 = more()",
      "  }",
      "  if (__hoist_0) {",
      "    step()",
      "  } else {",
      "    break",
      "  }",
      "}",
    ]);
  });

  it("as a statement of its own, the value is dropped", () => {
    expect(shown(`def f(a: any): any {\n  a && send()\n}`)).toEqual([
      "let __hoist_0 = a",
      "if (__hoist_0) {",
      "  __hoist_0 = send()",
      "}",
    ]);
  });

  it.each([
    "return a && b",
    "return a ?? b.name",
    "return load() catch 0",
    "a ??= load(id())",
    "total += load()",
  ])("leaves `%s` as it is", (line) => {
    const original = bodyOf(`def f(a: any, b: any): any {\n  ${line}\n}`);
    expect(hoistCallsInScope(original)).toEqual(original);
  });

  it("running the pass again changes nothing", () => {
    const once = lowered(
      `def f(a: any): any {\n  const r = use(a && load(), load() catch ask())\n  a && send()\n}`,
    );
    expect(hoistCallsInScope(once)).toEqual(once);
  });

  it("every statement it makes has a position", () => {
    const missing = lowered(`def f(a: any): any {\n  return a && load() catch ask()\n}`).filter(
      (node) => node.loc === undefined,
    );
    expect(missing).toEqual([]);
  });

  it("in a tried call, every part stays inside the try", () => {
    expect(shown(`def f(a: any): any {\n  const r = try send(load(), a && load(id()))\n}`)).toEqual(
      [
        "const __hoist_0 = try-argument[] load()",
        "let __hoist_1 = try-argument[__hoist_0] a",
        "if (__hoist_1.value) {",
        "  const __hoist_2 = try-argument[__hoist_0, __hoist_1] id()",
        "  __hoist_1 = try-argument[__hoist_0, __hoist_1, __hoist_2] load(__hoist_2.value)",
        "}",
        "const r = try[__hoist_0, __hoist_1] send(__hoist_0.value, __hoist_1.value)",
      ],
    );
  });

  it("a try in an argument of a try is wrapped once by each", () => {
    expect(shown(`def f(url: any): any {\n  const r = try parse(try load(clean(url)))\n}`)).toEqual(
      [
        "const __hoist_0 = try-argument[] try-argument[] clean(url)",
        "const __hoist_1 = try-argument[__hoist_0] try[__hoist_0.value] load(__hoist_0.value.value)",
        "const r = try[__hoist_0, __hoist_1] parse(__hoist_1.value)",
      ],
    );
  });
});

describe("a call through a value is lifted like any call", () => {
  it.each(["asks[0]()", "pick()()", "ask.partial(n: 1)()"])("%s in an argument", (call) => {
    const body = lowered(`def f(asks: any): any {\n  return use(${call}, 1)\n}`);
    const last = body[body.length - 1];
    expect(last.value.arguments[0]).toMatchObject({ type: "variableName" });
  });
});
