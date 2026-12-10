import { describe, it, expect } from "vitest";
import { resolveInterrupts, resolveInterruptBatches, buildDecider } from "./interruptResolution.js";
import type { ResumeFn, DecideFn, InterruptResult } from "./interruptResolution.js";
import type { PromptDecision, PromptFn, ValuePromptFn } from "./interruptPrompts.js";
import { approve, reject } from "./interruptResponse.js";
import type { Policy } from "./policy.js";
import { interrupt } from "./interrupts.js";
import type { Interrupt, InterruptSource } from "./interrupts.js";

function makeInterrupt(interruptId: string): Interrupt {
  return interrupt({
    effect: "x",
    message: "?",
    data: null,
    origin: "o",
    runId: "run-1",
    interruptId,
  });
}

function makeInterruptFor(effect: string, expectsValue = false): Interrupt {
  return interrupt({
    effect,
    message: "?",
    data: null,
    origin: "o",
    runId: "run-1",
    interruptId: `id-${effect}-${expectsValue}`,
    expectsValue,
  });
}

/** A prompt that returns scripted answers, and records how often it was asked. */
function scriptedPrompt(answers: PromptDecision[]): { prompt: PromptFn; calls: () => number } {
  let index = 0;
  return {
    prompt: async () => answers[index++] ?? "reject",
    calls: () => index,
  };
}

describe("resolveInterrupts", () => {
  it("returns the result unchanged when there are no interrupts", async () => {
    const respond: ResumeFn<InterruptResult> = async () => {
      throw new Error("respond should not be called");
    };
    const decide: DecideFn = async () => approve();
    const result = await resolveInterrupts({ data: "done" }, respond, decide);
    expect(result).toEqual({ data: "done" });
  });

  it("resolves a single pause: respond called once with one response", async () => {
    const calls: { interrupts: Interrupt[]; responses: unknown[] }[] = [];
    const respond: ResumeFn<InterruptResult> = async (interrupts, responses) => {
      calls.push({ interrupts, responses });
      return { data: "final" };
    };
    const decide: DecideFn = async () => approve();
    const result = await resolveInterrupts({ data: [makeInterrupt("a")] }, respond, decide);
    expect(result).toEqual({ data: "final" });
    expect(calls).toHaveLength(1);
    expect(calls[0].responses).toEqual([approve()]);
  });

  it("decides several interrupts in one pause, in order", async () => {
    const respond: ResumeFn<InterruptResult> = async (_interrupts, responses) => {
      return { data: responses };
    };
    // approve the first, reject the second, keyed by effect stashed in id
    const decide: DecideFn = async (intr) => (intr.interruptId === "yes" ? approve() : reject());
    const result = await resolveInterrupts(
      { data: [makeInterrupt("yes"), makeInterrupt("no")] },
      respond,
      decide,
    );
    expect(result).toEqual({ data: [approve(), reject()] });
  });

  it("loops until the run stops pausing", async () => {
    const script: InterruptResult[] = [{ data: [makeInterrupt("second")] }, { data: "done" }];
    const calls: Interrupt[][] = [];
    const respond: ResumeFn<InterruptResult> = async (interrupts) => {
      calls.push(interrupts);
      const next = script.shift();
      if (!next) throw new Error("script exhausted");
      return next;
    };
    const decide: DecideFn = async () => approve();
    const result = await resolveInterrupts({ data: [makeInterrupt("first")] }, respond, decide);
    expect(result).toEqual({ data: "done" });
    expect(calls).toHaveLength(2);
    expect(calls[0][0].interruptId).toBe("first");
    expect(calls[1][0].interruptId).toBe("second");
  });
});

describe("resolveInterruptBatches", () => {
  it("decides each batch with one call, and loops while the result has interrupts", async () => {
    const script: InterruptResult[] = [{ data: [makeInterrupt("third")] }, { data: "done" }];
    const batches: string[][] = [];
    const respond: ResumeFn<InterruptResult> = async (_interrupts, responses) => {
      expect(responses.every((response) => response.type === "approve")).toBe(true);
      return script.shift()!;
    };
    const result = await resolveInterruptBatches(
      { data: [makeInterrupt("first"), makeInterrupt("second")] },
      respond,
      async (interrupts) => {
        batches.push(interrupts.map((interrupt) => interrupt.interruptId));
        return interrupts.map(() => approve());
      },
    );
    expect(result).toEqual({ data: "done" });
    expect(batches).toEqual([["first", "second"], ["third"]]);
  });
});

