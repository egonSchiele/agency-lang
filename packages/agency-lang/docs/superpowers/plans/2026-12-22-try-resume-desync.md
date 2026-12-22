# Plan: a call in the argument of a tried call runs again on resume (issues #1506 and #1629)

Date: 2026-12-22. Branch: `try-resume-desync`, based on `origin/main` at `0ef6b704a`. Revised after the architecture review in `2026-12-22-try-resume-desync-architecture-review.md` and the plan review in `2026-12-22-try-resume-desync-plan-review.md`.

## Summary

Today the compiler leaves the whole operand of `try` as one expression. When `try f(g(x))` pauses inside `f` and the run is resumed, `g(x)` runs a second time and takes the saved state that belongs to `f`. This plan gives each call in the arguments of a tried call its own statement, as the compiler already does for calls that are not under `try`. Each of those statements stays inside the `try`, so an error thrown by an argument still becomes the failure of the `try`.

Issue #1629 has the same cause, and this fix closes it. The same statement written with `with approve`, `with reject` or `with propagate` is fixed too.

## Outline

Each item has a rough effort and impact.

1. Add four agency-js tests and one agency test that fail today. Effort: small, they are in the worktree. Impact: high. They prove the bug and the fix.
2. Change the unit tests of the hoist pass, of its position model, and of `__tryCall`. Effort: small, they are written and were run. Impact: medium.
3. Teach `__tryCall` in `lib/runtime/result.ts` about lifted arguments. Effort: small, about 60 lines. Impact: high.
4. Add two optional fields to the `tryExpression` node, and let `walkNodes` visit the new one. Effort: very small. Impact: steps 5 and 6 need it.
5. Add `walkTry` to the hoist pass in `lib/preprocessors/hoistCalls.ts`, and widen the existing `with` rewrite to cover a tried call with a call in its arguments. Effort: small, about 110 lines. Impact: high. This is the fix.
6. Pass the lifted arguments to `__tryCall` in `lib/backends/typescriptBuilder.ts`. Effort: very small, 30 lines. Impact: high. This is the one change to the builder.
7. Add one generated-code fixture, and update three dev docs and three code comments. Effort: small. Impact: medium.

`lib/agents/agency-agent/lib/repl.agency` works around the bug today, and this plan leaves that file alone. See "What the upgrade means for saved runs".

## Key decisions

1. **An argument's temp is not a plain `try`.** The first proposal was `const t = try g(x)`, then `try f(t.value)` when `t` is a success. That loses a difference the language has today. A failure that `g` throws ends the `try`. A `Result` that `g` returns is an ordinary value and is passed to `f`. A plain `try g(x)` gives the same `Result` for both.
2. **The runtime wraps what every argument temp holds.** A temp holds `{ thrown: false, value }` or `{ thrown: true, failure }`, and the tried call reads `temp.value`. An earlier version stored the bare value and recognised a throw by the shape of the object. A value that `g` returned with that shape then skipped `f` and became the result of the `try`. I ran that. See "Can a returned value stand in for a thrown record?".
3. **The runtime decides, and the generated code has no new `if`.** Every lifted call is handed the temps that come before it, and `__tryCall` returns early when one of them holds a throw. Each argument costs one extra step.
4. **No new runtime import.** A version that called a new function, `__tryArgument`, changed one line in 107 fixtures and the code fingerprint of every compiled module. Passing a fourth argument to `__tryCall` avoids both. A module that does not have the shape compiles to the same bytes as before.
5. **The `tryExpression` slot stays `opaque` in `expressionSlots.ts`.** The hoist pass gets a rule of its own for `try`, `walkTry`. Changing the slot to `once` would also make checked casts, the `?` operator, and nested interrupts inside a `try` operand liftable. The type checker's refusals for those positions are built on the slot being opaque.
6. **An operand that holds anything other than calls is left whole.** If the operand contains a nested interrupt, a checked cast, or another `try`, `walkTry` changes nothing, so those programs compile as they do today.
7. **A `with` statement that holds the shape is rewritten into a `handle` block with the same handler.** This is the rewrite the pass already does for a `with` statement that holds the `?` operator. One function, `rewritesWithStatement`, decides for both, and the position model in `hoistPositions.ts` calls the same function.
8. **`destructiveRan` on a failure from a throw in an argument is what it is today.** Today the mark depends on the tried call alone: `try wipe(boom())` gives `destructiveRan: true` when `wipe` is destructive, and `try wrap(boomD())` gives `false` when `wrap` is not, even though `boomD` is a destructive import. So the builder gives a lifted argument no `destructiveRan` option of its own, and `stampTriedCall` adds the mark when the tried call is destructive. See "The failure options, field by field".
9. **Three shapes stay out**, and stay on the list of shapes the hoist pass does not cover: `f(try g(x))`, the right side of `&&`, `||` and `??`, and an operand with a nested interrupt, a checked cast or an inner `try`.

## Risks

1. The fix changes generated code in the most sensitive part of the compiler. "Sensitive areas" answers each of the five points the owner asked about.
2. Evaluation order changes in two unusual shapes. The owner accepted both. They go in the PR description.
3. Checkpoints saved before the upgrade and paused inside a changed module refuse to resume. See "What the upgrade means for saved runs".
4. I verified the design with a throwaway prototype, then reverted it. Everything in "Evidence" was run. What I only read is listed under "Not verified".

## Files this plan touches

Largest diff first.

- `tests/agency-js/try-argument-behaviour/` (new, 4 files)
- `lib/preprocessors/hoistCalls.test.ts`
- `lib/runtime/result.test.ts`
- `lib/preprocessors/hoistCalls.ts`
- `tests/typescriptGenerator/tryArguments.agency` and `.mjs` (new)
- `lib/runtime/result.ts`
- `tests/agency-js/try-argument-resume/`, `tests/agency-js/try-handle-resume/`, `tests/agency-js/try-argument-llm/` (new)
- `docs/dev/compiler/hoist-calls.md`
- `lib/backends/typescriptBuilder.ts`
- `tests/agency/hoist/try-argument-pause.agency` and `.test.json` (new)
- `docs/dev/language/with-approve.md`, `docs/dev/language/unwrap-operator.md`
- `lib/types/tryExpression.ts`
- `lib/preprocessors/hoistPositions.ts`, `lib/preprocessors/hoistPositions.test.ts`
- `lib/utils/expressionSlots.ts` (comment only)
- `lib/utils/node.ts`

---

## Background

### Steps, frames, and what a resume does

The compiler gives every statement in a function or node its own numbered step:

```js
await runner.step(1, async (runner) => {
  // statement 1
});
await runner.step(2, async (runner) => {
  // statement 2
});
```

A frame is the saved state of one running function: its local variables and the number of the step it is on. When an interrupt pauses the program, every frame on the call stack is saved in a checkpoint, in call order.

A resume runs the program again from the top of the entry node. Each function that starts asks for a frame, and the runtime hands out the saved frames in order (`StateStack.getNewState`, `lib/runtime/state/stateStack.ts:1074`). A step that already finished is skipped, and its result is read from the frame's locals. The one statement that was in progress when the program paused runs again in full.

### Hoisting

That last sentence is the reason for the hoist pass (`lib/preprocessors/hoistCalls.ts`). Take this statement:

```
const answer = outer(same(text))
```

If `outer` pauses, the statement is in progress, so a resume runs it again, and `same(text)` with it. `same` already finished, so no frame was saved for it. It asks for a frame anyway and is handed the next saved one, which belongs to `outer`. The hoist pass prevents this by moving `same(text)` to a statement of its own:

```
const __hoist_0 = same(text)
const answer = outer(__hoist_0)
```

Now `same(text)` is a finished step on resume. It is skipped, and its value is read from the local `__hoist_0`. This plan calls such a local a temp.

### The tripwire

Since PR #655 every frame records the name of the function that first took it. When a different function asks for it on resume, the runtime throws (`claimFrameForScope`, `lib/runtime/state/stateStack.ts:396`):

```
Resume desync: function "same" tried to claim the saved state of "outer".
```

### `try`

`try f(x)` runs the call and gives back a `Result`. An error thrown inside the call becomes a failure value. It compiles to a call of the runtime function `__tryCall` (`lib/runtime/result.ts:282`), which is handed the tried call wrapped in a function:

```js
r = await __tryCall(log, async () => await __call(run, f, { type: "positional", args: [x] }));
```

`__tryCall` calls the function inside a JavaScript `try`/`catch`. This plan calls that wrapped function "the thunk". Everything inside the thunk is inside the error boundary of the `try`.

## The cause of #1506

The hoist pass reads a table that says, for each kind of expression, which of its parts may be moved to an earlier statement. The entry for `try` says nothing may be moved (`lib/utils/expressionSlots.ts:346`):

```ts
    case "tryExpression":
      // The whole operand compiles into the __tryCall thunk; moving
      // anything out moves the error boundary.
      return [slot(n.call, "opaque", (o, e) => ({ ...o, call: e }) as AgencyNode)];
```

The pass skips every `opaque` part (`lib/preprocessors/hoistCalls.ts:452`). A unit test pins this: "does not descend into a try operand at all" (`lib/preprocessors/hoistCalls.test.ts:224`). The dev doc lists "try operands" among the shapes that can still desync (`docs/dev/compiler/hoist-calls.md:61`).

The reason for the ruling is sound. If `same(text)` moved to a plain statement above the `try`, an error thrown by `same` would no longer become the failure of the `try`.

The result is that `same(text)` stays inside the thunk. This is the code the compiler generates today for the issue's statement, `const r = try outer(same(text))`, taken from `agency compile` on `tests/agency-js/try-argument-resume/agent.agency`:

```js
await runner2.step(1, __run4, async (runner3, __run5) => {
  __stack.locals.r = await __tryCall(__run5.log, async () => await __call(__run5, outer, {
    type: "positional",
    args: [await __call(__run5, same, {
      type: "positional",
      args: [__stack.locals.text]
    })]
  }));
  if (hasInterrupts(__stack.locals.r)) {
    runner3.halt({
      ...__state,
      data: __stack.locals.r
    });
    return;
  }
  if (isAborted(__stack.locals.r)) {
    throw __stack.locals.r.toError();
  }
});
```

On resume, step 1 was in progress, so it runs again. `same` runs first, asks for a frame, and is handed the frame saved for `outer`. `getNewState` has already removed that frame from the queue when the name check throws.

### The smallest program that shows it

The issue asked whether the loop or the earlier pause matters. Neither does. This program is enough:

```
// try f(g(x)) where f pauses on an interrupt. The argument call g(x) is its
// own step, so the resume does not run it again, and f gets its saved frame
// back. Before issue #1506 was fixed, the resume ran g again and g took f's
// frame.
effect mytest::gone { x: number }

def gatekeeper(x: number): number {
  const ok = interrupt mytest::gone("Let it through?", { x: x })
  return x + 1
}

def double(a: number): number {
  return a * 2
}

node main() {
  const r = try gatekeeper(double(2))
  if (r is success(v)) {
    return "success: ${v}"
  }
  if (r is failure(e)) {
    return "failure: ${e}"
  }
  return "neither"
}
```

Run on the worktree build with one approving interrupt handler, it returns:

```
failure: Resume desync: function "double" tried to claim the saved state of "gatekeeper". This is a compiler/runtime bug — please report it with the program that produced it.
```

The error is thrown inside the thunk, so the `try` turns it into an ordinary failure value and the program carries on. That is how the bug hides.

### The same bug without the error

When the argument is a JavaScript function, it takes no frame, so there is no error. It runs twice:

```
export node interruptInCallee() {
  const r = try gatedText(note("argument ran"))
  return r
}
```

`note` is an imported JavaScript function that appends its argument to a list. After one pause and one resume the list is `["argument ran", "argument ran"]`.

## The cause of #1629

#1629 is the same bug. The issue shows the BMO code with plain names as arguments:

```
reply = try bmoAgent(message, [], guidance, tools, hostedTools)
```

The real line in BMO has calls there (`~/bmo/src/agent/served.agency:68`, which today is the version without `try`):

```
reply = bmoAgent(message, [], guidanceForAgents(), agentCallerTools(), hostedToolsForAgent())
```

Without `try`, the three argument calls are hoisted and the resume works. With `try`, they stay in the thunk. On resume `guidanceForAgents` runs again and takes the frame saved for `bmoAgent`. The runtime throws the desync error inside the thunk, the `try` turns it into a failure value, and the node carries on to `getModelCosts()`. By then the frame of `bmoAgent` is gone from the queue, so the next saved frame is the one below it, which belongs to `runPrompt`. `getModelCosts` is an Agency function, so it asks for a frame and gets that one. That gives the error in the issue: "function getModelCosts tried to claim the saved state of runPrompt". The `try` swallows the first desync error, and the user sees the second.

The reduction, with no model call:

