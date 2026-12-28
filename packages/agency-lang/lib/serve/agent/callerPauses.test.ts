// A paused run its caller answers, against a scripted program: each
// resume returns the next outcome in a list. The integration tests cover
// the same path behind a real compiled program.
import { describe, expect, it } from "vitest";
import {
  NO_LONGER_WAITING,
  REPLY_TOO_LARGE,
  STREAM_LINE_MAX_BYTES,
  UPDATED_WHILE_WAITING,
  isServedRunOf,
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
    logger: quiet,
  });
  const parents = createCallerParents({
    channels: createCallerChannels(quiet),
    invocation: { policy: {} },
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
    signal: new AbortController().signal,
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

describe("the run id of a run whose caller sent a trace id", () => {
  const traced = (trace: string | undefined): CallerWait => ({
    signal: new AbortController().signal,
    stream: { writeLine: () => {}, trace },
  });

  it("starts with the caller's trace id, and is the run's own", async () => {
    const { parents, connection } = await setUp();
    const first = parents(connection, traced("t-1"))?.invocation.traceId ?? "";
    const second = parents(connection, traced("t-1"))?.invocation.traceId ?? "";
    expect(first).toMatch(/^t-1-[A-Za-z0-9_-]{10}$/);
    expect(second).toMatch(/^t-1-[A-Za-z0-9_-]{10}$/);
    expect(first).not.toBe(second);
  });

  it("is told from another caller run's by its start and its length", () => {
    expect(isServedRunOf("t-1-0123456789", "t-1")).toBe(true);
    expect(isServedRunOf("t-1", "t-1")).toBe(false);
    expect(isServedRunOf("t-2-0123456789", "t-1")).toBe(false);
    // A run of the caller run `t-1-more`, whose id also starts `t-1-`.
    expect(isServedRunOf("t-1-more-0123456789", "t-1")).toBe(false);
  });

  it("is a fresh one when the header is missing or is not a trace id", async () => {
    const { parents, connection } = await setUp();
    for (const trace of [undefined, "", "../../etc/passwd", "t".repeat(65)]) {
      expect(parents(connection, traced(trace))?.invocation.traceId).toBeUndefined();
    }
  });

  // The run's id is also the shape of a trace id, so the caller's can
  // take at most what the id leaves it.
  it("is a fresh one when the caller's trace id leaves no room for the run's part", async () => {
    const { parents, connection } = await setUp();
    expect(parents(connection, traced("t".repeat(53)))?.invocation.traceId).toHaveLength(64);
    expect(parents(connection, traced("t".repeat(54)))?.invocation.traceId).toBeUndefined();
  });
});

describe("a paused run its caller answers", () => {
  it("is sent with the fields a caller may see, and no others", () => {
    const from = {
      address: "http://hawk.internal:8700",
      groups: ["daytona"],
      connection: "conn-00000000000a",
      name: "Hawk",
      via: ["Finch"],
    };
    const alwaysScope = [{ field: "what", matchSubpaths: false }];
    const sent = withoutCheckpoints([
      { ...interrupt("a", { what: "x" }), from, alwaysScope, expectsValue: true },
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
        alwaysScope,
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
  it.each(["CheckpointCodeChangedError", "CheckpointFormatError"])(
    "fails with one sentence on a %s, and is not put back",
    async (name) => {
      const changed = new Error("Cannot resume");
      changed.name = name;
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
    },
  );

  it("gets no parent from a listener that cannot stream", async () => {
    const { connection, parents, wait } = await setUp();
    expect(parents(connection, wait())).not.toBeNull();
    expect(parents(connection, { ...wait(), stream: undefined })).toBeNull();
    expect(parents({ ...connection, scopes: [] }, wait())).toBeNull();
  });
});
