import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { bindNodeArgs, runNodeCall, type CompiledProgram, type NodeCall } from "./nodeCall.js";
import { safeDeleteDirectoryWithin } from "../utils.js";

describe("bindNodeArgs", () => {
  it("puts named arguments in parameter order", () => {
    expect(bindNodeArgs("add", ["a", "b"], { b: 2, a: 1 })).toEqual([1, 2]);
  });

  it("leaves a missing argument undefined, so its default applies", () => {
    expect(bindNodeArgs("add", ["a", "b"], { b: 2 })).toEqual([undefined, 2]);
    expect(bindNodeArgs("add", ["a", "b"], [1])).toEqual([1, undefined]);
  });

  it("keeps null, which is a value and does not trigger a default", () => {
    expect(bindNodeArgs("add", ["a"], { a: null })).toEqual([null]);
  });

  it("does not read a missing argument from Object.prototype", () => {
    expect(bindNodeArgs("make", ["constructor"], {})).toEqual([undefined]);
  });

  it("refuses a name the node does not have, and lists the ones it does", () => {
    expect(() => bindNodeArgs("add", ["a", "b"], { c: 3 })).toThrow(
      'Node "add" has no parameter "c". Its parameters are: a, b.',
    );
    expect(() => bindNodeArgs("main", [], { policy: {} })).toThrow(/It takes none/);
  });

  it("refuses more values than the node has parameters", () => {
    expect(() => bindNodeArgs("main", [], [{ policy: {} }])).toThrow(
      'Node "main" takes 0 argument(s), but the call passes 1.',
    );
  });
});

describe("runNodeCall", () => {
  let dir: string;
  let resultsFile: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "node-call-"));
    resultsFile = path.join(dir, "results.json");
  });
  afterEach(() => {
    safeDeleteDirectoryWithin(os.tmpdir(), dir);
  });

  const interrupt = { message: "Really?" };

  /** A program whose `echo` returns what it was called with, and whose `asks`
   *  raises one interrupt and returns the answer. */
  const program: CompiledProgram = {
    hasInterrupts: (data) => Array.isArray(data) && data[0] === interrupt,
    approve: (value) => ({ type: "approve", value }),
    reject: (value) => ({ type: "reject", value }),
    respondToInterrupts: async (_interrupts, responses) => ({ data: responses }),
    __echoNodeParams: ["a", "b"],
    echo: async (...args: unknown[]) => ({ data: args }),
    __asksNodeParams: [],
    asks: async () => ({ data: [interrupt] }),
    notANode: async () => ({ data: "called" }),
  };

  async function call(overrides: Partial<NodeCall>): Promise<unknown> {
    await runNodeCall(program, {
      nodeName: "asks",
      args: {},
      ignoreScriptedApprovals: false,
      resultsFile,
      ...overrides,
    });
    return JSON.parse(fs.readFileSync(resultsFile, "utf-8")).data;
  }

  it("always passes empty options after the node's own parameters", async () => {
    expect(await call({ nodeName: "echo", args: { a: 1, b: 2 } })).toEqual([1, 2, {}]);
  });

  it("refuses an export that is not a node, and lists the nodes", async () => {
    await expect(call({ nodeName: "notANode" })).rejects.toThrow(
      'There is no node "notANode" in the compiled program. Its nodes are: echo, asks.',
    );
    await expect(call({ nodeName: "approve" })).rejects.toThrow(/There is no node "approve"/);
    expect(fs.existsSync(resultsFile)).toBe(false);
  });

  it("answers an interrupt with the next handler", async () => {
    const interruptHandlers = [{ action: "resolve" as const, resolvedValue: 7 }];
    expect(await call({ interruptHandlers })).toEqual([{ type: "approve", value: 7 }]);
  });

  it("rejects where a handler approves, when scripted approvals do not count", async () => {
    const interruptHandlers = [{ action: "approve" as const }];
    expect(await call({ interruptHandlers, ignoreScriptedApprovals: true })).toEqual([
      { type: "reject", value: expect.stringContaining("does not count under --agency-only") },
    ]);
  });

  it("fails on a message that differs, a missing handler, and an unused one", async () => {
    const approve = { action: "approve" as const };
    await expect(
      call({ interruptHandlers: [{ ...approve, expectedMessage: "Other?" }] }),
    ).rejects.toThrow(/Interrupt #1 message mismatch/);
    await expect(call({ interruptHandlers: [] })).rejects.toThrow(/Unexpected interrupt #1/);
    await expect(call({ interruptHandlers: [approve, approve] })).rejects.toThrow(
      "Expected 2 interrupts but only 1 occurred.",
    );
  });
});