```
effect test::gate { n: number }

def deep(n: number): number {
  raise test::gate("ok?", { n: n })
  return n + 1
}

def middle(n: number): number {
  const v = deep(n)
  return v * 2
}

def one(): number {
  return 1
}

def costs(): number {
  return 7
}

def record(n: number): number {
  return n
}

// Issue #1629's shape: a tried call in a handle block pauses, and the node
// calls two more functions after the block.
export node triedInHandle() {
  let reply: Result = success(0)
  handle {
    reply = try middle(one())
  } with (intr) {
    return pass()
  }
  const recorded = record(costs())
  return { reply: reply, recorded: recorded }
}

export node plainInHandle() {
  let reply = 0
  handle {
    reply = middle(one())
  } with (intr) {
    return pass()
  }
  const recorded = record(costs())
  return { reply: reply, recorded: recorded }
}
```

`triedInHandle`, after one pause and one approval, returns a failure whose message is:

```
Resume desync: function "costs" tried to claim the saved state of "deep".
```

`costs` stands for `getModelCosts`, and `deep` is the frame below the tried call, as `runPrompt` is in BMO. `plainInHandle` returns `{ reply: 4, recorded: 7 }`. With the argument written as a plain value, `try middle(1)`, both nodes return the right answer. I ran that first, so the `handle` block and the call after it are not the cause.

A second reduction uses an `llm` tool loop with scripted replies (`tests/agency-js/try-argument-llm`). It fails today with "function \"topic\" tried to claim the saved state of \"runPrompt\"".

I did not run BMO itself with the `try` put back.

## The design

### What the hoist pass produces

For this statement:

```
const r = try outer(same(text))
```

the pass produces two statements. Written as Agency, with the two new markers shown as comments:

```
const __hoist_0 = try same(text)           // marked: this try is an argument
const r = try outer(__hoist_0.value)       // marked: its arguments are in [__hoist_0]
```

The first statement is a `tryExpression` node with `isArgument: true`. The second is the original `tryExpression`. Its argument is now a read of the temp's `.value`, and it carries `argumentTemps: [__hoist_0]`. No source syntax produces either field. Only the hoist pass sets them.

### What the runtime does with them

Both statements compile to `__tryCall`, with a new fourth argument.

For a statement marked as an argument, `__tryCall` runs the call and wraps the outcome:

```ts
{ thrown: false, value: <what the call returned> }
{ thrown: true, failure: <the failure try would have built from what the call threw> }
```

A `Result` that the call returns goes into `value` like any other value. The runtime builds the wrapper for every argument, so what an argument returns can never be mistaken for a throw.

For every lifted call, `__tryCall` first looks at the temps that come earlier. If one of them holds a throw, the call does not run. An argument returns that same wrapper, so it travels down the chain of temps. The tried call returns the wrapper's failure, which is the result of the whole `try`.

So for `try add(first(), second())`:

```
const __hoist_0 = try first()                            // argument, earlier: []
const __hoist_1 = try second()                           // argument, earlier: [__hoist_0]
const r = try add(__hoist_0.value, __hoist_1.value)      // earlier: [__hoist_0, __hoist_1]
```

If `first()` throws, `second()` does not run and `add` does not run, and `r` is the failure built from what `first()` threw. That is what happens today.

An argument that pauses on an interrupt, or is aborted, is not wrapped. The temp holds the interrupts or the aborted result, and the guard that follows every `try` assignment stops the statement, as it does today.

### Generated code for the issue's example, after

From `agency compile` with the prototype applied. `void 0` is how the bundler prints `undefined`. A node passes no failure options, so the third argument is empty.

```js
await runner2.step(1, __run4, async (runner3, __run5) => {
  __stack.locals.__hoist_0 = await __tryCall(__run5.log, async () => await __call(__run5, same, {
    type: "positional",
    args: [__stack.locals.text]
  }), void 0, {
    earlier: [],
    isArgument: true
  });
  if (hasInterrupts(__stack.locals.__hoist_0)) {
    runner3.halt({
      ...__state,
      data: __stack.locals.__hoist_0
    });
    return;
  }
  if (isAborted(__stack.locals.__hoist_0)) {
    throw __stack.locals.__hoist_0.toError();
  }
});
await runner2.step(2, __run4, async (runner3, __run5) => {
  __stack.locals.r = await __tryCall(__run5.log, async () => await __call(__run5, outer, {
    type: "positional",
    args: [__stack.locals.__hoist_0.value]
  }), void 0, {
    earlier: [__stack.locals.__hoist_0]
  });
  if (hasInterrupts(__stack.locals.r)) {
    runner3.halt({
      ...__state,
      data: __stack.locals.r
    });
    return;
  }
  if (isAborted(__stack.locals.r)) {
    throw __stack.locals.r.toError();
  }
});
```

On resume, step 1 is finished and is skipped. Step 2 runs again, and `outer` is the first function to ask for a frame, so it gets its own.

### The same in a function, with two arguments

A function passes failure options, which carry the function's name and arguments. Source:

```
def twoArguments(): Result {
  const r = try add(one(), two())
  return r
}
```

Before:

```js
await runner.step(1, __run2, async (runner2, __run3) => {
  __stack.locals.r = await __tryCall(__run3.log, async () => await __call(__run3, add, {
    type: "positional",
    args: [await __call(__run3, one, {
      type: "positional",
      args: []
    }), await __call(__run3, two, {
      type: "positional",
      args: []
    })]
  }), {
    checkpoint: __run3.ctx.getResultCheckpoint(),
    functionName: "twoArguments",
    args: __stack.args
  });
  if (hasInterrupts(__stack.locals.r)) {
    runner2.halt(__stack.locals.r);
    return;
  }
  if (isAborted(__stack.locals.r)) {
    runner2.halt(__stack.locals.r.carryThrough(__run3.log, __stack, "twoArguments"));
    return;
  }
});
```

After:

```js
await runner.step(1, __run2, async (runner2, __run3) => {
  __stack.locals.__hoist_0 = await __tryCall(__run3.log, async () => await __call(__run3, one, {
    type: "positional",
    args: []
  }), {
    checkpoint: __run3.ctx.getResultCheckpoint(),
    functionName: "twoArguments",
    args: __stack.args
  }, {
    earlier: [],
    isArgument: true
  });
  if (hasInterrupts(__stack.locals.__hoist_0)) {
    runner2.halt(__stack.locals.__hoist_0);
    return;
  }
  if (isAborted(__stack.locals.__hoist_0)) {
    runner2.halt(__stack.locals.__hoist_0.carryThrough(__run3.log, __stack, "twoArguments"));
    return;
  }
});
await runner.step(2, __run2, async (runner2, __run3) => {
  __stack.locals.__hoist_1 = await __tryCall(__run3.log, async () => await __call(__run3, two, {
    type: "positional",
    args: []
  }), {
    checkpoint: __run3.ctx.getResultCheckpoint(),
    functionName: "twoArguments",
    args: __stack.args
  }, {
    earlier: [__stack.locals.__hoist_0],
    isArgument: true
  });
  if (hasInterrupts(__stack.locals.__hoist_1)) {
    runner2.halt(__stack.locals.__hoist_1);
    return;
  }
  if (isAborted(__stack.locals.__hoist_1)) {
    runner2.halt(__stack.locals.__hoist_1.carryThrough(__run3.log, __stack, "twoArguments"));
    return;
  }
});
await runner.step(3, __run2, async (runner2, __run3) => {
  __stack.locals.r = await __tryCall(__run3.log, async () => await __call(__run3, add, {
    type: "positional",
    args: [__stack.locals.__hoist_0.value, __stack.locals.__hoist_1.value]
  }), {
    checkpoint: __run3.ctx.getResultCheckpoint(),
    functionName: "twoArguments",
    args: __stack.args
  }, {
    earlier: [__stack.locals.__hoist_0, __stack.locals.__hoist_1]
  });
  if (hasInterrupts(__stack.locals.r)) {
    runner2.halt(__stack.locals.r);
    return;
  }
  if (isAborted(__stack.locals.r)) {
    runner2.halt(__stack.locals.r.carryThrough(__run3.log, __stack, "twoArguments"));
    return;
  }
});
```

### `try llm(...)` with calls in its arguments

Source:

```
def triedLlm(topic: string): Result {
  const reply = try llm("Write about ${titleFor(topic)}", { tools: toolsFor(topic) })
  return reply
}
```

Before, both calls are inside the prompt and the options, inside the thunk:

```js
await runner.step(1, __run2, async (runner2, __run3) => {
  __stack.locals.reply = await __tryCall(__run3.log, async () => {
    __activation.__removedTools = __activation.__removedTools || [];
    __stack.locals.__promptVar = await runPrompt(__run3, {
      prompt: `Write about ${await __call(__run3, titleFor, {
        type: "positional",
        args: [__stack.args.topic]
      })}`,
      messages: __run3.threads.getOrCreateActive(),
      clientConfig: {
        "tools": await __call(__run3, toolsFor, {
          type: "positional",
          args: [__stack.args.topic]
        })
      },
      draftSchema: z.union([z.object({ __type: z.literal("resultType"), success: z.literal(true), value: z.any() }), z.object({ __type: z.literal("resultType"), success: z.literal(false), error: z.string(), data: z.record(z.any()) })]),
      maxToolCallRounds: 10,
      removedTools: __activation.__removedTools,
      destructiveSink: __activation,
      checkpointInfo: runner2.getCheckpointInfo()
    });
    if (hasInterrupts(__stack.locals.__promptVar)) {
      return __stack.locals.__promptVar;
    }
    return __stack.locals.__promptVar;
  }, {
    checkpoint: __run3.ctx.getResultCheckpoint(),
    functionName: "triedLlm",
    args: __stack.args
  });
  if (hasInterrupts(__stack.locals.reply)) {
    runner2.halt(__stack.locals.reply);
    return;
  }
  if (isAborted(__stack.locals.reply)) {
    runner2.halt(__stack.locals.reply.carryThrough(__run3.log, __stack, "triedLlm"));
    return;
  }
});
```

After, each call is its own step, and the `runPrompt` call reads the temps:

```js
await runner.step(1, __run2, async (runner2, __run3) => {
  __stack.locals.__hoist_0 = await __tryCall(__run3.log, async () => await __call(__run3, titleFor, {
    type: "positional",
    args: [__stack.args.topic]
  }), {
    checkpoint: __run3.ctx.getResultCheckpoint(),
    functionName: "triedLlm",
    args: __stack.args
  }, {
    earlier: [],
    isArgument: true
  });
  if (hasInterrupts(__stack.locals.__hoist_0)) {
    runner2.halt(__stack.locals.__hoist_0);
    return;
  }
  if (isAborted(__stack.locals.__hoist_0)) {
    runner2.halt(__stack.locals.__hoist_0.carryThrough(__run3.log, __stack, "triedLlm"));
    return;
  }
});
await runner.step(2, __run2, async (runner2, __run3) => {
  __stack.locals.__hoist_1 = await __tryCall(__run3.log, async () => await __call(__run3, toolsFor, {
    type: "positional",
    args: [__stack.args.topic]
  }), {
    checkpoint: __run3.ctx.getResultCheckpoint(),
    functionName: "triedLlm",
    args: __stack.args
  }, {
    earlier: [__stack.locals.__hoist_0],
    isArgument: true
  });
  if (hasInterrupts(__stack.locals.__hoist_1)) {
    runner2.halt(__stack.locals.__hoist_1);
    return;
  }
  if (isAborted(__stack.locals.__hoist_1)) {
    runner2.halt(__stack.locals.__hoist_1.carryThrough(__run3.log, __stack, "triedLlm"));
    return;
  }
});
await runner.step(3, __run2, async (runner2, __run3) => {
  __stack.locals.reply = await __tryCall(__run3.log, async () => {
    __activation.__removedTools = __activation.__removedTools || [];
    __stack.locals.__promptVar = await runPrompt(__run3, {
      prompt: `Write about ${__stack.locals.__hoist_0.value}`,
      messages: __run3.threads.getOrCreateActive(),
      clientConfig: {
        "tools": __stack.locals.__hoist_1.value
      },
      draftSchema: z.union([z.object({ __type: z.literal("resultType"), success: z.literal(true), value: z.any() }), z.object({ __type: z.literal("resultType"), success: z.literal(false), error: z.string(), data: z.record(z.any()) })]),
      maxToolCallRounds: 10,
      removedTools: __activation.__removedTools,
      destructiveSink: __activation,
      checkpointInfo: runner2.getCheckpointInfo()
    });
    if (hasInterrupts(__stack.locals.__promptVar)) {
      return __stack.locals.__promptVar;
    }
    return __stack.locals.__promptVar;
  }, {
    checkpoint: __run3.ctx.getResultCheckpoint(),
    functionName: "triedLlm",
    args: __stack.args
  }, {
    earlier: [__stack.locals.__hoist_0, __stack.locals.__hoist_1]
  });
  if (hasInterrupts(__stack.locals.reply)) {
    runner2.halt(__stack.locals.reply);
    return;
  }
  if (isAborted(__stack.locals.reply)) {
    runner2.halt(__stack.locals.reply.carryThrough(__run3.log, __stack, "triedLlm"));
    return;
  }
});
```