describe("buildDecider", () => {
  const valuePrompt: ValuePromptFn = async () => approve("typed-value");

  it("no policy, interactive: prompts, and remembers an approve-always per effect", async () => {
    const { prompt, calls } = scriptedPrompt(["approve-always"]);
    const decide = buildDecider({ interactive: true, prompt, valuePrompt });
    expect(await decide(makeInterruptFor("X"))).toEqual(approve());
    // second X is remembered — no second prompt
    expect(await decide(makeInterruptFor("X"))).toEqual(approve());
    expect(calls()).toBe(1);
  });

  describe("an answer is remembered for the effect and the source", () => {
    const from = (connection: string | null): InterruptSource => ({
      address: connection === null ? null : `http://${connection}.example:8700`,
      groups: [],
      connection,
      name: "Hawk",
      via: [],
    });
    const bashFrom = (source?: InterruptSource): Interrupt => ({
      ...makeInterruptFor("std::bash"),
      ...(source === undefined ? {} : { from: source }),
    });

    it("always for the program's own effect does not cover another agent's", async () => {
      const { prompt, calls } = scriptedPrompt(["approve-always", "reject"]);
      const decide = buildDecider({ interactive: true, prompt, valuePrompt });
      expect(await decide(bashFrom())).toEqual(approve());
      expect(await decide(bashFrom(from("a")))).toEqual(reject());
      expect(calls()).toBe(2);
      // The program's own is still remembered.
      expect(await decide(bashFrom())).toEqual(approve());
      expect(calls()).toBe(2);
    });

    it("always for one agent covers that agent's later interrupts and no other's", async () => {
      const { prompt, calls } = scriptedPrompt(["approve-always", "reject", "reject"]);
      const decide = buildDecider({ interactive: true, prompt, valuePrompt });
      expect(await decide(bashFrom(from("a")))).toEqual(approve());
      expect(await decide(bashFrom(from("a")))).toEqual(approve());
      expect(calls()).toBe(1);
      expect(await decide(bashFrom(from("b")))).toEqual(reject());
      expect(await decide(bashFrom())).toEqual(reject());
      expect(calls()).toBe(3);
    });

    it("never remembers an answer for one a child process relayed", async () => {
      const { prompt, calls } = scriptedPrompt(["approve-always", "approve-always", "reject"]);
      const decide = buildDecider({ interactive: true, prompt, valuePrompt });
      expect(await decide(bashFrom(from(null)))).toEqual(approve());
      expect(await decide(bashFrom(from(null)))).toEqual(approve());
      expect(await decide(bashFrom(from(null)))).toEqual(reject());
      expect(calls()).toBe(3);
      // Nor does it cover the program's own.
      expect(await decide(bashFrom())).toEqual(reject());
    });

    it("an endpoint policy with no from key does not approve another agent's", async () => {
      const policy: Policy = { "*": [{ action: "approve" }] };
      const { prompt, calls } = scriptedPrompt(["reject"]);
      const decide = buildDecider({ policy, interactive: true, prompt, valuePrompt });
      expect(await decide(bashFrom())).toEqual(approve());
      expect(calls()).toBe(0);
      expect(await decide(bashFrom(from("a")))).toEqual(reject());
      expect(calls()).toBe(1);
    });
  });

  it("no policy, interactive: reject-always remembers a reject", async () => {
    const { prompt, calls } = scriptedPrompt(["reject-always"]);
    const decide = buildDecider({ interactive: true, prompt, valuePrompt });
    expect(await decide(makeInterruptFor("X"))).toEqual(reject());
    expect(await decide(makeInterruptFor("X"))).toEqual(reject());
    expect(calls()).toBe(1);
  });

  it("no policy, not interactive: rejects every interrupt without prompting", async () => {
    const { prompt, calls } = scriptedPrompt(["approve"]);
    const decide = buildDecider({ interactive: false, prompt, valuePrompt });
    expect(await decide(makeInterruptFor("X"))).toEqual(reject());
    expect(calls()).toBe(0);
  });

  it("policy approve/reject rules settle without prompting", async () => {
    const { prompt, calls } = scriptedPrompt(["approve"]);
    const policy: Policy = { A: [{ action: "approve" }], R: [{ action: "reject" }] };
    const decide = buildDecider({ policy, interactive: true, prompt, valuePrompt });
    expect(await decide(makeInterruptFor("A"))).toEqual(approve());
    expect(await decide(makeInterruptFor("R"))).toEqual(reject());
    expect(calls()).toBe(0);
  });

  it("a policy reject rule's rejectMessage becomes the rejection value", async () => {
    const { prompt, calls } = scriptedPrompt(["approve"]);
    const policy: Policy = {
      R: [{ action: "reject", rejectMessage: "Use safeBash instead" }],
    };
    const decide = buildDecider({ policy, interactive: true, prompt, valuePrompt });
    expect(await decide(makeInterruptFor("R"))).toEqual(reject("Use safeBash instead"));
    expect(calls()).toBe(0);
  });

  it("policy propagate is unsettled: prompts when interactive, else rejects; never returns propagate", async () => {
    const policy: Policy = { P: [{ action: "propagate" }] };
    const { prompt } = scriptedPrompt(["approve"]);
    const interactiveDecide = buildDecider({ policy, interactive: true, prompt, valuePrompt });
    const interactiveResult = await interactiveDecide(makeInterruptFor("P"));
    expect(interactiveResult).toEqual(approve());
    expect(interactiveResult.type).not.toBe("propagate");

    const nonInteractive = buildDecider({ policy, interactive: false, prompt, valuePrompt });
    expect(await nonInteractive(makeInterruptFor("P"))).toEqual(reject());
  });

  // A person is present, so the value prompt gives the answer its content.
  it("value-expecting: in an interactive run the value prompt answers it, approve rule or not", async () => {
    const policy: Policy = { A: [{ action: "approve" }], "*": [{ action: "approve" }] };
    const decide = buildDecider({ policy, interactive: true, valuePrompt });
    expect(await decide(makeInterruptFor("A", true))).toEqual(approve("typed-value"));
    expect(await decide(makeInterruptFor("Other", true))).toEqual(approve("typed-value"));
  });

  // Nobody is present, and the rule said approve: the raise gets the
  // approval with no value, a null answer. Without a rule it is rejected,
  // as any unsettled interrupt is in a non-interactive run.
  it("value-expecting: a policy approve in a non-interactive run approves it with no value", async () => {
    const policy: Policy = { "*": [{ action: "approve" }] };
    const decide = buildDecider({ policy, interactive: false, valuePrompt });
    expect(await decide(makeInterruptFor("A", true))).toEqual(approve());
    expect(await decide(makeInterruptFor("A"))).toEqual(approve());
    const unmatched = buildDecider({ policy: {}, interactive: false, valuePrompt });
    expect(await unmatched(makeInterruptFor("A", true))).toEqual(reject());
  });

  it("value-expecting: a policy reject still rejects, with its message", async () => {
    const policy: Policy = { R: [{ action: "reject", rejectMessage: "Not here" }] };
    const decide = buildDecider({ policy, interactive: true, valuePrompt });
    expect(await decide(makeInterruptFor("R", true))).toEqual(reject("Not here"));
  });

  it("value-expecting: unsettled uses the value prompt when interactive, else rejects", async () => {
    const interactiveDecide = buildDecider({ interactive: true, valuePrompt });
    expect(await interactiveDecide(makeInterruptFor("X", true))).toEqual(approve("typed-value"));

    const nonInteractive = buildDecider({ interactive: false, valuePrompt });
    expect(await nonInteractive(makeInterruptFor("X", true))).toEqual(reject());
  });
});
