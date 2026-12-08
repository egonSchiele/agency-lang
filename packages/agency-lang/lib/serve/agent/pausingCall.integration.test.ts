// A tool another agent calls runs inside `__callOffered`, the node the
// compiler adds to a file with `public node tools`. These tests call that
// node the way the agent handler does, and answer what it pauses on with
// the compiled module's own resume function.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Policy } from "../../runtime/policy.js";
import { OFFERED_CALL_NODE } from "../../runtime/blockNames.js";
import { loadCompiledModule } from "../loadCompiledModule.js";
import { compileFixtures, removeFixtures, type Fixture } from "./agentTestHelpers.js";

const SOURCE = [
  'import { Caller } from "std::connect"',
  "",
  "let started: string[] = []",
  "",
  'callback("onFunctionStart") as data {',
  "  started.push(data.functionName)",
  "}",
  "",
  "def needsApproval(what: string): string {",
  '  """',
  '  Raise an interrupt, and return "done" when it is approved.',
  '  """',
  '  raise app::confirm("proceed?", { what: what })',
  '  return "done " + what',
  "}",
  "",
  "def selfApproved(): string {",
  '  """',
  "  Raise an interrupt that this function's own handler approves.",
  '  """',
  "  handle {",
  '    raise app::confirm("proceed?", { what: "own" })',
  "  } with approve",
  '  return "done"',
  "}",
  "",
  "def asksForAValue(): string {",
  '  """',
  "  Raise an interrupt whose answer is a value.",
  '  """',
  '  const answer = raise app::ask("which one?")',
  '  return "got " + answer',
  "}",
  "",
  "def twice(what: string): string {",
  '  """',
  "  Raise two interrupts, one after the other.",
  '  """',
  '  raise app::confirm("first?", { what: what })',
  '  raise app::confirm("second?", { what: what })',
  '  return "both " + what',
  "}",
  "",
  "def whoStarted(): string[] {",
  '  """',
  "  The functions the top-level callback has seen start.",
  '  """',
  "  return started",
  "}",
  "",
  "public node tools(caller: Caller) {",
  '  return [needsApproval, selfApproved, asksForAValue, twice, whoStarted, needsApproval.partial(what: "bound").rename("bound")]',
  "}",
  "",
].join("\n");

const NO_TOOLS = ["node main() {", '  return "hi"', "}", ""].join("\n");

type Outcome = { status: string; value?: { data?: unknown }; error?: unknown };
type Interrupt = { effect: string; message: string; data: Record<string, unknown> };
type Named = { name: string };

describe("a tool call that pauses", () => {
  let fixture: Fixture;
  let exportsOf: Record<string, any>;
  let plain: Record<string, any>;

  beforeAll(async () => {
    fixture = compileFixtures("agent-pausing-call", { offering: SOURCE, plain: NO_TOOLS });
    exportsOf = await loadCompiledModule(fixture.compiledPath("offering"), "1", "test");
    plain = await loadCompiledModule(fixture.compiledPath("plain"), "1", "test");
  });

  afterAll(() => {
    removeFixtures(fixture);
  });

  const caller = {
    name: "perry",
    verified: false,
    sameUser: false,
    address: "127.0.0.1",
    callback: null,
  };

  async function offered(name: string, policy: Policy = {}) {
    const listed: Outcome = await exportsOf.__invokeNodeForServe("tools", { caller }, { policy });
    const tools = listed.value?.data as Named[];
    return tools.find((tool) => tool.name === name);
  }

  async function call(name: string, args: Record<string, unknown>, policy: Policy = {}) {
    const tool = await offered(name, policy);
    const outcome: Outcome = await exportsOf.__invokeNodeForServe(
      OFFERED_CALL_NODE,
      { tool, args },
      { policy },
    );
    if (outcome.status === "threw") {
      throw outcome.error;
    }
    return outcome.value?.data;
  }

  async function answer(interrupts: unknown, response: unknown, policy: Policy = {}) {
    const outcome: Outcome = await exportsOf.__respondToInterruptsForServe(interrupts, [response], {
      invocation: { policy },
    });
    if (outcome.status === "threw") {
      throw outcome.error;
    }
    return outcome.value?.data;
  }

  it("pauses on an interrupt nothing settled, and returns it", async () => {
    const data = await call("needsApproval", { what: "x" });
    expect(exportsOf.hasInterrupts(data)).toBe(true);
    const [interrupt] = data as Interrupt[];
    expect(interrupt.effect).toBe("app::confirm");
    expect(interrupt.data).toEqual({ what: "x" });
  });

  it("finishes the tool when the interrupt is approved", async () => {
    const data = await call("needsApproval", { what: "x" });
    expect(await answer(data, exportsOf.approve())).toBe("done x");
  });

  it("fails the tool when the interrupt is rejected", async () => {
    const data = await call("needsApproval", { what: "x" });
    const result = (await answer(data, exportsOf.reject())) as { success: boolean };
    expect(result.success).toBe(false);
  });

  it("resumes from interrupts that were written out and read back", async () => {
    const data = await call("needsApproval", { what: "x" });
    const readBack = JSON.parse(JSON.stringify(data));
    expect(await answer(readBack, exportsOf.approve())).toBe("done x");
  });

  it("does not pause when the program's own handler approves", async () => {
    expect(await call("selfApproved", {})).toBe("done");
  });

  it("does not pause when a policy rule approves", async () => {
    const policy: Policy = { "app::confirm": [{ action: "approve" }] };
    expect(await call("needsApproval", { what: "x" }, policy)).toBe("done x");
  });

  it("does not pause when a policy rule rejects", async () => {
    const policy: Policy = { "app::confirm": [{ action: "reject" }] };
    const data = await call("needsApproval", { what: "x" }, policy);
    expect(exportsOf.hasInterrupts(data)).toBe(false);
    expect((data as { success: boolean }).success).toBe(false);
  });

  it("keeps an argument the program bound", async () => {
    const data = await call("bound", {});
    expect((data as Interrupt[])[0].data).toEqual({ what: "bound" });
    expect(await answer(data, exportsOf.approve())).toBe("done bound");
  });

  it("gives the tool the value an approval carries", async () => {
    const data = await call("asksForAValue", {});
    expect(await answer(data, exportsOf.approve("blue"))).toBe("got blue");
  });

  it("pauses again on a second interrupt", async () => {
    const first = await call("twice", { what: "x" });
    const second = await answer(first, exportsOf.approve());
    expect(exportsOf.hasInterrupts(second)).toBe(true);
    expect((second as Interrupt[])[0].message).toBe("second?");
    expect(await answer(second, exportsOf.approve())).toBe("both x");
  });

  it("runs the program's own top-level callbacks", async () => {
    expect(await call("whoStarted", {})).toContain("whoStarted");
  });

  describe("the node itself", () => {
    it("is named in the compiled file, and is not a public node", () => {
      expect(exportsOf.__offeredCallNode).toBe(OFFERED_CALL_NODE);
      expect(exportsOf.__publicNodes).toEqual(["tools"]);
    });

    it("is not added to a program with no public tools node", () => {
      expect(plain.__offeredCallNode).toBeUndefined();
    });
  });
});