### Under `with approve`, `with reject` and `with propagate`

Source:

```
def underWith(): Result {
  const r = try add(one(), two()) with approve
  return r
}
```

Before. In a function or node, a `with` statement already compiles to `runner.handle`, the call a `handle` block compiles to, with the one statement as a step inside it:

```js
await runner.handle(1, __run2, async (__run3, __data) => approve(), async (runner2, __run3) => {
  await runner2.step(0, __run3, async (runner3, __run4) => {
    __stack.locals.r = await __tryCall(__run4.log, async () => await __call(__run4, add, {
      type: "positional",
      args: [await __call(__run4, one, {
        type: "positional",
        args: []
      }), await __call(__run4, two, {
        type: "positional",
        args: []
      })]
    }), {
      checkpoint: __run4.ctx.getResultCheckpoint(),
      functionName: "underWith",
      args: __stack.args
    });
    if (hasInterrupts(__stack.locals.r)) {
      runner3.halt(__stack.locals.r);
      return;
    }
    if (isAborted(__stack.locals.r)) {
      runner3.halt(__stack.locals.r.carryThrough(__run4.log, __stack, "underWith"));
      return;
    }
  });
});
```

After. The same `runner.handle` call with the same handler now has three steps inside it:

```js
await runner.handle(1, __run2, async (__run3, __data) => approve(), async (runner2, __run3) => {
  await runner2.step(0, __run3, async (runner3, __run4) => {
    __stack.locals.__hoist_0 = await __tryCall(__run4.log, async () => await __call(__run4, one, {
      type: "positional",
      args: []
    }), {
      checkpoint: __run4.ctx.getResultCheckpoint(),
      functionName: "underWith",
      args: __stack.args
    }, {
      earlier: [],
      isArgument: true
    });
    if (hasInterrupts(__stack.locals.__hoist_0)) {
      runner3.halt(__stack.locals.__hoist_0);
      return;
    }
    if (isAborted(__stack.locals.__hoist_0)) {
      runner3.halt(__stack.locals.__hoist_0.carryThrough(__run4.log, __stack, "underWith"));
      return;
    }
  });
  await runner2.step(1, __run3, async (runner3, __run4) => {
    __stack.locals.__hoist_1 = await __tryCall(__run4.log, async () => await __call(__run4, two, {
      type: "positional",
      args: []
    }), {
      checkpoint: __run4.ctx.getResultCheckpoint(),
      functionName: "underWith",
      args: __stack.args
    }, {
      earlier: [__stack.locals.__hoist_0],
      isArgument: true
    });
    if (hasInterrupts(__stack.locals.__hoist_1)) {
      runner3.halt(__stack.locals.__hoist_1);
      return;
    }
    if (isAborted(__stack.locals.__hoist_1)) {
      runner3.halt(__stack.locals.__hoist_1.carryThrough(__run4.log, __stack, "underWith"));
      return;
    }
  });
  await runner2.step(2, __run3, async (runner3, __run4) => {
    __stack.locals.r = await __tryCall(__run4.log, async () => await __call(__run4, add, {
      type: "positional",
      args: [__stack.locals.__hoist_0.value, __stack.locals.__hoist_1.value]
    }), {
      checkpoint: __run4.ctx.getResultCheckpoint(),
      functionName: "underWith",
      args: __stack.args
    }, {
      earlier: [__stack.locals.__hoist_0, __stack.locals.__hoist_1]
    });
    if (hasInterrupts(__stack.locals.r)) {
      runner3.halt(__stack.locals.r);
      return;
    }
    if (isAborted(__stack.locals.r)) {
      runner3.halt(__stack.locals.r.carryThrough(__run4.log, __stack, "underWith"));
      return;
    }
  });
});
```

Both lifted arguments and the tried call are steps of `runner2`, the runner that `runner.handle` passes to its body. Nothing was added outside the call. So an interrupt raised by an argument and one raised by the tried call meet the same handler.

How the pass gets there. A `with` statement holds exactly one statement, so a temp cannot sit beside it. The pass already solves this for a `with` statement that holds the `?` operator: it rewrites the statement into a `handle` block whose handler is the same builtin, and lowers the inner statement inside that block (`lib/preprocessors/hoistCalls.ts:264`). The plan makes that rewrite apply to one more case, a tried call with a call in its arguments. A `with` statement without either is left as it is. The fixture has `try add(1, 2) with approve`, and its generated code is the same before and after.

### Is there a simpler lowering that is equally correct?

I considered four.

1. **Move the argument out as a plain statement.** `const __hoist_0 = same(text)`, then `try outer(__hoist_0)`. A throw in `same` would escape the `try`. Wrong.
2. **The first proposal: `const t = try g(x)`, an `if`, then `try f(t.value)`.** A plain `try` cannot tell a thrown failure from a returned `Result`. With a wrapper that fixes that, two arguments still need nested `if` statements, and a `try` in a `return` or a condition needs one more temp for its result. It is correct with the wrapper, and it generates three more steps per argument than this plan does.
3. **Capture the throw in the temp, then throw it again inside the thunk.** This fails the two-argument case. The second argument's temp does not read the first, so it would run after the first threw.
4. **This plan.** One step per argument, no `if`, one new runtime argument, two optional fields on one node.

## Can a returned value stand in for a thrown record?

The first version of this plan stored the argument's bare value in the temp, and stored `{ __thrownTryArgument: true, failure }` when the argument threw. The runtime recognised a throw by that shape. The review asked what a value that `g` returns with that shape can do.

It can do something new, so the representation changed.

**What a returned value can already do today.** If `g` returns a failure-shaped object and the parameter of `f` does not accept a `Result`, failure propagation skips `f` and the `try` returns that object with `f` added to `skippedFunctions`. The behaviour test row `returnedFailureToStringParam` shows it. So returned data can already skip `f` and become a failure result. It cannot skip `f` when the parameter accepts a `Result` or `any`, and it cannot make the `try` a success.

**What the look-alike could do under the first version.** I ran this node on three builds:

```
def lookAlike(): any {
  return { thrown: true, failure: success("forged"), __thrownTryArgument: true }
}

def takesAny(x: any): string {
  note("takesAny ran")
  return "ran"
}

export node lookAlikeArgument() {
  const r = try takesAny(lookAlike())
  return r
}
```

| Build | Result | Did `takesAny` run? |
|---|---|---|
| `origin/main` | `success("ran")` | yes |
| the first version, recognised by shape | `success("forged")` | no |
| this plan, always wrapped | `success("ran")` | yes |

Under the first version the `try` returned whatever sat in `failure`, without running `takesAny`. That value was not checked, so it could be a success, or a failure with a forged `checkpoint`, `functionName`, `destructiveRan` or `rejected`. Both are new. Take `const ok = try checkAccess(parse(modelOutput))`. Model output with that shape would have made `ok` a success while `checkAccess` never ran. Today the same data is passed to `checkAccess`, which runs.

**Why always wrapping closes it.** The temp is assigned only from `__tryCall` in argument mode, which returns a wrapper it built, or the interrupts or the aborted result of the call. What the argument returned sits inside `value`. The runtime reads `thrown` on its own wrapper and never on user data. The unit test "runs the tried call when every argument returned, whatever the values look like" passes a look-alike as a wrapped value and checks the tried call runs. That test fails when the check is changed to look inside `value`.

A returned value that is an array of interrupt-shaped objects is treated as interrupts. That is true of every call's return value today (`hasInterrupts`, `lib/runtime/isInterrupt.ts:14`), and this plan does not change it.

**The reserved-name rule does not help here.** `docs/dev/language/reserved-names.md` says a name starting with `__` belongs to the compiler, and then lists object keys as an unchecked position: `{ __typename: "User" }` is legal, because JSON from outside can carry such keys. So a `__` prefix on a key keeps no data out. The wrapper's keys are `thrown`, `value` and `failure`, with no prefix, because nothing depends on them being unforgeable.

**A hand-edited checkpoint** can put any value in a frame local, including a wrapper. That is the existing rule that the checkpoint is the program, and the optional integrity checksum covers it.

## Who reads a `tryExpression` after the hoist pass

A `try` marked `isArgument` yields the wrapper, where every other `try` yields a `Result`. This is every piece of code that can meet one.

The pass runs at `lib/preprocessors/typescriptPreprocessor.ts:388`. `hoistCallsInProgram` has no other caller.

**Passes that run before it, and never see the new fields:** the decorator, guard, async and parallel desugars and `injectSchemaArgs` (lines 355 to 380 of the same file), and `liftCallbackBlocks`, which `prepareProgram.ts` and `buildSession.ts` call before the preprocessor. The type checker, narrowing, effect propagation, `interruptAnalysis.ts` and the `agency interrupts` command read the tree before `preprocess()` or from a fresh parse. `docs/dev/runtime/interrupts.md` states this for the handler desugar, and it holds for the same reason here.

**Code that runs after it:**

| Reader | What it does with a `try` | Right for a marked node? |
|---|---|---|
| `desugarHandlerFunctionsInProgram` | rewrites handler functions only | It does not copy or read a `tryExpression`. The pass never lifts inside a handler function. |
| `resolveVariableScopes`, through `walkNodes` (`lib/utils/node.ts:436`) | gives every variable reference its scope | Needs the one new line in `walkNodes`, so the references in `argumentTemps` get a scope. Without it the builder cannot print them. Every green end-to-end test depends on it. |
| `processTryExpression` (`typescriptBuilder.ts:1513`) | emits `__tryCall` | Changed by this plan. |
| `triedCallBody` (`:1503`) | builds the thunk, with a special path when the call is `llm` | Yes. A lifted `llm` argument takes the `llm` path and returns its text. Test `llmAsArgument`. |
| the assignment code (`:3944`) and `rhsMayBubbleInterrupts` (`:3782`) | adds the halt guard after an assignment whose right side is a `try` | Yes. The temp's statement gets the same guard. An argument's interrupts and aborted result come back unwrapped so the guard sees them. Unit tests "returns an argument's interrupts unwrapped" and "returns an aborted argument unwrapped", and the `interruptInArgument` rows. |
| the plain-call assignment branch (`:3937`) | the temp used to be `const __hoist_N = g(x)` and took this branch | The temp now takes the `try` branch. Both branches emit the assignment and `assignmentInterruptGuard`. |
| `callTarget` in `nameClassifier.ts:125` and `trackedCall` in `destructiveTracking.ts:174` | treat `const v = try wipe()` as a tracked destructive call and add `isFailure(v) ? v.destructiveRan : true` after it | Yes. For a lifted destructive argument the temp holds a wrapper, which is not a failure, so the flag is set. Before the change the argument got the conservative flip before the statement, which also set it. Test `destructiveArgumentNode`. |
| `functionContainsDestructiveBlock.ts`, `nodeWrapperParams.ts` | walk for other node kinds | They do not read a `tryExpression`. |
| `expressionToString` (`node.ts:191`) | prints `try <call>` for messages | Prints the call. The fields do not matter. |
| `agencyGenerator.ts`, `identifierSlots.ts`, `topLevel.ts`, `synthesizer.ts` | the formatter, template hygiene, top-level legality, types | All run on the parsed tree, before the pass. |

**Walkers that copy nodes.** The hoist pass copies with spreads, which keep unknown fields, and `walkTry` is the last thing in it to touch a `try`. The scope resolver mutates in place. The builder reads. I found no code after the pass that rebuilds a `tryExpression`.

**A test where one would have gone wrong.** `llmAsArgument` in `tests/agency-js/try-argument-llm` is `try wrap(llm("Say hi."))`. The lifted argument must still take the `llm` path in `triedCallBody`. On `origin/main` this node fails with "llm is not defined", so the fix also makes this shape work. `destructiveArgumentNode` covers destructive tracking.

## The failure options, field by field

The plan review found that the prototype changed `destructiveRan` in one case. For `try wrap(boomD("x"))`, where `boomD` is a destructive JavaScript import that throws, the failure had `destructiveRan: false` on `origin/main` and `true` on the prototype. The cause was in `processTryExpression`. It adds the `destructiveRan` option when the call of the `try` names a destructive function, and for a lifted argument that call is the argument's own. Today the operand is one `try`, and the option comes from the tried call alone.

The fix is one condition in `processTryExpression`: a `try` marked `isArgument` gets no `destructiveRan` option. A failure built from an argument's throw is then born without the mark, and `stampTriedCall` adds it when the tried call is destructive.

