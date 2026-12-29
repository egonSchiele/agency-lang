import { describe, expect, it } from "vitest";
import { Checkpoint } from "./checkpointStore.js";
import { RuntimeContext } from "./context.js";
import { StateStack } from "./stateStack.js";

function makeMockCtx() {
  return new RuntimeContext({
    statelogConfig: {
      host: "https://example.com",
      apiKey: "test-api-key",
      projectId: "test-project",
      debugMode: false,
    },
    smoltalkDefaults: {},
    dirname: "/tmp",
  });
}

const newRun = () => makeMockCtx().createExecutionContext({ runId: "run-1" });

/** The checkpoint of `ctx` as a file would hold it. */
function savedCheckpoint(ctx: RuntimeContext<any>): Checkpoint {
  ctx.stateStack.nodesTraversed = ["main"];
  const checkpoint = Checkpoint.fromStateStack(ctx.stateStack, ctx, {
    moduleId: "m",
    scopeName: "main",
    stepPath: "0",
  });
  return Checkpoint.fromJSON(JSON.parse(JSON.stringify(checkpoint.toJSON())))!;
}

describe("a restore keeps two names for one object as one object", () => {
  it("gives two locals that held one list the same list", async () => {
    const first = await newRun();
    const list: string[] = [];
    first.stateStack.getNewState().locals = { list, sameList: list };

    const resumed = await newRun();
    resumed.restoreState(savedCheckpoint(first));

    const locals = resumed.stateStack.stack[0].locals;
    locals.sameList.push("milk");
    expect(locals.list).toEqual(["milk"]);
  });

  it("gives an argument, a local of another frame and a global the same object", async () => {
    const first = await newRun();
    const order = { items: ["bread"] };
    first.stateStack.getNewState().locals = { order };
    first.stateStack.getNewState().args = { order };
    first.globals.set("m", "lastOrder", order);

    const resumed = await newRun();
    resumed.restoreState(savedCheckpoint(first));

    const [caller, callee] = resumed.stateStack.stack;
    expect(callee.args.order).toBe(caller.locals.order);
    expect(resumed.globals.get("m", "lastOrder")).toBe(caller.locals.order);
  });

  it("keeps two lists apart when they only look alike", async () => {
    const first = await newRun();
    first.stateStack.getNewState().locals = { list: ["milk"], other: ["milk"] };

    const resumed = await newRun();
    resumed.restoreState(savedCheckpoint(first));

    const locals = resumed.stateStack.stack[0].locals;
    expect(locals.list).not.toBe(locals.other);
  });

  /** A run whose root frame has a branch that paused holding `shared`. The
   *  branch is written when it raises, so `change` runs after that write
   *  and before the parent's. */
  async function pausedBranchHolding(shared: unknown, change: () => void) {
    const first = await newRun();
    const branch = new StateStack();
    branch.getNewState().locals = { local: shared, again: shared };
    const atTheRaise = JSON.parse(JSON.stringify(branch.toJSON(first.objectIds)));
    change();
    const parent = first.stateStack.getNewState();
    Object.assign(parent.newBranch("paused"), { stack: branch, interruptId: "1" });
    parent.getBranchOrThrow("paused").checkpoint = { stack: atTheRaise } as any;
    return { first, parent };
  }

  const pausedLocals = (ctx: RuntimeContext<any>) =>
    ctx.stateStack.stack[0].getBranchOrThrow("paused").stack.stack[0].locals;

  it("gives a paused branch and a global one object when nothing changed it since the pause", async () => {
    const shared = ["bread"];
    const { first } = await pausedBranchHolding(shared, () => {});
    first.globals.set("m", "shared", shared);

    const resumed = await newRun();
    resumed.restoreState(savedCheckpoint(first));

    expect(pausedLocals(resumed).local).toBe(resumed.globals.get("m", "shared"));
  });

  it("leaves a paused branch the object it paused with when a sibling changed it since", async () => {
    const order = { address: "Alice St" };
    const { first } = await pausedBranchHolding(order, () => {
      order.address = "Mallory St";
    });
    first.globals.set("m", "order", order);

    const resumed = await newRun();
    resumed.restoreState(savedCheckpoint(first));

    expect(resumed.globals.get("m", "order")).toEqual({ address: "Mallory St" });
    expect(pausedLocals(resumed).local).toEqual({ address: "Alice St" });
    expect(pausedLocals(resumed).again).toBe(pausedLocals(resumed).local);
  });

  it("still shares an unchanged list inside an object a sibling changed", async () => {
    const items = ["bread"];
    const order = { address: "Alice St", items };
    const { first } = await pausedBranchHolding(order, () => {
      order.address = "Mallory St";
    });
    first.globals.set("m", "order", order);

    const resumed = await newRun();
    resumed.restoreState(savedCheckpoint(first));

    const paused = pausedLocals(resumed).local;
    expect(paused.address).toBe("Alice St");
    expect(paused.items).toBe(resumed.globals.get("m", "order").items);
  });

  it("leaves a paused branch its older copy when a finished sibling returned a newer one", async () => {
    const shared = ["bread"];
    const { first, parent } = await pausedBranchHolding(shared, () => {
      shared.push("milk");
    });
    parent.newBranch("done").result = { result: shared };

    const resumed = await newRun();
    resumed.restoreState(savedCheckpoint(first));

    expect(resumed.stateStack.stack[0].getBranchOrThrow("done").result!.result).toEqual([
      "bread",
      "milk",
    ]);
    expect(pausedLocals(resumed).local).toEqual(["bread"]);
  });

  it("gives a branch inside a branch the object a global holds", async () => {
    const first = await newRun();
    const shared = ["bread"];
    first.globals.set("m", "shared", shared);
    const inner = new StateStack();
    inner.getNewState().locals = { innerLocal: shared };
    const outer = new StateStack();
    outer.getNewState().newBranch("inner").stack = inner;
    first.stateStack.getNewState().newBranch("outer").stack = outer;

    const resumed = await newRun();
    resumed.restoreState(savedCheckpoint(first));

    const restoredOuter = resumed.stateStack.stack[0].getBranchOrThrow("outer").stack.stack[0];
    const restoredInner = restoredOuter.getBranchOrThrow("inner").stack.stack[0];
    expect(restoredInner.locals.innerLocal).toBe(resumed.globals.get("m", "shared"));
  });

  it("gives a nested branch's frames the object its outer branch holds", async () => {
    const first = await newRun();
    const shared = ["bread"];
    const inner = new StateStack();
    inner.getNewState().locals = { innerLocal: shared };
    const outer = new StateStack();
    const outerFrame = outer.getNewState();
    outerFrame.locals = { outerLocal: shared };
    outerFrame.newBranch("inner").stack = inner;
    first.stateStack.getNewState().newBranch("outer").stack = outer;

    const resumed = await newRun();
    resumed.restoreState(savedCheckpoint(first));

    const restoredOuter = resumed.stateStack.stack[0].getBranchOrThrow("outer").stack.stack[0];
    const restoredInner = restoredOuter.getBranchOrThrow("inner").stack.stack[0];
    expect(restoredInner.locals.innerLocal).toBe(restoredOuter.locals.outerLocal);
  });

  it("writes format 3", async () => {
    expect(savedCheckpoint(await newRun()).format).toBe(3);
  });
});
