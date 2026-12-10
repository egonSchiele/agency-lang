// A paused run its caller answers, against a scripted program: each
// resume returns the next outcome in a list. The integration tests cover
// the same path behind a real compiled program.
import { describe, expect, it } from "vitest";
import {
  NO_LONGER_WAITING,
  REPLY_TOO_LARGE,
  STREAM_LINE_MAX_BYTES,
  UPDATED_WHILE_WAITING,
  type Caller,
} from "../../runtime/connections/messages.js";
import type { Interrupt } from "../../runtime/interrupts.js";
import { approve } from "../../runtime/interruptResponse.js";
import type { InvocationOptions } from "../../runtime/invocationOptions.js";
import type { ServedInvocationOutcome } from "../../runtime/invocationUsage.js";
import { memoryStore } from "./agentTestHelpers.js";
import { createCallerChannels } from "./callerChannel.js";
import {
  createCallerAnswers,
  createCallerParents,
  keepForCaller,
  withoutCheckpoints,
} from "./callerPauses.js";
import type { StoredConnection } from "./connectionStore.js";
import { createPausedCalls, type CallerWait, type OfferedRun } from "./pausedCalls.js";

type Outcome = ServedInvocationOutcome<unknown>;

const quiet = { debug() {}, info() {}, warn() {}, error() {} };

const perry: Caller = {
  name: "perry",
  verified: true,
  sameUser: false,
  address: "10.0.0.2",
  callback: null,
};

function interrupt(id: string, data: unknown = {}): Interrupt {
  return {
    type: "interrupt",
    effect: "app::confirm",
    message: "proceed?",
    origin: "",
    interruptId: id,
    data,
    runId: "run",
    checkpointId: 3,
    checkpoint: { the: "whole program" } as unknown as Interrupt["checkpoint"],
  };
}

const returned = (value: unknown): Outcome =>
  ({ status: "returned", value: { data: value } }) as Outcome;

async function setUp(resumes: (Outcome | Error)[] = []) {
  const store = memoryStore();
  const made = await store.create(perry, "key-hash");
  await store.saveScopes(made.id, ["parent"]);
  const connection = (await store.open(made.id, made.secret)) as StoredConnection;
  const remaining = [...resumes];
  const resumedWith: InvocationOptions[] = [];
  const pausedCalls = createPausedCalls({
    hasInterrupts: (data) => Array.isArray(data),
    resume: async (_interrupts, _responses, run) => {
      resumedWith.push(run.invocation ?? {});
      const next = remaining.shift() ?? returned("done");
      if (next instanceof Error) {
        throw next;
      }
      return next;
    },
    storeForCaller: keepForCaller(store, quiet),
    onUnansweredInterrupts: undefined,
    waitLimitMs: 60_000,
    logger: quiet,
  });
  const parents = createCallerParents({
    channels: createCallerChannels(quiet),
    invocation: { policy: {} },
    waitLimitMs: 60_000,
  });
  const answers = createCallerAnswers({
    store,
    pausedCalls,
    parents,
    replyFor: ({ outcome }) =>
      outcome.status === "threw"
        ? { success: false, error: "The tool failed." }
        : { success: true, value: (outcome.value as { data: unknown }).data },
    asOnlyChat: (_connectionId, work) => work(),
    logger: quiet,
  });
  const lines: unknown[] = [];
  const wait = (): CallerWait => ({
    signal: undefined,
    receivedAt: Date.now(),
    stream: { writeLine: (line) => lines.push(line) },
  });
  const run: OfferedRun = {
    ...wait(),
    caller: perry,
    call: { type: "tool", name: "greet" },
    finish: () => ({ status: 200, body: "finished" }),
    dropWhenRejected: false,
    parentConnection: connection.id,
  };
  const answerAll = (ids: string[]) =>
    answers(
      connection,
      { answers: ids.map((interruptId) => ({ interruptId, response: approve() })) },
      wait(),
    );
  return { store, connection, pausedCalls, parents, run, answerAll, resumedWith, wait };
}