`__tryCall` takes four failure options from the builder: `checkpoint`, `functionName`, `args` and `destructiveRan`. A failure has eleven fields. I compared all of them on `origin/main` and on the fix, for an argument that throws, in eight cases. Each case is a function that returns the failure inside a list, so that the mark a function puts on a failure it returns does not hide what the `try` built. The node is `failureOptions` in `tests/agency-js/try-argument-behaviour`.

| The tried call is | The argument that throws is | `destructiveRan` on main | with the fix | `functionName` | `skippedFunctions` | all eleven fields equal? |
|---|---|---|---|---|---|---|
| not destructive | a destructive JavaScript import | `false` | `false` | `"plainCalleeDestructiveImportThrows"` | `[]` | yes |
| not destructive | a plain JavaScript import | `false` | `false` | `"plainCalleePlainImportThrows"` | `[]` | yes |
| destructive | a plain JavaScript import | `true` | `true` | `"destructiveCalleePlainImportThrows"` | `[]` | yes |
| destructive | a destructive JavaScript import | `true` | `true` | `"destructiveCalleeDestructiveImportThrows"` | `[]` | yes |
| not destructive | a plain Agency def | `false` | `false` | `"throwsInside"` | `["wrap"]` | yes |
| not destructive | a destructive Agency def | `true` | `true` | `"throwsInsideDestructive"` | `["wrap"]` | yes |
| destructive | a plain Agency def | `false` | `false` | `"throwsInside"` | `["wipe"]` | yes |
| destructive | a destructive Agency def | `true` | `true` | `"throwsInsideDestructive"` | `["wipe"]` | yes |

The fields compared: `__type`, `success`, `error`, `data`, `checkpoint` (as null or not null), `neverStarted`, `destructiveRan`, `rejected`, `functionName`, `args` and `skippedFunctions`.

Two things the table shows:

- A JavaScript import that throws is caught by the `try`. The failure names the function the `try` is in, and its mark follows the tried call.
- An Agency def that throws does not throw across the call. Its own boundary turns the throw into a failure it returns, which names the def and carries the def's own mark. The tried call's parameter does not accept a `Result`, so failure propagation skips the tried call. The `try` passes that failure through on both builds, and `stampTriedCall` never sees it, because nothing was thrown.

## What the upgrade means for saved runs

**Mark this section for the PR description.**

A checkpoint records a hash of the generated code of every module it is paused in. A resume compares the hashes and refuses when one differs (`docs/dev/runtime/checkpoint-code-fingerprints.md`). This PR changes the generated code of these shipped modules:

- `stdlib/safeBash.agency`, `stdlib/skills.agency`, `stdlib/toolbox.agency`, `stdlib/agents/planner.agency`, `stdlib/agents/brains/coordinator/router.agency`
- `lib/agents/agency-agent/lib/endCheck.agency`, `serving.agency`, `sessionSearch.agency`

and any user module that has `try f(g(x))`.

**A saved `agency agent` session.** `docs/dev/agents/agent-sessions.md` says a saved session is paused in `agent.agency`, `lib/repl.agency` and `std::ui/cli`, and that a release that changes one of those ends the sessions saved before it.

- A session saved at the prompt keeps working. None of its three modules has the shape, so their generated code and their hashes do not change. The reviewer ran `agency preprocess` on all 267 `.agency` files under `stdlib` and `lib/agents` and found the argument marker in the eight modules above and in no other.
- A session saved while it waited on an approval is also paused in whatever raised the approval. A shell command's approval is raised inside `safeBash.agency`, so that session cannot be continued. `--continue` and `--resume <id>` print "This session was saved by an earlier version of agency agent and can't be continued."
- **`lib/agents/agency-agent/lib/repl.agency` is left alone on purpose.** It has a two-line workaround for this bug and a comment that names #1506. Any edit to that file changes its hash, the comment included, because comments reach the generated source map. Every saved session is paused in that file, so an edit would end all of them. The one-line form can come back in a later PR that changes the file for another reason. The build checks that `repl.agency`, `agent.agency` and `stdlib/ui/cli.agency` are byte-identical to `origin/main`.

**A served agent with an approval pending across a deploy.** The caller's `/resume` gets HTTP 409 with the code-changed message (`lib/serve/http/adapter.ts:144`), and an agent connection reports the same (`codeChanged`, `lib/serve/agent/callerPauses.ts:189`). This happens when the paused run has a frame in a changed module. A pending shell approval does, because it is paused inside `safeBash.agency`. A run paused only in the user's own modules, with none of the shape in them, resumes. The caller has to send the request again from the start. Nothing is run half-way, because the check comes before any state is restored.

This is the documented limit of the fingerprint check: an upgrade that touches a stdlib file ends the runs paused in it.

## Behaviour that stays the same

I ran every row before the change and with the prototype. The test is `tests/agency-js/try-argument-behaviour`. Each node records its result and the order in which the JavaScript helpers ran. The two columns match for every row, except where the last column says otherwise.

| Shape | Result today | With the fix |
|---|---|---|
| `try takesString(boom("x"))`, where `boom` throws | failure `"x"`, `takesString` does not run | same |
| the same inside a `def` | the failure carries the function's name | same |
| `try takesResult(returnsFailure())`, where the parameter is a `Result` | success: `takesResult` receives the failure as a value | same |
| `try takesString(returnsFailureUntyped())`, where the parameter is a `string` | the returned failure, with `takesString` in `skippedFunctions` | same |
| `try takesResult(returnsSuccess())` | `takesResult` receives the `success` whole | same |
| `try takesAny(lookAlike())` | `takesAny` runs | same |
| `try add(boom("a"), noteNumber("b", 2))` | failure `"a"`, the second argument does not run | same |
| `try add(noteNumber("a", 1), boom("b"))` | first argument runs, failure `"b"` | same |
| `try takesString(wrap(boom("x")))` | failure `"x"`, neither `wrap` nor `takesString` runs | same |
| `try add(gated(1), 10)`, `gated` pauses, then approved | success `11`, `gated` runs once | same |
| the same, rejected | the rejection failure, `rejected: true`, `add` skipped | same |
| the same inside `handle { } with approve` | success `11`, no pause | same |
| the same inside `handle { } with reject` | the rejection failure | same |
| `try add(gated(1), 10) with approve`, the argument raises | success `11`, no pause | same |
| the same `with reject` | the rejection failure | same |
| `try gatedText(note("x")) with approve`, the tried call raises | success, no pause | same |
| the same `with reject` | the rejection failure | same |
| `try add(gated(1), 10) with propagate`, the argument raises | pauses for the person; approved gives `11`; rejected gives the rejection | same |
| `try wipe(boom("x"))`, where `wipe` is a `destructive def` | failure with `destructiveRan: true` | same |
| `try wrap(boomD("x"))`, where `boomD` is a destructive JavaScript import that throws | failure with `destructiveRan: false` | same |
| `try takesString(wipe("x"))`, then the function returns a failure | that failure has `destructiveRan: true` | same |
| `try add(boom("x"), 1) catch 99` | `99` | same |
| `if (isFailure(try takesString(boom("x"))))` | the branch is taken | same |
| `return try takesString(wrap(note("x")))` | success | same |
| a tried call with an argument call inside a `map` block | success | same |
| `try gatedText(note("argument ran"))`, `gatedText` pauses, approved | success, and `note` runs **twice** | success, and `note` runs **once** |
| the same, rejected | the rejection failure, and `note` runs **twice** | the rejection failure, and `note` runs **once** |
| the same `with propagate`, approved and rejected | pauses for the person, and `note` runs **twice** | pauses for the person, and `note` runs **once** |
| the same `with propagate` inside `handle { } with approve` | still pauses for the person, and `note` runs **twice** | still pauses for the person, and `note` runs **once** |

Other things that stay the same, with the reason:

- **The checkpoint, the function name and the arguments on the failure.** A lifted argument is handed the same `checkpoint`, `functionName` and `args` options as the tried call, built by the same lines of `processTryExpression`. It is handed no `destructiveRan` option. The next section compares every field. In the tests the checkpoint is `null` in both columns, because the test functions do not open a resumable scope.
- **Guard trips, cancels, pauses and restores.** `tryArgument` calls `__tryCall` for its `catch`, so the rules about which errors are thrown onward are the existing lines of `__tryCall` (`lib/runtime/result.ts:328` to `395`). The plan does not copy them.
- **An interrupt raised inside an argument.** Today the interrupts come back as the value of the argument. `__call` refuses to pass them into `f` and returns them as the result of `f` (`findInterruptArg`, `lib/runtime/call.ts:31`), `__tryCall` passes them through, and the statement halts. With the fix the argument's own statement halts.
- **An aborted argument.** The same two paths, through `findAbortedArg` today and through the assignment's aborted guard with the fix.

## Behaviour that changes

**Mark items 2 to 4 for the PR description.**

1. **A call in the argument of a tried call runs once across a pause.** This is the fix.
2. **Order, when a tried call and a hoisted call share one statement.** In `h(try f(g(x)), k())` the call `k()` is hoisted today and the `try` is not, so the order today is `k`, `g`, `f`. With the fix `g` is hoisted too, and the order is `g`, `k`, `f`. The order in the source is `g`, `f`, `k`. I found no program in the repo with this shape.
3. **Order, in a method chain under `try`.** In `try items.concat(a()).join(b())` today `a`, `concat`, `b`, `join` run in that order. With the fix `a` and `b` run first, then `concat` and `join`. Chains that are not under `try` already behave this way.
4. **`try f(llm("..."))` works.** Today it compiles and fails when it runs, with "llm is not defined". With the fix the `llm` call is a lifted argument and compiles as one.
5. **A `with` statement that the pass now rewrites is lowered like any other statement.** Calls beside the tried call in the same statement are hoisted, inside the `handle` block. A nested interrupt beside it, which fails the build today, is lifted inside the block and compiles.
6. **Step numbers.** A statement with a tried call that has argument calls is now two or more steps. See "Sensitive areas", point 2.

## What this plan does not fix

These shapes can still run a finished call again on resume. All of them are on the existing list in `docs/dev/compiler/hoist-calls.md`, and the tripwire still reports them.

- `ready && try f(g(x))`. The right side may never run, so nothing in it can move to an earlier statement.
- `f(try g(x))`. Here the tried call is itself an argument. A `try` is never moved to a temp, today or with this plan, so `g` runs again if `f` pauses. For the same reason `try f(try g(h(x)))` is left whole.
- An operand with a nested interrupt or a checked cast, such as `try f(g(x), y as T!)`.
- A block argument inside a tried call, `try f() as item { ... }`, when the call has no argument calls. The block's own statements are not hoisted, as today.

`try async f(g(x))` is not on this list because it does not compile. The compiler refuses it with AG1026, "`async add(one(), 2)` must start a statement", with the type checker off. `async try f(g(x))` is a parse error. I ran both. `walkTry` needs no rule for an `async` operand.

## Sensitive areas

**1. Generated code before and after.** Shown above for a node, a function with two arguments, `try llm`, and a `with` statement. All of it is compiler output.

**2. Checkpoint format, step numbers, frame layout.**

- The checkpoint format does not change. No field is added to a checkpoint, a frame, or a failure. No schema in `lib/runtime/state/schemas.ts` changes.
- A `__hoist_N` local of a lifted argument holds a wrapper object, `{ thrown, value }` or `{ thrown, failure }`. It is plain data. Failures and arbitrary values are already stored in locals. The unit test "recognises a thrown record that went through JSON" covers the round trip.
- Step numbers change in a function or node that contains `try f(g(...))`. Each lifted argument adds one step before the statement, so later statements move down. Under `with`, the new steps are inside the `handle` call, which was one step and stays one step, so statements after it keep their numbers. The module's hash still changes.
- What that means for saved runs is in "What the upgrade means for saved runs".
- A module without the shape compiles to the same bytes, so its fingerprint is the same and its old checkpoints resume.

**3. Fixtures.** With the prototype applied I ran `node dist/scripts/regenerate-fixtures.js`, which is what `make fixtures` runs. It changed no existing file, `tests/typescriptGenerator/withModifier.mjs` included. No fixture under `tests/typescriptGenerator`, `tests/typescriptBuilder` or `tests/typescriptPreprocessor` has a tried call with a call in its arguments. So the count of changed fixtures is zero. The plan adds one new fixture pair, `tests/typescriptGenerator/tryArguments.agency` and its `.mjs`.

One existing unit test changes on purpose: "does not descend into a try operand at all" in `lib/preprocessors/hoistCalls.test.ts:224`. It states the old ruling. Task 2 replaces it.

**4. Handlers are never skipped.**

