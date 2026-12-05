import { describe, expect, it } from "vitest";
import type { Interrupt } from "../../runtime/interrupts.js";
import { approve, type InterruptResponse } from "../../runtime/interruptResponse.js";
import { ownerPrompt } from "./ownerPrompt.js";
import type { AnswerOutcome, PausedCall } from "./pausedCalls.js";

function interrupt(id: string): Interrupt {
  return {
    type: "interrupt",
    effect: "app::confirm",
    message: `question ${id}`,
    origin: "",
    interruptId: id,
    data: {},
    runId: "run",
  };
}

function pausedCall(name: string, ids: string[], tool = "getWorkouts"): PausedCall {
  return {
    caller: { name, verified: false, address: "10.0.0.2", callback: null },
    call: { type: "tool", name: tool },
    interrupts: ids.map(interrupt),
  };
}

/** A gate a test opens when it wants a waiting prompt to be answered. */
function gate() {
  let open: () => void = () => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
}

type Answered = { ids: string[]; responses: InterruptResponse[] };

/** A prompt, a fake agent, and a record of what each was asked. */
function setUp(options: { gone?: string[]; outcome?: AnswerOutcome } = {}) {
  const asked: string[] = [];
  const answered: Answered[] = [];
  const printed: string[] = [];
  const gates: Record<string, ReturnType<typeof gate>> = {};
  let idle: () => void = () => {};
  const prompt = ownerPrompt({
    agent: () => ({
      isWaiting: (interrupts) => !(options.gone ?? []).includes(interrupts[0].interruptId),
      respondToInterrupts: async (interrupts, responses) => {
        answered.push({ ids: interrupts.map((each) => each.interruptId), responses });
        idle();
        return options.outcome ?? { type: "finished" };
      },
    }),
    newDecider: () => async (each) => {
      asked.push(each.interruptId);
      await gates[each.interruptId]?.opened;
      return approve();
    },
    print: (line) => {
      printed.push(line);
    },
  });
  /** Resolves when `count` paused calls have been answered. */
  const answers = (count: number) =>
    new Promise<void>((resolve) => {
      const check = () => {
        if (answered.length >= count) {
          resolve();
        }
      };
      idle = check;
      check();
    });
  return { prompt, asked, answered, printed, gates, answers };
}

describe("the owner's prompt for a served agent", () => {
  it("asks about every interrupt of a paused call, and answers with one response each", async () => {
    const { prompt, answered, printed, answers } = setUp();
    void prompt(pausedCall("perry", ["a", "b"]));
    await answers(1);
    expect(answered).toEqual([{ ids: ["a", "b"], responses: [approve(), approve()] }]);
    expect(printed).toEqual(["perry called the tool getWorkouts."]);
  });

  it("shows one paused call at a time", async () => {
    const { prompt, asked, gates, answers } = setUp();
    gates.a = gate();
    void prompt(pausedCall("perry", ["a"]));
    void prompt(pausedCall("finn", ["b"]));
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(asked).toEqual(["a"]);
    gates.a.open();
    await answers(2);
    expect(asked).toEqual(["a", "b"]);
  });

  it("asks again when a call pauses a second time, while the first answer is still being given", async () => {
    // The handler tells the host about the second pause before the first
    // `respondToInterrupts` has returned. A prompt that waited on that
    // would never finish.
    const asked: string[] = [];
    const answered: string[] = [];
    let done: () => void = () => {};
    const finished = new Promise<void>((resolve) => {
      done = resolve;
    });
    const prompt = ownerPrompt({
      agent: () => ({
        isWaiting: () => true,
        respondToInterrupts: async (interrupts) => {
          const id = interrupts[0].interruptId;
          answered.push(id);
          if (id === "first") {
            void prompt(pausedCall("perry", ["second"]));
            return { type: "pausedAgain" };
          }
          done();
          return { type: "finished" };
        },
      }),
      newDecider: () => async (each) => {
        asked.push(each.interruptId);
        return approve();
      },
      print: () => {},
    });
    void prompt(pausedCall("perry", ["first"]));
    await finished;
    expect(asked).toEqual(["first", "second"]);
    expect(answered).toEqual(["first", "second"]);
  });

  it("skips a queued prompt whose caller has left", async () => {
    const { prompt, asked, printed, answers } = setUp({ gone: ["a"] });
    void prompt(pausedCall("perry", ["a"]));
    void prompt(pausedCall("finn", ["b"]));
    await answers(1);
    expect(asked).toEqual(["b"]);
    expect(printed).toEqual(["finn called the tool getWorkouts."]);
  });

  it("says so when the caller left while its prompt was on screen", async () => {
    const { prompt, printed, answers } = setUp({ outcome: { type: "nobodyWaiting" } });
    void prompt(pausedCall("perry", ["a"]));
    await answers(1);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(printed).toContain("perry stopped waiting, so nothing was run.");
  });

  it("names chat when a chat turn paused", async () => {
    const { prompt, printed, answers } = setUp();
    void prompt({ ...pausedCall("perry", ["a"]), call: { type: "chat" } });
    await answers(1);
    expect(printed).toEqual(["perry called chat."]);
  });
});
