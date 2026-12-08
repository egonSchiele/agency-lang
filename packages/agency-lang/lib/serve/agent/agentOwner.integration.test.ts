// Asking the owner of the offering agent: a tool another agent called
// pauses on an interrupt nobody settled, the host is told, and the host's
// answer resumes it. The caller only ever sees the reply.
import * as fs from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Policy } from "../../runtime/policy.js";
import { approve, reject } from "../../runtime/interruptResponse.js";
import {
  OPEN_DOOR,
  agentOn,
  compileFixtures,
  removeFixtures,
  type Fixture,
} from "./agentTestHelpers.js";
import type { AgentHandle } from "./agentHandler.js";
import { createAgentHandler } from "./createAgentHandler.js";
import { ownerPrompt } from "./ownerPrompt.js";
import type { PausedCall, PausedCallEndReason } from "./pausedCalls.js";
import { CALL_LIMIT_MS } from "../../runtime/connections/agentClient.js";

const SOURCE = [
  'import { Caller } from "std::connect"',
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
  "def twoEffects(): string {",
  '  """',
  "  Raise one effect, and then another.",
  '  """',
  '  raise app::first("first?")',
  '  raise app::second("second?")',
  '  return "both"',
  "}",
  "",
  "def secondHandled(): string {",
  '  """',
  "  Raise one effect, and then another that this function approves.",
  '  """',
  '  raise app::first("first?")',
  "  handle {",
  '    raise app::second("second?")',
  "  } with approve",
  '  return "both"',
  "}",
  "",
  "def catches(): string {",
  '  """',
  "  Call a tool that needs approval, and carry on when it is rejected.",
  '  """',
  '  const result = try needsApproval("x")',
  "  if (result is success(text)) {",
  "    return text",
  "  }",
  '  return "caught"',
  "}",
  "",
  "public node tools(caller: Caller) {",
  "  return [needsApproval, selfApproved, twoEffects, secondHandled, catches]",
  "}",
  "",
].join("\n");

const NOT_APPROVED = { success: false, error: "The call was not approved." };

/** A host that records each paused call and lets a test wait for the next. */
function host() {
  const seen: PausedCall[] = [];
  let waiters: ((paused: PausedCall) => void)[] = [];
  const onUnansweredInterrupts = (paused: PausedCall) => {
    seen.push(paused);
    const [next, ...rest] = waiters;
    waiters = rest;
    next?.(paused);
  };
  /** The paused call number `count`, once the host has been told of it. */
  const paused = (count: number): Promise<PausedCall> =>
    seen.length >= count
      ? Promise.resolve(seen[count - 1])
      : new Promise((resolve) => {
          waiters = [...waiters, resolve];
        });
  /** Each paused call that ended with no answer, and why. */
  const ended: { call: PausedCall; reason: PausedCallEndReason }[] = [];
  const onPausedCallEnded = (call: PausedCall, reason: PausedCallEndReason) => {
    ended.push({ call, reason });
  };
  return { seen, onUnansweredInterrupts, onPausedCallEnded, ended, paused };
}