- The temps are returned by `walk` and placed by `rewriteStatement` directly before the statement they came from, in the same statement list (`lib/preprocessors/hoistCalls.ts:332`). A statement inside the body of a `handle` block keeps its temps inside that body.
- A `with` statement that holds the shape becomes a `handle` block with the same builtin handler, and the temps and the tried call are its body. The generated code above shows one `runner.handle` call around all of them. Eight test rows check it: an interrupt raised by the argument and one raised by the tried call, each answered by `with approve` and by `with reject`, each sent to the person by `with propagate`, and `with propagate` still reaching the person inside an outer handler that approves.
- A `with` statement that does not hold the shape or a `?` is returned unchanged.
- A handler function, `with (intr) { ... }`, is never entered by the pass (`recurseSlots`, `lib/preprocessors/hoistCalls.ts:351`). A `try` inside one compiles as today.
- No handler registration code changes.

**5. Size.** The change to `lib/backends/typescriptBuilder.ts` is 29 added lines and 1 changed: 11 in `processTryExpression` and a new private method of 18. `lib/runtime/prompt.ts` is not touched. Interrupt code is not touched. Nothing is refactored.

---

## Tasks

Work in the worktree `/Users/adityabhargava/agency-lang/packages/agency-lang/.worktrees/try-resume-desync/packages/agency-lang`. Paths below are relative to it. Save the output of every test run to a file. The commands below write to `$LOGS`, which stands for a scratch folder outside the repo.

The prototype's full diff, unit tests included, is at `/private/tmp/claude-501/s/625452844567/scratchpad/try-desync/prototype4.patch`. The scratch folder can be cleared, so every piece of it is also written out below.

### Task 1: the failing tests

The five tests are in the worktree, uncommitted. All five fail on `origin/main` for the reason given, and all five pass with the prototype.

**1a. `tests/agency-js/try-argument-resume/`** is the program from issue #1506: `agent.agency`, `test.js`, `fixture.json`. It runs `loopTry` and `loopTryNestedArg`, round-trips each checkpoint through JSON, and expects `"success: inner done: hi"` from both.

- Red today: `loopTryNestedArg` returns the desync failure.
- It would fail again if an argument call of a tried call were left inside the thunk.

**1b. `tests/agency/hoist/try-argument-pause.agency`** and `.test.json` are the smallest program, shown under "The cause of #1506". Expected output `"success: 5"`.

- Red today: the desync failure for `double`.
- It sits beside the other hoist tests from PR #655 and uses their convention: one node, one `interruptHandlers` entry, an exact match.

**1c. `tests/agency-js/try-handle-resume/`** is the reduction of #1629.

- Red today: `triedInHandle` returns "function \"costs\" tried to claim the saved state of \"deep\"".
- It would fail again if the first desync were swallowed by the `try` and a later call took a deeper frame.

**1d. `tests/agency-js/try-argument-llm/`** has two nodes, with `llmMocks.json` scripting the model.

- `triedLlm` is `try llm("Call ${topic()}.", { tools: toolList() })`. The model calls a tool that raises an interrupt, so the run pauses inside the tool loop. Red today: "function \"topic\" tried to claim the saved state of \"runPrompt\"". The fixture also checks that `topic` and `toolList` each ran once.
- `llmAsArgument` is `try wrap(llm("Say hi."))`. Red today: "llm is not defined". It would fail if a lifted argument that is an `llm` call stopped taking the `llm` path in `triedCallBody`.
- `docs/dev/contributing/message-thread-tests.md` indexes tests about message threads. This test asserts nothing about messages, so it gets no entry there.

**1e. `tests/agency-js/try-argument-behaviour/`** has one node per row of the table in "Behaviour that stays the same": `agent.agency`, `helpers.js`, `test.js`, `fixture.json`. The fixture is the output of today's compiler, except that six entries expect `note` to have run once.

- Red today: nine entries. In six, `notes` is `["argument ran", "argument ran"]`: `interruptInCallee`, `withPropagateCalleeRaises` and `withPropagateInsideApprove`, each approved and rejected. The other three are `forLoopPauseThrowPause`, `secondArgPauses` and `blockSameNamePause`, described below.
- What each row would catch:
  - `thrownInArgumentNode`, `thrownInArgumentOfNode`: a throw in an argument escaping the `try`, or a failure without the function's name.
  - `returnedFailureToResultParam`, `returnedSuccessToResultParam`: an argument's returned `Result` being unwrapped or treated as a throw.
  - `returnedFailureToStringParam`: failure propagation no longer skipping the call.
  - `lookAlikeArgument`: returned data being read as a throw. It fails on the first version of the prototype.
  - `firstOfTwoThrows`: a later argument running after an earlier one threw.
  - `secondOfTwoThrows`, `twoArguments`: arguments running out of order.
  - `nestedThrow`, `nestedValue`: a throw not travelling through a nested call, or a nested call receiving the wrapper in place of the value.
  - `interruptInArgumentApproved`, `interruptInArgumentRejected`: a lifted argument that pauses not halting its statement, or a rejection not reaching `f`.
  - `insideHandleBlock`, `insideRejectingHandleBlock`: a lifted argument landing outside its handler.
  - `withApprove`, `withReject`: an interrupt raised by the lifted argument not being answered by the statement's handler.
  - `withApproveCalleeRaises`, `withRejectCalleeRaises`: an interrupt raised by the tried call not being answered by it.
  - `withPropagateArgumentRaises`, `withPropagateCalleeRaises`: `with propagate` no longer reaching the person, or the argument running twice across the pause.
  - `withPropagateInsideApprove`: an outer approving handler answering what `with propagate` should send to the person.
  - `destructiveCalleeArgumentThrowsNode`: the `destructiveRan` mark changing.
  - `destructiveArgumentNode`: a destructive lifted argument no longer setting the caller's flag.
  - `insideBlock`: a temp being read from the wrong frame inside a block.
  - `failureOptions`: any field of a failure from a throwing argument changing. Its eight cases are in "The failure options, field by field". It fails on the version of the prototype that gave a lifted argument its own `destructiveRan` option.
  - `handleResumeKeepsHandler`: the handler not answering an interrupt raised after a resume. The first interrupt goes to the person, and the handler rejects the second. It passes on `origin/main`. I saw it fail by making `Runner.handle` register an empty handler on a resume: the second interrupt then reached the person as a second pause, and the result was `success(1)`.
  - `forLoopPauseThrowPause`: a later loop iteration reading the thrown wrapper an earlier iteration left in the temp. Red today, where the helper runs for `arg0, arg0, arg1, arg2, arg2`. With the fix it runs for `arg0, arg1, arg2`, and the result is `["ok:10","fail:boom arg1","ok:12"]` on both.
  - `secondArgPauses`: the first argument's wrapper not surviving the checkpoint when the second argument pauses. Red today, where the first argument runs twice.
  - `blockSameNamePause`: `readArgumentValues` walking into a block. The statement and the block each have a temp named `__hoist_0`. Red today with a desync for `listFor`. I saw it fail for its stated reason by making `readArgumentValues` rewrite inside the block: the result became `[null, null]`.
  - `catchFallback`, `inCondition`, `inReturn`: a `try` in those positions losing its lifted arguments or its failure.

Steps:

- [ ] Run the four agency-js tests and the agency test on the unchanged build. Expect all five to fail as described.

```bash
AGENCY_USE_TEST_LLM_PROVIDER=1 pnpm run agency test js tests/agency-js/try-argument-resume > $LOGS/red-1.log 2>&1
AGENCY_USE_TEST_LLM_PROVIDER=1 pnpm run agency test js tests/agency-js/try-handle-resume > $LOGS/red-2.log 2>&1
AGENCY_USE_TEST_LLM_PROVIDER=1 pnpm run agency test js tests/agency-js/try-argument-llm > $LOGS/red-3.log 2>&1
AGENCY_USE_TEST_LLM_PROVIDER=1 pnpm run agency test js tests/agency-js/try-argument-behaviour > $LOGS/red-4.log 2>&1
AGENCY_USE_TEST_LLM_PROVIDER=1 pnpm run agency test run tests/agency/hoist/try-argument-pause.agency > $LOGS/red-5.log 2>&1
```

- [ ] Commit the five tests.

### Task 2: unit tests for the new rule

All three sets below were written with the prototype applied and pass with it. For each I broke the line it guards and watched the named test fail. The table after the code lists each break.

**`lib/preprocessors/hoistCalls.test.ts`.** Replace the test at line 224, "does not descend into a try operand at all", with these. They use the file's helpers `bodyOf`, `stmts` and `temps`.

```ts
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

  it("does not lift from a try on the right of a short-circuit", () => {
    const body = hoistCallsInScope(
      bodyOf(`
def f(url: string, ready: boolean): any {
  const t = ready && try parse(fetchBody(url))
  return t
}`),
    );
    expect(temps(body)).toHaveLength(0);
  });

  it("leaves a try operand whole when it holds another try, and uses no temp number", () => {
    const body = stmts(
      hoistCallsInScope(
        bodyOf(`
