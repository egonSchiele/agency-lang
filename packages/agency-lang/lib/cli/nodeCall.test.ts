import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { recordNodeCall, type CompiledProgram, type NodeCall } from "./nodeCall.js";
import { safeDeleteDirectoryWithin } from "../utils.js";

describe("recordNodeCall", () => {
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
    await recordNodeCall(program, {
      nodeName: "asks",
      args: {},
      ignoreScriptedApprovals: false,
      resultsFile,
      ...overrides,
    });
    return ending().result.data;
  }

  const ending = () => JSON.parse(fs.readFileSync(resultsFile, "utf-8"));

  it("always passes empty options after the node's own parameters", async () => {
    expect(await call({ nodeName: "echo", args: { a: 1, b: 2 } })).toEqual([1, 2, {}]);
  });

  it("refuses an export that is not a node, and lists the nodes", async () => {
    await expect(call({ nodeName: "notANode" })).rejects.toThrow(
      'There is no node "notANode" in the compiled program. Its nodes are: echo, asks.',
    );
    await expect(call({ nodeName: "approve" })).rejects.toThrow(/There is no node "approve"/);
    expect(ending()).toEqual({
      ended: "stopped",
      by: "runner",
      error: expect.stringContaining('There is no node "approve"'),
    });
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

  it("records a node that returned, and one that paused", async () => {
    await call({ nodeName: "echo" });
    expect(ending().ended).toBe("returned");
    await call({});
    expect(ending().ended).toBe("paused");
  });

  it("records what stopped the call, and still throws", async () => {
    const overBudget = Object.assign(new Error("over budget"), {
      agencyCause: { kind: "guardTrip" },
    });
    program.__stopsNodeParams = ["error"];
    program.stops = async (error: unknown) => {
      throw error;
    };
    const stop = (args: unknown[]) => call({ nodeName: "stops", args });

    await expect(stop([new Error("kaboom")])).rejects.toThrow("kaboom");
    expect(ending()).toEqual({ ended: "stopped", by: "program", error: "kaboom" });
    await expect(stop([overBudget])).rejects.toThrow("over budget");
    expect(ending()).toEqual({ ended: "stopped", by: "budget", error: "over budget" });
    await expect(stop([1, 2])).rejects.toThrow("takes 1 argument(s)");
    expect(ending().by).toBe("runner");
    await expect(call({ interruptHandlers: [] })).rejects.toThrow("Unexpected interrupt");
    expect(ending().by).toBe("runner");
  });
});