describe("a paused run its caller answers", () => {
  it("is sent with the fields a caller may see, and no others", () => {
    const from = {
      address: "http://hawk.internal:8700",
      groups: ["daytona"],
      connection: "conn-00000000000a",
      name: "Hawk",
      via: ["Finch"],
    };
    const sent = withoutCheckpoints([
      { ...interrupt("a", { what: "x" }), from, expectsValue: true },
    ]);
    expect(sent).toEqual([
      {
        type: "interrupt",
        interruptId: "a",
        runId: "run",
        effect: "app::confirm",
        message: "proceed?",
        data: { what: "x" },
        origin: "",
        expectsValue: true,
        // The names are kept, so an agent two hops away is still shown.
        from: { name: "Hawk", via: ["Finch"] },
      },
    ]);
  });

  it("is stored with its checkpoint, and the reply ends with it", async () => {
    const { store, connection, pausedCalls, run } = await setUp();
    const first = { status: "returned", value: { data: [interrupt("a")] } } as Outcome;
    const reply = await pausedCalls.settle(run, first);
    expect(reply.stream).toBe(true);
    expect(reply.body).toEqual({
      type: "interrupted",
      interrupts: withoutCheckpoints([interrupt("a")]),
    });
    const stored = await store.readPausedRun(connection.id, "a");
    expect(stored?.call).toEqual({ type: "tool", name: "greet" });
    expect(stored?.interrupts).toEqual([interrupt("a")]);
  });

  it("is not stored when its interrupts are too large to send", async () => {
    const { store, connection, pausedCalls, run } = await setUp();
    const large = interrupt("a", { text: "x".repeat(STREAM_LINE_MAX_BYTES) });
    const first = { status: "returned", value: { data: [large] } } as Outcome;
    const reply = await pausedCalls.settle(run, first);
    expect(reply.body).toEqual({
      type: "result",
      reply: { success: false, error: REPLY_TOO_LARGE },
    });
    expect(await store.countPausedRuns(connection.id)).toBe(0);
  });

  it("is resumed with the parent, the signal and the policy given again", async () => {
    const { store, connection, answerAll, resumedWith } = await setUp();
    await store.savePausedRun(connection.id, {
      id: "a",
      call: { type: "tool", name: "greet" },
      interrupts: [interrupt("a")],
      pausedAt: 1,
    });
    const reply = await answerAll(["a"]);
    expect(reply.body).toEqual({ type: "result", reply: { success: true, value: "done" } });
    expect(resumedWith).toHaveLength(1);
    expect(resumedWith[0].policy).toEqual({});
    expect(resumedWith[0].parent).toBeDefined();
    expect(resumedWith[0].signal).toBeDefined();
  });

  // Review focus: an answer that comes after the program was recompiled.
  it("fails with one sentence when the program's code changed, and is not put back", async () => {
    const changed = new Error("Cannot resume: the code has changed");
    changed.name = "CheckpointCodeChangedError";
    const { store, connection, answerAll } = await setUp([changed]);
    await store.savePausedRun(connection.id, {
      id: "a",
      call: { type: "tool", name: "greet" },
      interrupts: [interrupt("a")],
      pausedAt: 1,
    });
    const reply = await answerAll(["a"]);
    expect(reply).toEqual({
      status: 200,
      stream: true,
      body: { type: "result", reply: { success: false, error: UPDATED_WHILE_WAITING } },
    });
    expect(await store.countPausedRuns(connection.id)).toBe(0);
    expect((await answerAll(["a"])).body).toEqual({ error: NO_LONGER_WAITING });
  });

  it("gets no parent from a listener that cannot stream", async () => {
    const { connection, parents, wait } = await setUp();
    expect(parents(connection, wait())).not.toBeNull();
    expect(parents(connection, { ...wait(), stream: undefined })).toBeNull();
    expect(parents({ ...connection, scopes: [] }, wait())).toBeNull();
  });
});