def f(url: string): any {
  const t = try parse(try fetchBody(clean(url)))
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
```

**`lib/preprocessors/hoistPositions.test.ts`.** Add two rows to `PROGRAMS`, after the row "an unwrap under with". The file's agreement test runs the real pass on each row and checks the position model gives the same answer.

```ts
  [
    "a call beside a tried call under with",
    "const r = pair(target(), try use(other(a))) with approve",
  ],
  ["an argument of a tried call under with", "const r = try use(target()) with approve"],
```

**`lib/runtime/result.test.ts`.** Add at the end of the file:

```ts
describe("__tryCall with lifted arguments", () => {
  const opts = { functionName: "caller" };
  const thrownRecord = () => ({ thrown: true as const, failure: failure("first threw") });

  it("wraps the value of an argument", async () => {
    const result = await __tryCall(undefined, async () => 5, opts, {
      earlier: [],
      isArgument: true,
    });
    expect(result).toEqual({ thrown: false, value: 5 });
  });

  it("wraps a failure an argument returns as a value, not as a throw", async () => {
    const returned = failure("returned");
    const result: any = await __tryCall(undefined, async () => returned, opts, {
      earlier: [],
      isArgument: true,
    });
    expect(result.thrown).toBe(false);
    expect(result.value).toBe(returned);
  });

  it("records what an argument threw as the failure try would have built", async () => {
    const result: any = await __tryCall(
      undefined,
      async () => {
        throw new Error("boom");
      },
      opts,
      { earlier: [], isArgument: true },
    );
    expect(result.thrown).toBe(true);
    expect(isFailure(result.failure)).toBe(true);
    expect(result.failure.error).toBe("boom");
    expect(result.failure.functionName).toBe("caller");
  });

  it("does not run an argument after an earlier one threw, and hands the record on", async () => {
    const fn = vi.fn(async () => 2);
    const first = thrownRecord();
    const result = await __tryCall(undefined, fn, opts, {
      earlier: [{ thrown: false, value: 1 }, first],
      isArgument: true,
    });
    expect(fn).not.toHaveBeenCalled();
    expect(result).toBe(first);
  });

  it("does not run the tried call after an argument threw, and returns that failure", async () => {
    const fn = vi.fn(async () => "ran");
    const first = thrownRecord();
    const result = await __tryCall(undefined, fn, opts, { earlier: [first] });
    expect(fn).not.toHaveBeenCalled();
    expect(result).toBe(first.failure);
  });

  it("marks the failure destructiveRan when the tried call is destructive", async () => {
    const first = thrownRecord();
    const result: any = await __tryCall(
      undefined,
      async () => "ran",
      { ...opts, destructiveRan: true },
      { earlier: [first] },
    );
    expect(result.error).toBe("first threw");
    expect(result.destructiveRan).toBe(true);
    expect(first.failure.destructiveRan).toBe(false);
  });

  it("runs the tried call when every argument returned, whatever the values look like", async () => {
    const lookAlike = { thrown: true, failure: success("forged") };
    const result = await __tryCall(undefined, async () => "ran", opts, {
      earlier: [
        { thrown: false, value: failure("returned") },
        { thrown: false, value: lookAlike },
      ],
    });
    expect(result).toEqual(success("ran"));
  });

  it("lets a cancellation thrown by an argument through", async () => {
    await expect(
      __tryCall(
        undefined,
        async () => {
          throw new AgencyCancelledError("cancelled");
        },
        opts,
        { earlier: [], isArgument: true },
      ),
    ).rejects.toBeInstanceOf(AgencyCancelledError);
  });

  it("recognises a thrown record that went through JSON", async () => {
    const fn = vi.fn(async () => "ran");
    const first = JSON.parse(JSON.stringify(thrownRecord()));
    const result: any = await __tryCall(undefined, fn, opts, { earlier: [first] });
    expect(fn).not.toHaveBeenCalled();
    expect(result.error).toBe("first threw");
  });

  it("returns an argument's interrupts unwrapped, so the statement halts on them", async () => {
    const interrupts = [{ type: "interrupt", interruptId: "i1" }];
    const result = await __tryCall(undefined, async () => interrupts, opts, {
      earlier: [],
      isArgument: true,
    });
    expect(result).toBe(interrupts);
  });

  it("returns an aborted argument unwrapped", async () => {
    const aborted = AbortedResult.fromError(
      undefined,
      new AgencyCancelledError("cancelled"),
      new State(),
      "block",
    );
    const result = await __tryCall(undefined, async () => aborted, opts, {
      earlier: [],
      isArgument: true,
    });
    expect(result).toBe(aborted);
  });
});
```

**Each break, and the tests it made fail.** The log is `r2-mutations.log`, and `r3-mut.log` for the last re-run.

| Line broken | Tests that failed |
|---|---|
| `tryArgument` returns the bare value | "wraps the value of an argument", "wraps a failure an argument returns as a value" |
| `tryArgument` ignores a failure outcome | "records what an argument threw" |
| an argument with an earlier throw returns the failure, not the wrapper | "does not run an argument after an earlier one threw, and hands the record on" |
| the tried call returns the wrapper, not its failure | "does not run the tried call after an argument threw", "marks the failure destructiveRan", "recognises a thrown record that went through JSON" |
| `stampTriedCall` never stamps | "marks the failure destructiveRan" |
| `stampTriedCall` changes the failure in place | "marks the failure destructiveRan", on its last line |
| `firstThrownArgument` also looks inside `value` | "runs the tried call when every argument returned, whatever the values look like" |
| the earlier-throw check is removed | both "does not run" tests, the stamp test, the JSON test |
| `tryArgument` catches every throw | "lets a cancellation thrown by an argument through" |
| interrupts and aborted results are wrapped | "returns an argument's interrupts unwrapped", "returns an aborted argument unwrapped" |
| `walk` has no `try` branch | the two lift tests, the `.value` test, the three `with` tests |
| references are not read through `.value` | "lifts a call in a try operand's argument", "reads an earlier temp through .value" |
| argument temps get no earlier temps | "hands each lifted argument the temps before it" |
| an abandoned rewrite keeps its temp numbers | "leaves a try operand whole when it holds another try, and uses no temp number" |
| `walk` has no `catch` branch | "lifts the arguments of a try on the left of catch" |
| `rewritesWithStatement` ignores a tried call | the three `with` tests |
| `hoistPositions.ts` keeps the old condition | "a call beside a tried call under with" |
| temps that are not plain calls are lifted | "leaves a try operand whole when it holds another try" |

One test has no break of its own: "recognises a thrown record that went through JSON" fails only together with others. An earlier draft had a unit test for a temp of the same name inside a block argument. It could not fail for its stated reason, so the behaviour row `blockSameNamePause` replaces it.

- [ ] Add the tests. Run them and expect the new ones to fail, because the code is not there yet.

```bash
npx vitest run lib/preprocessors/hoistCalls.test.ts lib/preprocessors/hoistPositions.test.ts lib/runtime/result.test.ts > $LOGS/unit-red.log 2>&1
```

- [ ] Commit.

### Task 3: `__tryCall` learns about lifted arguments

File: `lib/runtime/result.ts`.

Add this above `__tryCall`, after `isFailure`:

```ts
/** What the temp of a lifted `try` argument holds. The runtime builds one
 *  for every argument, so a value an argument returns is never read as a
 *  throw, whatever its shape. Plain objects, because the temp is a frame
 *  local and is saved in checkpoints. */
type ArgumentValue = { thrown: false; value: unknown };
type ArgumentThrow = { thrown: true; failure: ResultFailure };
type TriedArgument = ArgumentValue | ArgumentThrow;

/** The lifted arguments of one `try`, as the hoist pass arranged them
 *  (`walkTry` in lib/preprocessors/hoistCalls.ts). `earlier` holds the
 *  temps of the argument calls that come before this call in evaluation
 *  order. `isArgument` is set when this call is itself one of those
 *  arguments, and not the tried call. */
export type LiftedTryArguments = { earlier: TriedArgument[]; isArgument?: boolean };

function firstThrownArgument(earlier: TriedArgument[]): ArgumentThrow | undefined {
  return earlier.find((argument): argument is ArgumentThrow => argument.thrown);
}

/** The failure of a `try` whose argument threw. A `try` of a destructive
 *  function marks every failure it builds from a throw with
 *  `destructiveRan`. A throw in an argument was such a failure when the
 *  operand was one expression, so the mark is kept. */
function stampTriedCall(thrown: ResultFailure, opts?: FailureOpts): ResultFailure {
  if (opts?.destructiveRan && !thrown.destructiveRan) {
    return { ...thrown, destructiveRan: true };
  }
  return thrown;
}

/** Run one lifted argument of a tried call: for `try f(g(x))`, this runs
 *  `g(x)`. Wraps the argument's value, a returned Result included. When
 *  the argument throws something `try` turns into a failure, wraps that
 *  failure. Interrupts and aborted results are not wrapped: the statement
 *  that holds the temp stops on them, as it does after any call. */
async function tryArgument(log: AbortLog, fn: () => any, opts?: FailureOpts): Promise<unknown> {
  // Wrapping the value in a success keeps __tryCall from reading it: it
  // hands a Result back as it is, and builds a failure only from a throw.
  const outcome = await __tryCall(log, async () => success(await fn()), opts);
  if (isFailure(outcome)) {
    const thrown: ArgumentThrow = { thrown: true, failure: outcome };
    return thrown;
  }
  const value = outcome.value;
  if (hasInterrupts(value) || isAborted(value)) {
    return value;
  }
  const returned: ArgumentValue = { thrown: false, value };
  return returned;
}
```

Change the head of `__tryCall`. The body below the new block does not change:

```ts
export async function __tryCall(
  log: AbortLog,
  fn: () => any,
  opts?: FailureOpts,
  lifted?: LiftedTryArguments,
): Promise<ResultValue> {
  if (lifted) {
    // An earlier argument threw. Nothing after it runs, as nothing after it
    // ran when the operand was one expression, and its failure is the
    // failure of the whole `try`.
    const thrown = firstThrownArgument(lifted.earlier);
    if (thrown) {
      return (lifted.isArgument ? thrown : stampTriedCall(thrown.failure, opts)) as ResultValue;
    }
    if (lifted.isArgument) {
      return (await tryArgument(log, fn, opts)) as ResultValue;
    }
  }
  try {
    const value = await fn();
    // ... the rest of the function is unchanged ...
```

Why `tryArgument` calls `__tryCall`: the rules for which thrown errors become failures are the `catch` of `__tryCall`. An argument must follow the same rules. `__tryCall` hands back a `Result` its function returns without reading inside it, and builds a failure only from a throw. So the thunk returns `success(<the argument's value>)`. A failure outcome then means the argument threw, and any other outcome is that success with the argument's value in it.

The two casts to `ResultValue` are there because `__tryCall` is declared to return a `Result`, and in argument mode it returns the wrapper. Generated code is not type checked, and the one TypeScript caller, `lib/stdlib/thread.ts:764`, passes three arguments and gets a `Result` as before. The function already returns interrupts and aborted results with `as any` for the same reason.

- [ ] Make the change. Run `npx vitest run lib/runtime/result.test.ts > $LOGS/unit-3.log 2>&1`. Expect the Task 2 runtime tests to pass.
- [ ] Run `pnpm run typecheck > $LOGS/typecheck-3.log 2>&1`. Expect exit 0.
- [ ] Commit.

### Task 4: two fields on the node

File: `lib/types/tryExpression.ts`. The whole file becomes:

```ts
import { BaseNode } from "./base.js";
import type { FunctionCall } from "./function.js";
import type { ValueAccess } from "./access.js";
import type { VariableNameLiteral } from "./literals.js";

export type TryExpression = BaseNode & {
  type: "tryExpression";
  call: FunctionCall | ValueAccess;
  /** Set by the hoist pass, never by the parser. The temps that hold this
   *  try's lifted argument calls, in evaluation order. See
   *  docs/dev/compiler/hoist-calls.md. */
  argumentTemps?: VariableNameLiteral[];
  /** Set by the hoist pass: this try is one of those temps. */
  isArgument?: boolean;
};
```

File: `lib/utils/node.ts`, in `walkNodes`, the `tryExpression` branch near line 436. Add the last two lines:

```ts
    } else if (node.type === "tryExpression") {
      // (the existing comment stays)
      yield* walkNodes([node.call as AgencyNode], [...ancestors, node], scopes);
      // The temps the hoist pass lifted this try's arguments into.
      yield* walkNodes(node.argumentTemps ?? [], [...ancestors, node], scopes);
```

The scope resolver runs after the hoist pass and finds variable references through `walkNodes`. Without this line the references in `argumentTemps` would have no scope, and the builder could not print them.

File: `lib/utils/expressionSlots.ts:346`. The slot stays `opaque`. Replace the comment, which will no longer be true:

```ts
    case "tryExpression":
      // Opaque to every generic rewriter: the operand compiles into the
      // __tryCall thunk, the error boundary of the try. The hoist pass has
      // a rule of its own for the calls in its arguments (walkTry in
      // hoistCalls.ts), which keeps each lifted call inside the boundary.
      return [slot(n.call, "opaque", (o, e) => ({ ...o, call: e }) as AgencyNode)];
```

- [ ] Make the changes. Run `pnpm run typecheck > $LOGS/typecheck-4.log 2>&1`. Expect exit 0.
- [ ] Commit.

### Task 5: `walkTry`, and the `with` rewrite

File: `lib/preprocessors/hoistCalls.ts`.

**In `walk`**, directly above the `castExpression` branch at line 414, add:

```ts
  if (node.type === "tryExpression") {
    return walkTry(node, counter);
  }

  if (
    node.type === "binOpExpression" &&
    node.operator === "catch" &&
    node.left?.type === "tryExpression"
  ) {
    // The left side of `catch` is opaque, but a try keeps its own lifted
    // arguments inside its error boundary, so they may still be lifted.
    const tried = walkTry(node.left, counter);
    return { temps: tried.temps, expr: { ...node, left: tried.expr } };
  }
```

The `catch` branch is there because the table marks the left side of `catch` as opaque, so the generic loop never reaches a `try` written as `try f(g(x)) catch fallback`. The fallback on the right is not touched.

**Above `walkChain`**, add:

```ts
/** A `try` operand. The tried call stays where it is, and the calls in its
 *  arguments become temps, each one a `try` of its own that is marked as an
 *  argument:
 *
 *    const r = try outer(same(text))
 *
 *    const __hoist_0 = try same(text)        // isArgument
 *    const r = try outer(__hoist_0.value)    // argumentTemps: [__hoist_0]
 *
 *  The runtime wraps what an argument temp holds: `{ thrown: false, value }`,
 *  or `{ thrown: true, failure }` when the call threw. The tried call, and
 *  every later argument, is handed the earlier temps and does not run when
 *  one of them threw, so the failure is the one the original `try` would
 *  have produced. See docs/dev/compiler/hoist-calls.md.
 *
 *  Only calls are lifted. An operand that holds a nested interrupt, a
 *  checked cast, or another `try` is left whole. */
function walkTry(node: any, counter: Counter): Extraction {
  // Number the temps on a copy of the counter, and keep the numbers only
  // when the operand is rewritten.
  const trial: Counter = { n: counter.n };
  const operand = walk(node.call, trial, false);
  if (operand.temps.length === 0 || !operand.temps.every(isLiftedCall)) {
    return { temps: [], expr: node };
  }
  counter.n = trial.n;
  const names = operand.temps.map((temp: any) => temp.variableName as string);
  const temps = operand.temps.map((temp: any, index: number) => {
    return {
      ...temp,
      value: {
        type: "tryExpression",
        call: readArgumentValues(temp.value, names),
        isArgument: true,
        argumentTemps: argumentRefs(operand.temps.slice(0, index)),
        loc: temp.loc,
      },
    } as AgencyNode;
  });
  const tried = {
    ...node,
    call: readArgumentValues(operand.expr, names),
    argumentTemps: argumentRefs(operand.temps),
  };
  return { temps, expr: tried };
}

/** True for `const __hoist_N = <call>`, the one kind of temp walkTry lifts. */
function isLiftedCall(temp: any): boolean {
  return temp.type === "assignment" && ["functionCall", "valueAccess"].includes(temp.value?.type);
}

function argumentRefs(temps: any[]): AgencyNode[] {
  return temps.map((temp) => {
    return { type: "variableName", value: temp.variableName, loc: temp.loc } as AgencyNode;
  });
}

/** Replace each reference to one of the temps in `names` with a read of
 *  its `.value`, because the runtime wraps what an argument temp holds.
 *  The recursion follows expressionSlots, so it never enters a block body,
 *  where a temp of the same name belongs to the block's own frame. */
function readArgumentValues(node: any, names: string[]): any {
  if (!node || typeof node !== "object") {
    return node;
  }
  if (node.type === "variableName" && names.includes(node.value)) {
    return {
      type: "valueAccess",
      base: node,
      chain: [{ kind: "property", name: "value" }],
      loc: node.loc,
    };
  }
  return expressionSlots(node).reduce(
    (owner, slot) => slot.write(owner, readArgumentValues(slot.expr, names)),
    node,
  );
}

/** True when the pass rewrites a `with` statement into a `handle` block:
 *  it holds the `?` operator, or a tried call with a call in its arguments.
 *  Read by hoistPositions.ts, which must agree with the pass. */
export function rewritesWithStatement(stmt: any): boolean {
  if (containsUnwrap(stmt.statement)) {
    return true;
  }
  return rewriteStatement(stmt.statement, { n: 0 }).some(
    (node: any) => node.type === "assignment" && node.value?.isArgument === true,
  );
}
```

How it works, piece by piece:

- `walk(node.call, trial, false)` is the walker the pass already uses for a call that is the tail of its statement. The tried call itself stays in place, and the calls in its arguments come back as `temps`. Named arguments, splats, string interpolations, object and list literals, and method chains are all handled by the existing slot table, as they are for a call that is not under `try`.
- A temp made by `makeTemp` is `const __hoist_N = <call>`. `walkTry` wraps the value of each one in a `tryExpression` marked `isArgument`, and gives it the references to the temps before it.
- `readArgumentValues` turns each reference to one of this try's temps into `<temp>.value`, in the tried call and in the later temps. It recurses through `expressionSlots`, the table that says where expressions are. That table does not list a block's body, so the function never enters one. A block has its own frame and its own `__hoist_0`.
- When any temp is not a plain call, `walkTry` returns the node it was given. A nested interrupt makes a temp whose value is an `interruptStatement`, a checked cast makes one whose value is a `castExpression`, and an inner `try` with lifted arguments makes one whose value is a `tryExpression`. All three fail the check.
- The numbers are taken on a copy of the counter. They are written back only when the rewrite is kept.

**In `rewriteStatement`**, the `withModifier` case at line 264 becomes:

```ts
    case "withModifier": {
      // A `with` statement that holds the `?` operator, or a tried call with
      // a call in its arguments, is rewritten INSIDE its handler region: the
      // expansion becomes a `handle` block with the same builtin handler, so
      // every temp stays covered by the handler the author wrote. In a
      // runner scope `with approve` already compiles to the same
      // runner.handle a block does.
      if (rewritesWithStatement(stmt)) {
        return [
          {
            type: "handleBlock",
            body: rewriteStatement(stmt.statement, counter),
            handler: { kind: "functionRef", functionName: stmt.handlerName },
            loc: stmt.loc,
          } as unknown as AgencyNode,
        ];
      }
      // Otherwise fully opaque, including the statement body bodySlots
      // exposes: rewriting inside a `with` region would move work across
      // the modifier boundary, and its single-statement slot could not
      // hold temps anyway.
      return [stmt];
    }
```

The only change in the case is the condition, which was `containsUnwrap(stmt.statement)`, and the comment above it. `rewritesWithStatement` is in the block added above. It asks the pass itself: it rewrites the inner statement on a scratch counter and looks for an argument temp. So it is true exactly when `walkTry` would lift something, and it cannot disagree with `walkTry` about nested interrupts, casts or inner `try`s.

**The header comment** of the file. In the "Known residuals" paragraph at line 51, replace "try operands, `with`/`static` wrappers" with "a `try` operand that holds a nested interrupt, a checked cast, or another `try`, a `with` wrapper the pass does not rewrite, `static` wrappers".

File: `lib/preprocessors/hoistPositions.ts`. It models where the pass may lift, and its comment says its condition for `with` is "the pass's own condition, copied exactly". Make it call the pass's function:

```diff
@@ -1,8 +1,7 @@
 import type { AgencyNode } from "../types.js";
 import { bodySlots, type BodySlot } from "../utils/bodySlots.js";
 import { expressionSlots } from "../utils/expressionSlots.js";
-import { EXTRACTING_STATEMENT_KINDS } from "./hoistCalls.js";
-import { containsUnwrap } from "../utils/node.js";
+import { EXTRACTING_STATEMENT_KINDS, rewritesWithStatement } from "./hoistCalls.js";
 
 /** - "liftable": the pass lifts a call or checked cast out of here.
  *  - "stuck": inside a body the pass rewrites, in a position it leaves
@@ -112,9 +111,9 @@ function bodyStatus(owner: AgencyNode, slot: BodySlot, status: HoistStatus): Hoi
     return "handlerBody";
   }
   // `with` and `static`: fully opaque, including the statement they wrap.
-  // Except a `with` statement holding the `?` operator: the pass rewrites
-  // that one inside a `handle` block, so its positions stay liftable.
-  if (owner.type === "withModifier" && containsUnwrap(owner.statement)) {
+  // Except a `with` statement the pass rewrites inside a `handle` block,
+  // whose positions stay liftable.
+  if (owner.type === "withModifier" && rewritesWithStatement(owner)) {
     return status;
   }
   if (slot.single && status === "liftable") {
```

- [ ] Make the changes. Run `npx vitest run lib/preprocessors lib/utils/expressionSlots.test.ts > $LOGS/unit-5.log 2>&1`. Expect every test to pass, the Task 2 tests and the agreement test in `hoistPositions.test.ts` included.
- [ ] Commit.

### Task 6: the builder passes the lifted arguments

File: `lib/backends/typescriptBuilder.ts`, method `processTryExpression` at line 1513.

First, a lifted argument gets no `destructiveRan` option. Add one line to the condition at line 1536, and one sentence to the comment above it:

```ts
      // the caller-side outcome flip instead. A lifted argument sets no
      // mark of its own: the tried call's __tryCall adds this one.
      if (
        !node.isArgument &&
        node.call.type === "functionCall" &&
        this.compilationUnit.destructiveFunctions[node.call.functionName]
      ) {
```

Then replace the method's last line and closing brace:

```ts
    return ts.await(ts.call(ts.id("__tryCall"), args));
  }
```

with:

```ts
    const lifted = this.liftedTryArguments(node);
    if (lifted) {
      if (scope.type !== "function") {
        // Only a function passes failure options. Hold their position.
        args.push(ts.id("undefined"));
      }
      args.push(lifted);
    }
    return ts.await(ts.call(ts.id("__tryCall"), args));
  }

  /** The fourth argument of `__tryCall`, for a `try` the hoist pass marked
   *  (`walkTry` in lib/preprocessors/hoistCalls.ts): the temps of the
   *  argument calls before this one, and whether this call is itself a
   *  lifted argument. Null for every other `try`. */
  private liftedTryArguments(node: TryExpression): TsNode | null {
    const temps = node.argumentTemps ?? [];
    if (!node.isArgument && temps.length === 0) {
      return null;
    }
    const lifted: Record<string, TsNode> = {
      earlier: ts.arr(temps.map((temp) => this.processNode(temp))),
    };
    if (node.isArgument) {
      lifted.isArgument = ts.bool(true);
    }
    return ts.obj(lifted);
  }
```

Nothing else in the builder changes. `triedCallBody` already builds the thunk for both an ordinary call and an `llm` call. The assignment code already adds the halt-on-interrupt guard after any `try` on the right side. A `try` that the hoist pass did not mark has neither field, `liftedTryArguments` returns null for it, and it prints as before.

- [ ] Make the change.
- [ ] Run `pnpm run build > $LOGS/build-6.log 2>&1`. The compiler and runtime are TypeScript, so `make` is not needed yet.
- [ ] Run the five tests from Task 1 again. Expect all five to pass.
- [ ] Run the existing tests that contain the shape or exercise `with` and destructive tracking. Expect all to pass, as they did with the prototype.

```bash
for t in tests/agency/hoist/eval-order.agency tests/agency/stdlib-destructive.agency tests/agency/tool-rename.agency tests/agency/file-paths.agency tests/agency/agents/codingTools.agency tests/agency/unwrap/handlers.agency tests/agency/return-with-modifier.agency tests/agency/destructive-tracking.agency tests/agency/destructive-tracked-in-compound.agency; do
  AGENCY_USE_TEST_LLM_PROVIDER=1 pnpm run agency test run $t >> $LOGS/existing-6.log 2>&1
done
```

- [ ] Run `pnpm run typecheck > $LOGS/typecheck-6.log 2>&1`. Expect exit 0.
- [ ] Commit.
- [ ] Run `make > $LOGS/make-6.log 2>&1`. The stale artifacts are the compiled stdlib and agent, which `pnpm run build` does not rebuild. Seventeen tried calls in eight shipped modules are lowered the new way, ten of them in `stdlib/safeBash.agency`.
- [ ] Run `tests/agency/safeBash.agency` and `tests/agency/safeBashSteps.agency` with `--check-capabilities`. Expect 211 of 211 and 24 of 24.
- [ ] Run `tests/agency-js/agent-oneshot` and `tests/agency-js/agent-repl` with `HOME` set to a scratch folder, because three agent modules have the shape. Expect both to pass.

### Task 7: one fixture, and the dev docs

**The fixture.** Create `tests/typescriptGenerator/tryArguments.agency`:

```
def titleFor(topic: string): string {
  return "About ${topic}"
}

def toolsFor(topic: string): any[] {
  return []
}

def wrap(s: string): string {
  return "[${s}]"
}

def add(a: number, b: number): number {
  return a + b
}

def one(): number {
  return 1
}

def two(): number {
  return 2
}

destructive def wipe(name: string): string {
  return name
}

def twoArguments(): Result {
  const r = try add(one(), two())
  return r
}

def nested(): Result {
  const r = try wrap(wrap(titleFor("x")))
  return r
}

def withFallback(): number {
  const r = try add(one(), two()) catch 0
  return r
}

def underWith(): Result {
  const r = try add(one(), two()) with approve
  return r
}

def destructiveArgument(): Result {
  const r = try wrap(wipe("x"))
  return r
}

def destructiveCallee(): Result {
  const r = try wipe(wrap("x"))
  return r
}

def triedLlm(topic: string): Result {
  const reply = try llm("Write about ${titleFor(topic)}", { tools: toolsFor(topic) })
  return reply
}

def noArgumentCalls(): Result {
  const r = try add(1, 2)
  return r
}

def noArgumentCallsUnderWith(): Result {
  const r = try add(1, 2) with approve
  return r
}

node main() {
  const r = try add(one(), two())
  return r
}
```

With the prototype applied, `regenerate-fixtures.js` wrote its `.mjs` and changed no other fixture.

- [ ] Run `make fixtures > $LOGS/fixtures-7.log 2>&1`.
- [ ] Run `git status --short tests/`. Expect exactly one new file, `tests/typescriptGenerator/tryArguments.mjs`, and no modified fixture. If any existing fixture changed, stop. Do not edit the fixture or the comparison. Find out why the compiler's output changed for a file that has no tried call with argument calls.
- [ ] Read `tryArguments.mjs`. Check that `destructiveArgument` has no `destructiveRan` option on its argument step and `destructiveCallee` has one on its tried call, that `noArgumentCalls` has a three-argument `__tryCall`, that `noArgumentCallsUnderWith` has one step inside its `runner.handle`, that `underWith` has three, that `main` passes `undefined` as the third argument, and that `twoArguments` has `earlier` lists of length 0, 1 and 2.

**`docs/dev/compiler/hoist-calls.md`.** Mechanism and rule only.

In the table, replace the row "`try` operands, `catch` expressions" with these two:

```md
| the arguments of a tried call, `try f(g(x))` | each call becomes a temp that is a `try` of its own, marked as an argument; the tried call stays | a plain temp would move the call out of the error boundary. See "Calls in a `try` operand" below |
| the fallback of `catch` | opaque | it runs only when the left side is a failure |
```

Replace the row "`with`/`static` wrapped statements" with:

```md
| `with`/`static` wrapped statements | opaque, except a `with` statement that holds the `?` operator or a tried call with a call in its arguments, which is rewritten inside a `handle` block with the same handler | hoisting out would cross the approval region; the slot holds exactly one statement. `rewritesWithStatement` in `hoistCalls.ts` decides, and `hoistPositions.ts` calls it |
```

Add a section after "Temp naming". The text to paste is everything inside the four-backtick fence below, from the heading to the bullet about `try async f()`:

````md
## Calls in a `try` operand

```agency
const r = try add(first(), second())
```

compiles as if these statements had been written, where the comments show two fields no source syntax can set:

```agency
const __hoist_0 = try first()                          // isArgument, argumentTemps: []
const __hoist_1 = try second()                         // isArgument, argumentTemps: [__hoist_0]
const r = try add(__hoist_0.value, __hoist_1.value)    // argumentTemps: [__hoist_0, __hoist_1]
```

`walkTry` in `lib/preprocessors/hoistCalls.ts` builds them. All three compile to `__tryCall` (`lib/runtime/result.ts`), which receives the fields as its fourth argument:

- A `try` marked `isArgument` returns a wrapper the runtime builds: `{ thrown: false, value }`, or `{ thrown: true, failure }` when the call threw something `try` converts. `failure` is the failure the original `try` would have produced. A `Result` the call returns goes into `value`.
- Before running, every lifted call looks at the temps in `argumentTemps`. When one holds a throw, the call does not run. An argument returns the same wrapper. The tried call returns the wrapper's failure.
- Interrupts and an aborted result are not wrapped, so the guard after the assignment stops the statement.

So an argument that throws ends the `try` with its failure, no later argument runs, and a `Result` an argument returns is passed to the tried call as a value.

Rules:

- The runtime wraps every argument's value. Do not recognise a throw by the shape of a value an argument returned: returned data could then skip the tried call.
- The `tryExpression` slot in `expressionSlots.ts` stays `opaque`. Only `walkTry` reads a `try` operand, and it lifts calls only.
- An operand that holds a nested interrupt, a checked cast, or another `try` is left whole.
- A `try` on the left of `catch` gets the same treatment. A `try` on the right of `&&`, `||` or `??` does not.
- Under `with approve`, `with reject` or `with propagate`, the statement is rewritten inside a `handle` block with the same handler, so every temp stays in the handler's region.
- A lifted argument is handed the same checkpoint, function name and arguments as the tried call, so its failure names the same function. It is handed no `destructiveRan` option. The tried call adds that mark to an argument's failure when the tried call is destructive (`stampTriedCall`), which is the mark the failure had when the operand was one expression.
- `walkNodes` visits `argumentTemps`, which is how the scope resolver finds those references.
- `try async f()` is refused before the pass (AG1026).
````

In "The tripwire" section, in the sentence that lists the opaque positions, replace "catch expressions, try operands, and with-modified statements" with "catch fallbacks, a `try` used as an argument of another call, a `try` operand that holds a nested interrupt, a checked cast or another `try`, and with-modified statements the pass does not rewrite".

**`docs/dev/language/with-approve.md`.** Its statement that a `with` in a runner scope compiles to `runner.handle()` stays true. Add at the end of the section "How `with` solves this", after the paragraph that starts "In runner scopes":

```md
A `with` statement can compile to more than one step inside that `runner.handle()` call. The hoist pass rewrites a `with` statement that holds the `?` operator, or a tried call with a call in its arguments, into a `handle` block with the same builtin handler, and lowers the statement inside it. Every statement the lowering makes is in the block's body. See `docs/dev/compiler/hoist-calls.md`.
```

**`docs/dev/language/unwrap-operator.md`**, section "Under `with approve`". Replace the sentence "A `with` statement with no `?` is left as it was." with:

```md
A `with` statement with no `?` is left as it was, unless it holds a tried call with a call in its arguments, which gets the same rewrite (`docs/dev/compiler/hoist-calls.md`).
```

- [ ] Run `pnpm run lint:structure > $LOGS/lint-7.log 2>&1`. Expect no error.
- [ ] Format the TypeScript files this plan changed, by name: `npx prettier --write lib/runtime/result.ts lib/runtime/result.test.ts lib/preprocessors/hoistCalls.ts lib/preprocessors/hoistCalls.test.ts lib/preprocessors/hoistPositions.ts lib/preprocessors/hoistPositions.test.ts lib/backends/typescriptBuilder.ts lib/types/tryExpression.ts lib/utils/node.ts lib/utils/expressionSlots.ts`. Do not run `pnpm run fmt:ts`, which formats every file. The code in this plan is already formatted.
- [ ] Commit the fixture pair, the docs, and any formatting change.

### Task 8: before the PR

- [ ] Read the diff against `docs/dev/contributing/anti-patterns.md` and `docs/dev/contributing/coding-standards.md`.
- [ ] Confirm `CHANGELOG.md` and `docs/site/` are untouched.
- [ ] Write the PR description in a file. It must have: the section "What the upgrade means for saved runs" in plain words, items 2 to 4 of "Behaviour that changes", and the list in "What this plan does not fix".
- [ ] Open the PR. CI runs the full agency and agency-js suites. Do not run them locally.

## Anti-pattern check

I ran the `anti-pattern-check` skill's catalog and `docs/dev/contributing/anti-patterns.md` over the code in this plan, and `coding-standards.md`.

Found and fixed:

- **Magic numbers.** The builder change tested `args.length === 2` to learn whether failure options had been pushed. It now tests `scope.type !== "function"`, the condition the method already uses to push them.
- **Order-dependent mutable state.** `tryArgument` declared `let value` and assigned it inside the thunk. The thunk now returns `success(await fn())`, and the value is read from the outcome with `const`.
- **Single character variable names.** The new unit tests used `n`, and the new `test.js` files used `i`, `s` and `e`. They are now `statement`, `temp`, `interrupt`, `skipped` and `error`.
- **Imperative code everywhere.** The builder's 13 inline lines are now a private method, `liftedTryArguments`, that returns the fourth argument or null. `walkTry` built its list of earlier references by pushing inside a `map`. It now uses `argumentRefs(operand.temps.slice(0, index))`.
- **Duplicating existing code.** The condition for rewriting a `with` statement would have been written twice, in the pass and in `hoistPositions.ts`, where the comment says it is a copy. Both now call `rewritesWithStatement`.

Left as it is, with the reason:

- **Useless special cases.** The `catch` branch in `walk` is a special case. The table rules the left side of `catch` opaque for every expression, and the pass needs to reach one kind of expression there. Changing the table entry to `once` would also lift `f(g()) catch x` and change fixtures.
- **Order-dependent mutable state.** `walkTry` writes `counter.n = trial.n`. The counter is the pass's existing shared state, and this is the one write, after the decision to keep the rewrite.
- **`any` parameters** in `walkTry` and its helpers follow the rest of `hoistCalls.ts`, which types nodes as `any` throughout.
- **Leaky abstractions.** The wrapper types are private to `result.ts`. Generated code reads `.value` on a temp, which the hoist pass wrote and the dev doc states.

Checked and clean: no dynamic import, objects and arrays only, `type` and no `interface`, braces on every `if`, no nested ternary, no silent `catch`, no conditional spread, no file deletion, no symlink handling. `pnpm run lint:structure` and `prettier --check` pass on the prototype.

## Evidence

Everything below was run in the worktree. The logs are in `/private/tmp/claude-501/s/625452844567/scratchpad/logs/try-desync/`.

| What | Command | Result | Log |
|---|---|---|---|
| #1506 repro, unchanged build | `agency test js tests/agency-js/try-argument-resume` | `loopTry` succeeds, `loopTryNestedArg` returns the desync failure | `repro-1506.log`, `r2-red-try-argument-resume.log` |
| smallest repro | `agency test run tests/agency/hoist/try-argument-pause.agency` | desync failure for `double` | `r2-red-pause.log` |
| #1629, plain argument | `agency test js tests/agency-js/try-handle-resume` with `try middle(1)` | both nodes correct | `probe-1629-a.log` |
| #1629, call argument | the same with `try middle(one())` | "costs" claims the state of "deep" | `probe-1629-b.log`, `r2-red-try-handle-resume.log` |
| tried `llm` call | `agency test js tests/agency-js/try-argument-llm` | "topic" claims the state of "runPrompt"; `llmAsArgument` gives "llm is not defined" | `r2-red-try-argument-llm.log` |
| behaviour table, before | `agency test js tests/agency-js/try-argument-behaviour` | the "today" column | `r2-baseline-behaviour.log` |
| the look-alike on the first version | the same test, first prototype | `success("forged")`, `takesAny` did not run | `r2-oldform-behaviour.log` |
| all five new tests, final prototype | the same commands | all pass | `r3-green-*.log` |
| existing tests, final prototype minus the last cleanup | ten files under `tests/agency`: five with the shape, `unwrap/handlers`, `return-with-modifier`, two destructive-tracking files, and the new one | all pass | `r2-agency-tests.log` |
| unit tests, final prototype | `vitest run lib/preprocessors lib/utils/expressionSlots.test.ts lib/runtime/result.test.ts` | 442 pass, 0 fail | `r3-unit.log` |
| each unit test fails for its reason | 18 one-line breaks, each followed by the three test files | see the table in Task 2 | `r2-mutations.log`, `r3-mut.log` |
| type check, final prototype | `pnpm run typecheck` | exit 0 | `r3-typecheck.log` |
| lint and format, final prototype | `pnpm run lint:structure`, `prettier --check` on the nine files | both exit 0 | `r3-lint.log`, `r3-prettier.log` |
| fixtures, final prototype, with the Task 7 fixture | `node dist/scripts/regenerate-fixtures.js` | one new file, `tryArguments.mjs`; no existing fixture changed | `r3-fixtures.log` |
| fixtures, the version with a new import | the same | 107 files changed, one line each | `proto-fixtures.log` |
| `try async f(g(x))` | `agency compile` | refused, AG1026 | `r2-async.log` |
| `async try f(g(x))` | `agency compile` | parse error | `r2-async2.log` |
| count of shapes | a script over the parsed AST of every tracked `.agency` file under `stdlib`, `lib` and `tests` | 350 `try` expressions in 2,128 files; 29 have a call in the operand's arguments | `count-shapes.log` |

The 29 shapes: 14 in the stdlib (`safeBash.agency` 10, `skills.agency` 1, `toolbox.agency` 1, `agents/planner.agency` 1, `agents/brains/coordinator/router.agency` 1), 3 in the agent (`endCheck.agency`, `serving.agency`, `sessionSearch.agency`), and 12 in tests. One of the 29 is on the left of `catch`. None is under `with`. Six files failed to parse in the script and were not counted. After the fix all 29 are lifted.

The prototype is reverted. `git status` in the worktree shows the four new agency-js test folders, the two files of the new agency test, this plan, and the review. Nothing is committed.

## Build record

The plan was built on 2026-12-22 on branch `try-resume-desync`, one commit per task. Logs are in `/private/tmp/claude-501/s/625452844567/scratchpad/logs/try-desync/`, with the prefix `b1` to `b8` for the task.

| Check | Result | Log |
|---|---|---|
| the five new tests on the unchanged build | all five fail | `b1-red-*.log` |
| the new unit tests before the code | 14 fail | `b2-unit-red.log` |
| the five new tests after Task 6 | all five pass | `b6-green-*.log` |
| `failureOptions`, main against the build | all eight cases identical | `b1-red-behaviour.log`, `b6-green-try-argument-behaviour.log` |
| `handleResumeKeepsHandler` with the handler missing on a resume | fails: a second pause, `success(1)` | `b6-mut-handler.log` |
| `blockSameNamePause` with `readArgumentValues` rewriting inside the block | fails: `[null, null]` | `b6-mut-block.log` |
| `make`, then twelve existing agency test files with `--check-capabilities` | all pass; `safeBash.agency` 211 of 211, `safeBashSteps.agency` 24 of 24 | `b6-make.log`, `b6-existing.log` |
| `agent-oneshot` and `agent-repl`, with `HOME` in a scratch folder | both pass | `b6-agent-*.log` |
| fixtures after the builder change | no existing fixture changed; one new pair | `b6-fixtures.log`, `b7-fixtures.log` |
| unit tests, both fixture suites included | 580 pass | `b7-unit.log` |
| `pnpm run typecheck` after each task | exit 0 | `b3` to `b6-typecheck.log` |
| `pnpm run lint:structure` | exit 0 | `b7-lint.log` |

Where the build differs from the plan as first approved:

- Task 8, the edit to `repl.agency`, was dropped.
- The builder gives a lifted argument no `destructiveRan` option. The builder diff is 29 added lines and 1 changed.
- The behaviour test has five more nodes: `failureOptions`, `handleResumeKeepsHandler`, `forLoopPauseThrowPause`, `secondArgPauses` and `blockSameNamePause`. The unit test for a block argument was removed.
- The fixture has two more functions, `destructiveArgument` and `destructiveCallee`.
- `agency test js` has no `--check-capabilities` option, so the agency-js tests ran without it, as CI runs them. The agency tests ran with it.
- `.gitignore` skips `*.js`, so the two `helpers.js` files of the new tests were added with `git add -f` in a commit of their own.
- After the PR review the fixture was cut to one function and one node, 977 generated lines in place of 2,775. The function is `try wipeBoth(one(), wipe(2))`, where the tried call and its second argument are both destructive. What the cut functions pinned is covered elsewhere: nested calls, the `catch` form, a `try` with no argument calls, and the `with` rewrite by the unit tests in `hoistCalls.test.ts` and by rows of `try-argument-behaviour`, and a tried `llm` call by `tests/agency-js/try-argument-llm`.

## Not verified

- I did not run BMO with the `try` restored.
- I did not run a rewind or a debugger restore across a step that holds a wrapper.
- The list of readers in "Who reads a `tryExpression` after the hoist pass" comes from a search for `tryExpression`, for `walkNodes` under `lib/backends`, and for the callers of the pass. A reader that reaches a `try` without naming it would not be on it. The end-to-end tests are the check on that.

## Open questions

None.