describe("asking the owner of the offering agent", () => {
  let fixture: Fixture;

  beforeAll(() => {
    fixture = compileFixtures("agent-owner", { offering: SOURCE });
  });

  afterAll(() => {
    removeFixtures(fixture);
  });

  async function offering(options: { policy?: Policy; waitLimitMs?: number } = {}) {
    const owner = host();
    const test = await agentOn(fixture.compiledPath("offering"), {
      policy: { ...OPEN_DOOR, ...options.policy },
      onUnansweredInterrupts: owner.onUnansweredInterrupts,
      onPausedCallEnded: owner.onPausedCallEnded,
      waitLimitMs: options.waitLimitMs,
    });
    const { connection } = await test.connect("perry");
    const call = (tool: string, args: Record<string, unknown> = {}, signal?: AbortSignal) =>
      test.send("POST", `/call/${tool}`, connection, { args }, signal);
    return { ...test, owner, call };
  }

  it("tells the host once, with the caller, the call, and the interrupts", async () => {
    const { owner, call, agent } = await offering();
    const sent = Date.now();
    const reply = call("needsApproval", { what: "x" });
    const paused = await owner.paused(1);
    // The caller's limit, counted from when its request arrived.
    expect(paused.deadline).toBeGreaterThanOrEqual(sent + CALL_LIMIT_MS);
    expect(paused.deadline).toBeLessThanOrEqual(Date.now() + CALL_LIMIT_MS);
    expect(paused.caller.name).toBe("perry");
    expect(paused.call).toEqual({ type: "tool", name: "needsApproval" });
    expect(paused.interrupts).toHaveLength(1);
    expect(paused.interrupts[0].effect).toBe("app::confirm");
    expect(paused.interrupts[0].data).toEqual({ what: "x" });
    await agent.respondToInterrupts(paused.interrupts, [approve()]);
    await reply;
    expect(owner.seen).toHaveLength(1);
    // An answered call did not end without an answer.
    expect(owner.ended).toEqual([]);
  });

  it("returns the tool's value to the caller when the owner approves", async () => {
    const { owner, call, agent } = await offering();
    const reply = call("needsApproval", { what: "x" });
    const paused = await owner.paused(1);
    const outcome = await agent.respondToInterrupts(paused.interrupts, [approve()]);
    expect(outcome).toEqual({ type: "finished" });
    expect((await reply).body).toEqual({ success: true, value: "done x" });
  });

  it("tells the caller the call was not approved when the owner rejects", async () => {
    const { owner, call, agent } = await offering();
    const reply = call("needsApproval", { what: "x" });
    const paused = await owner.paused(1);
    await agent.respondToInterrupts(paused.interrupts, [reject()]);
    const answered = await reply;
    expect(answered.body).toEqual(NOT_APPROVED);
    expect(JSON.stringify(answered)).not.toContain("app::confirm");
  });

  describe("what never reaches the host", () => {
    it("an interrupt the program's own handler approves", async () => {
      const { owner, call } = await offering();
      expect((await call("selfApproved")).body).toEqual({ success: true, value: "done" });
      expect(owner.seen).toHaveLength(0);
    });

    it("an interrupt a policy rule approves", async () => {
      const { owner, call } = await offering({
        policy: { "app::confirm": [{ action: "approve" }] },
      });
      const reply = await call("needsApproval", { what: "x" });
      expect(reply.body).toEqual({ success: true, value: "done x" });
      expect(owner.seen).toHaveLength(0);
    });

    it("an interrupt a policy rule rejects", async () => {
      const { owner, call } = await offering({
        policy: { "app::confirm": [{ action: "reject" }] },
      });
      expect((await call("needsApproval", { what: "x" })).body).toEqual(NOT_APPROVED);
      expect(owner.seen).toHaveLength(0);
    });
  });

  describe("after the owner's answer resumes the run", () => {
    it("still applies a policy rule that rejects", async () => {
      const { owner, call, agent } = await offering({
        policy: { "app::second": [{ action: "reject" }] },
      });
      const reply = call("twoEffects");
      const paused = await owner.paused(1);
      expect(paused.interrupts[0].effect).toBe("app::first");
      const outcome = await agent.respondToInterrupts(paused.interrupts, [approve()]);
      expect(outcome).toEqual({ type: "finished" });
      expect((await reply).body).toEqual(NOT_APPROVED);
      expect(owner.seen).toHaveLength(1);
    });

    it("still applies the program's own handler", async () => {
      const { owner, call, agent } = await offering();
      const reply = call("secondHandled");
      const paused = await owner.paused(1);
      await agent.respondToInterrupts(paused.interrupts, [approve()]);
      expect((await reply).body).toEqual({ success: true, value: "both" });
      expect(owner.seen).toHaveLength(1);
    });
  });

  it("answers two callers in either order, each with its own value", async () => {
    const { owner, call, agent } = await offering();
    const first = call("needsApproval", { what: "one" });
    const second = call("needsApproval", { what: "two" });
    await owner.paused(2);
    const whatOf = (paused: PausedCall) => paused.interrupts[0].data.what;
    const forTwo = owner.seen.find((paused) => whatOf(paused) === "two") as PausedCall;
    const forOne = owner.seen.find((paused) => whatOf(paused) === "one") as PausedCall;
    await agent.respondToInterrupts(forTwo.interrupts, [approve()]);
    await agent.respondToInterrupts(forOne.interrupts, [approve()]);
    expect((await first).body).toEqual({ success: true, value: "done one" });
    expect((await second).body).toEqual({ success: true, value: "done two" });
  });

  it("says a run paused again, and finishes on the second answer", async () => {
    const { owner, call, agent } = await offering();
    const reply = call("twoEffects");
    const first = await owner.paused(1);
    expect(await agent.respondToInterrupts(first.interrupts, [approve()])).toEqual({
      type: "pausedAgain",
    });
    const second = await owner.paused(2);
    expect(second.interrupts[0].effect).toBe("app::second");
    expect(await agent.respondToInterrupts(second.interrupts, [approve()])).toEqual({
      type: "finished",
    });
    expect((await reply).body).toEqual({ success: true, value: "both" });
  });

  describe("when nobody is waiting", () => {
    it("runs nothing once the caller's connection has closed", async () => {
      const { owner, call, agent } = await offering();
      const gone = new AbortController();
      const reply = call("needsApproval", { what: "x" }, gone.signal);
      const paused = await owner.paused(1);
      expect(agent.isWaiting(paused.interrupts)).toBe(true);
      gone.abort();
      expect(agent.isWaiting(paused.interrupts)).toBe(false);
      expect(await agent.respondToInterrupts(paused.interrupts, [approve()])).toEqual({
        type: "nobodyWaiting",
      });
      expect((await reply).body).toEqual(NOT_APPROVED);
      expect(owner.ended).toEqual([{ call: paused, reason: "callerLeft" }]);
    });

    it("tells an open request the call was not approved when the limit passes", async () => {
      const { owner, call, agent } = await offering({ waitLimitMs: 20 });
      const reply = call("needsApproval", { what: "x" });
      const paused = await owner.paused(1);
      expect((await reply).body).toEqual(NOT_APPROVED);
      expect(owner.ended).toEqual([{ call: paused, reason: "deadline" }]);
      expect(await agent.respondToInterrupts(paused.interrupts, [approve()])).toEqual({
        type: "nobodyWaiting",
      });
    });

    it("runs nothing for a second answer to the same interrupts", async () => {
      const { owner, call, agent } = await offering();
      const reply = call("needsApproval", { what: "x" });
      const paused = await owner.paused(1);
      await agent.respondToInterrupts(paused.interrupts, [approve()]);
      expect(await agent.respondToInterrupts(paused.interrupts, [approve()])).toEqual({
        type: "nobodyWaiting",
      });
      expect((await reply).body).toEqual({ success: true, value: "done x" });
    });

    it("keeps the call waiting when the answer has the wrong number of responses", async () => {
      const { owner, call, agent } = await offering();
      const reply = call("needsApproval", { what: "x" });
      const paused = await owner.paused(1);
      await expect(agent.respondToInterrupts(paused.interrupts, [])).rejects.toThrow("responses");
      expect(agent.isWaiting(paused.interrupts)).toBe(true);
      await agent.respondToInterrupts(paused.interrupts, [approve()]);
      expect((await reply).body).toEqual({ success: true, value: "done x" });
    });
  });

  describe("with no host to tell", () => {
    it("tells the caller the call was not approved, and sends nothing else", async () => {
      const agent = await agentOn(fixture.compiledPath("offering"));
      const { connection } = await agent.connect("perry");
      const reply = await agent.send("POST", "/call/needsApproval", connection, {
        args: { what: "x" },
      });
      expect(reply.body).toEqual(NOT_APPROVED);
      const text = JSON.stringify(reply);
      expect(text).not.toContain("checkpoint");
      expect(text).not.toContain("app::confirm");
      expect(agent.logged.join("\n")).toContain("app::confirm");
    });

    it("gives the tool a failure its own code can carry on from", async () => {
      const agent = await agentOn(fixture.compiledPath("offering"));
      const { connection } = await agent.connect("perry");
      const reply = await agent.send("POST", "/call/catches", connection, { args: {} });
      expect(reply.body).toEqual({ success: true, value: "caught" });
    });
  });

  describe("a host whose callback fails", () => {
    const failing = [
      {
        how: "by throwing",
        callback: () => {
          throw new Error("no screen");
        },
      },
      { how: "with a rejected promise", callback: () => Promise.reject(new Error("no screen")) },
    ];

    it.each(failing)("is treated as no host, $how", async ({ callback }) => {
      const agent = await agentOn(fixture.compiledPath("offering"), {
        onUnansweredInterrupts: callback,
      });
      const { connection } = await agent.connect("perry");
      const reply = await agent.send("POST", "/call/needsApproval", connection, {
        args: { what: "x" },
      });
      expect(reply.body).toEqual(NOT_APPROVED);
      expect(agent.logged.join("\n")).toContain("no screen");
    });
  });

  describe("the terminal prompt, behind the real handler", () => {
    /** An agent whose owner approves every prompt, as `--interactive`
     *  wires it: the prompt is made first and reads the handle later. */
    async function prompting() {
      const asked: string[] = [];
      const holder: { agent: AgentHandle | null } = { agent: null };
      const test = await agentOn(fixture.compiledPath("offering"), {
        onUnansweredInterrupts: ownerPrompt({
          agent: () => holder.agent as AgentHandle,
          newDecider: () => async (interrupt) => {
            asked.push(interrupt.effect);
            return approve();
          },
          print: () => {},
        }),
      });
      holder.agent = test.agent;
      const { connection } = await test.connect("perry");
      const call = (tool: string, args: Record<string, unknown> = {}) =>
        test.send("POST", `/call/${tool}`, connection, { args });
      return { asked, call };
    }

    it("answers a tool that pauses twice, one prompt after the other", async () => {
      // The second prompt is asked for while the first answer is still
      // being given. A handler that waited for its callback would stop here.
      const { asked, call } = await prompting();
      expect((await call("twoEffects")).body).toEqual({ success: true, value: "both" });
      expect(asked).toEqual(["app::first", "app::second"]);
    });

    it("answers two callers' tools", async () => {
      const { call } = await prompting();
      const [one, two] = await Promise.all([
        call("needsApproval", { what: "one" }),
        call("needsApproval", { what: "two" }),
      ]);
      expect(one.body).toEqual({ success: true, value: "done one" });
      expect(two.body).toEqual({ success: true, value: "done two" });
    });
  });

  it("never lists the node a tool is called in", async () => {
    const agent = await agentOn(fixture.compiledPath("offering"));
    const { connection } = await agent.connect("perry");
    const listed = await agent.send("GET", "/tools", connection);
    expect(JSON.stringify(listed.body)).not.toContain("__callOffered");
    expect((await agent.send("GET", "/tools/__callOffered", connection)).status).toBe(404);
    expect((await agent.send("POST", "/call/__callOffered", connection, { args: {} })).status).toBe(
      404,
    );
  });

  it("refuses a file compiled before a tool call could pause", async () => {
    // What such a file exports: everything an agent needs but the node a
    // tool is called in.
    const old = [
      "export const hasInterrupts = () => false;",
      "export const __respondToInterruptsForServe = async () => ({});",
      "export const __invokeNodeForServe = async () => ({});",
      'export const __publicNodes = ["tools"];',
      "",
    ].join("\n");
    const file = path.join(fixture.dir, "old.js");
    fs.writeFileSync(file, old);
    await expect(createAgentHandler(file, { policy: OPEN_DOOR })).rejects.toThrow(
      "was compiled before a tool call could pause. Recompile it with the current Agency.",
    );
  });
});
