---
name: TypeScript helpers — the `agency.*` namespace
description: Reference for the `agency` namespace exported from `agency-lang/runtime`, which lets a TypeScript function called from Agency read the run, add to a thread, charge costs, install guards, take locks, and take checkpoints.
---

*This feature is in active development. This information was written by an LLM and may be out of date.*

# TypeScript helpers — the `agency.*` namespace

A TypeScript helper is a TypeScript function that your Agency code imports and calls. Through the `agency` namespace, a helper can take part in the run it was called from. It can read the run's context, add messages to a thread, charge costs, install a guard, take a lock, and take a checkpoint.

```ts
import { agency } from "agency-lang/runtime";
```

Every helper method is on `agency`. Types such as `CallsiteLocation`, and classes such as `RuntimeContext` and `ThreadStore`, are named exports.

## Code that can pause is written in Agency

An [interrupt](/guide/interrupts) can pause the run until a person answers. When the run resumes, Agency code goes on from the line it stopped at. A TypeScript function can't do that. It would run again from its first line, and do its work a second time.

So no method on `agency.*` raises an interrupt, calls an Agency function, or asks a model. Write those parts in Agency, and call TypeScript for the work between them.

For example, this deletes old files and asks about each one:

```agency
import { findOldFiles, removeFile } from "./files.js"

effect files::delete { path: string }

def deleteOldFiles(): string[] {
  let removed: string[] = []
  for (path in findOldFiles()) {
    interrupt files::delete("Delete ${path}?", { path: path })
    removeFile(path)
    removed.push(path)
  }
  return removed
}
```

`findOldFiles` and `removeFile` are ordinary TypeScript functions:

```ts
// files.ts
export async function findOldFiles(): Promise<string[]> { /* ... */ }
export async function removeFile(path: string): Promise<void> { /* ... */ }
```

Agency asks once for each file and removes each file once, however long the person takes to answer.

If the person says no, the `interrupt` ends `deleteOldFiles` with a failure. To skip that file and go on, put the interrupt and the removal in a function of their own, and call it with `try`:

```agency
def deleteOne(path: string): string {
  interrupt files::delete("Delete ${path}?", { path: path })
  removeFile(path)
  return path
}

def deleteOldFiles(): string[] {
  let removed: string[] = []
  for (path in findOldFiles()) {
    const result = try deleteOne(path)
    if (result is success(value)) {
      removed.push(value)
    }
  }
  return removed
}
```

### Retrying an Agency function {#retrying-an-agency-function}

A function that takes another function and calls it is written in Agency too:

```agency
def withRetry(work: () => string): any {
  for (attempt in [1, 2, 3, 4, 5]) {
    const result = try work()
    if (result is success(value)) {
      return value
    }
    if (result.rejected) {
      return result
    }
  }
  return "gave up"
}
```

`try` gives you a failure when `work` has an error, and also when a person or a handler rejects an interrupt that `work` raised. `result.rejected` is true in the second case. Without that check, a person who says no is asked four more times.

### Passing an Agency function to TypeScript

An Agency function that reaches your helper is an object, so `fn("x")` and `items.map(fn)` fail with an error that says it is not a function. Importing a `def` from a compiled file and calling it fails the same way. Call the function in Agency, and pass its result to the helper.

`agency-lang/runtime` also exports `__call`, `currentRun`, and `AgencyFunction`. Compiled Agency code uses them. Don't use them in a helper.

To run a node from a program of your own, see [TypeScript Interoperability](/guide/ts-interop).

### A library that calls you back

Some libraries call a function of yours in the middle of their own work, such as `importRows(rows, onDuplicate)`. That function can't ask a person anything, because the library can't stop half way. Split the work instead: find the duplicates in TypeScript, ask about them in Agency, and then call the library with the answers.

## Using `agency.*` in a function that awaits

Call `agency.current()` on the first line of your function and keep what it returns. From then on, use that value and not `agency.*`.

```ts
export async function chargeLater(amount: number): Promise<void> {
  const run = agency.current();
  await wait(50);
  run.addCost(amount);
}
```

This version is wrong:

```ts
export async function chargeLater(amount: number): Promise<void> {
  await wait(50);
  agency.addCost(amount); // throws
}
```

It throws this error:

```
No run is current here. There are two ways this happens.
1. The run was read after an await. ...
2. The code was not called by Agency at all. ...
```

Here is why. When Agency calls your function, it records which agent run the call belongs to. It keeps that record only until your function pauses, and a function pauses at its first `await`. Every `agency.*` method looks the record up. So `agency.*` works before the first `await` and throws after it. The value that `agency.current()` returns holds on to the run for you, which is why it keeps working. See [The handle](#the-handle-agency-current) for what you can do with it.

Two kinds of function do not need `agency.current()`:

- a function with no `await` in it
- a function that uses `agency.*` only before its first `await`

`agency.*` also throws in code that Agency did not call, such as the top level of a script or a `setTimeout` callback.

In a unit test, `agency.withTestContext({ctx, stack, threads}, fn)` makes a run for the helper. See [Testing TS helpers](#testing-ts-helpers).

## Setup

There is no setup. Import the namespace and call its methods from a TS function that's reachable from Agency code.

```ts
// helpers.ts
import { agency } from "agency-lang/runtime";

export function greetingPrompt(name: string): string {
  // Inspect the active thread without modifying it.
  const turnCount = agency.thread.current().getMessages().length;
  return `Turn ${turnCount}: hello, ${name}`;
}
```

```agency
import { greetingPrompt } from "./helpers.js"

node main(name: string) {
  const p = greetingPrompt(name)
  print(p)
}
```

`greetingPrompt` does not await anything, so `agency.thread.current()` finds the run.

---

## The handle: `agency.current()` {#the-handle-agency-current}

`agency.current()` returns a handle on the run your helper was called under. Take it on the first line. The handle keeps working after an `await`.

| On the handle | What it does |
| --- | --- |
| `run.addCost(amount)`, `run.addTokens(amount)` | Charge this run |
| `run.ctx`, `run.stack`, `run.threads` | The run's context, branch stack, and thread store |

The rest of `agency.*` works only before the first `await`. There are three ways to do work after one.

**Take what you need first.** This helper takes the thread before it waits, and adds to it afterwards:

```ts
import { agency } from "agency-lang/runtime";
import { readFile } from "node:fs/promises";
import { userMessage } from "smoltalk";

export async function addFile(path: string) {
  const thread = agency.thread.current();
  const text = await readFile(path, "utf8");
  thread.push(userMessage(text));
}
```

**Use the handle.** `run.threads` is the thread store, so it finds the thread after the `await`:

```ts
export async function addFile(path: string) {
  const run = agency.current();
  const text = await readFile(path, "utf8");
  run.threads.getOrCreateActive().push(userMessage(text));
}
```

**Split the helper in two.** Each function starts with the run current:

```agency
import { loadText, addText } from "./helpers.js"

node main() {
  const text = loadText("notes.txt")
  addText(text)
}
```

If you want to ask a model about the text, use the third way and call `llm` in Agency:

```agency
node main() {
  const text = loadText("notes.txt")
  return llm("Summarize this: ${text}")
}
```

A handle stays usable after your helper returns. By then the run may have moved on, so work that outlives its helper should not expect to see new thread messages.

---

## Context

| Method | Returns | Throws? |
| --- | --- | --- |
| `agency.current()` | a handle on the current run | yes, with no current run |
| `agency.ctx()` | active `RuntimeContext` | yes, with no current run |
| `agency.ctxMaybe()` | `RuntimeContext \| undefined` | no |
| `agency.callsite()` | `CallsiteLocation \| undefined` | no |
| `agency.global<T>(name, moduleId?)` | the named module global | yes |

### `agency.ctx()` / `agency.ctxMaybe()`

The active runtime context — same object the codegen used to receive as a `__ctx` positional argument. Useful for advanced uses (custom statelog events, looking up checkpoint metadata, inspecting cost). Most user code never needs to touch it.

```ts
const ctx = agency.ctx();
console.log(`run id: ${ctx.runId}, cost so far: ${ctx.stateStack.localCost}`);
console.log(`subprocess depth: ${ctx.subprocessDepth}`); // 0 = root process
```

`ctx.subprocessDepth` is the current process's subprocess nesting depth (0 outside `std::agency run()` subprocesses). The `std::run` interrupt reports the prospective child depth as `depth` in its data, so handlers can reject by depth.

`agency.ctxMaybe()` and `agency.thread.storeMaybe()` do not throw when there is no run. They return `undefined`. That happens in code Agency did not call, and also after your function's first `await`, and the two look the same. So call them on the first line too.

### `agency.callsite()`

The source location attached to the current step by `Runner.runInScope`. Format: `{ moduleId: string, scopeName: string, stepPath: string }`. Returns `undefined` in bootstrap-frame contexts (module init, `onAgentStart`, etc.). The runtime uses this to attribute every checkpoint to its source location; you can read it for custom telemetry.

### `agency.global<T>(name, moduleId?)`

Read a module-scoped global. `moduleId` defaults to `""` (the anonymous module). Equivalent to the Agency-level `globals.get(...)`. Use this when a TS helper needs to consult a global declared in an Agency module.

```ts
const apiKey = agency.global<string>("API_KEY", "config");
```

---

## Threads

The active thread is the `MessageThread` instance the surrounding LLM call (or builtin) is writing into. Most agent code only ever interacts with one thread; switching is for advanced patterns like auxiliary threads or per-tool subthreads.

| Method | Description |
| --- | --- |
| `agency.thread.current()` | active `MessageThread`, creating one if none exists |
| `agency.thread.user(content)` | push a user-role message |
| `agency.thread.system(content)` | push a system-role message |
| `agency.thread.assistant(content)` | push an assistant-role message |
| `agency.thread.store()` / `storeMaybe()` | the full `ThreadStore` |
| `agency.thread.with(threadId, fn)` | run `fn` with `threadId` as the active thread |
| `agency.thread.current().queueMessage(content, opts?)` | queue a message for the thread's next request-turn |

### Pushing messages

```ts
export async function setupConversation(systemPrompt: string): Promise<void> {
  agency.thread.system(systemPrompt);
  agency.thread.user("Begin.");
}
```

### Queueing a message for the next turn

`thread.user(...)` pushes immediately, which mid-turn can land a message
between an assistant's tool calls and their results — a conversation the
provider rejects. `queueMessage` defers instead: it queues on the thread,
and the runtime delivers before the thread's next request. Queued between
calls, the message arrives ahead of the next call's prompt; queued during
a turn (from a callback, say), it arrives after that turn's tool results.

```ts
agency.thread.current().queueMessage("Budget check: wrap up soon.");
agency.thread.current().queueMessage(content, {
  role: "assistant",   // default "user"; "system" is not allowed
  label: "myFeature",  // statelog label, default null
});
```

The queue is serialized with the thread and waits indefinitely — if the
thread never runs another `llm()`, nothing is delivered and nothing
errors. Retry re-issues (guard trips, validation) re-send the same turn
and do not deliver. Inside a tool body, `current()` is the tool's private
throwaway thread, so a `queueMessage` there dies with the tool; use
`attachToReply` to hand content outward, or queue from a callback, which
fires where the outer conversation is current.

### Switching threads

`agency.thread.with(threadId, fn)` makes `threadId` the active thread while `fn` runs. The previous thread is active again when `fn` returns or throws. `fn` can be sync or async. Use it to add messages to another thread without touching the main conversation:

```ts
const store = agency.thread.store();
const notesId = store.create();

await agency.thread.with(notesId, () => {
  agency.thread.user("The user prefers short answers.");
});
```

To ask a model in a thread of its own, use a [thread block](/guide/message-threads) in Agency.

---

## Checkpoints

| Method | Description |
| --- | --- |
| `agency.checkpoint()` | capture a checkpoint at the current step |
| `agency.getCheckpoint(id)` | retrieve a previously-created checkpoint |
| `agency.restore(idOrCp, opts?)` | restore execution to a prior checkpoint |
| `agency.withCallsite(loc, fn)` | run `fn` with a custom callsite installed |

Checkpoints flow through the same machinery as the codegen `checkpoint(...)` builtin — the recorded location comes from `agency.callsite()` automatically. `agency.withCallsite(...)` lets a TS helper attribute substep checkpoints to a custom location for debugger/trace clarity:

```ts
await agency.withCallsite(
  { moduleId: "my.helper", scopeName: "retry", stepPath: "2.1" },
  async () => {
    const cpId = await agency.checkpoint();
    /* ... */
  },
);
```

Most TS helpers will never need `withCallsite` — the runtime-seeded callsite from the surrounding step is the right value. Reach for it when you're subdividing a TS-side helper into substeps that each deserve a distinct trace location.

---

## Guards, locks, and cost

### `agency.withCostGuard(maxCost, fn)` / `agency.withTimeGuard(maxMs, fn)`

Install a cost guard or a time guard while `fn` runs. The cost guard counts what your helper charges with `addCost`:

```ts
import { agency, isGuardExceededError } from "agency-lang/runtime";

export async function searchAll(queries: string[]) {
  const run = agency.current();
  const results: string[] = [];
  try {
    await agency.withCostGuard(0.05, async () => {
      for (const query of queries) {
        const { text, cost } = await paidSearch(query);
        results.push(text);
        run.addCost(cost);
      }
    });
  } catch (error) {
    if (!isGuardExceededError(error)) {
      throw error;
    }
  }
  return results;
}
```

When the total passes $0.05, `run.addCost` throws a `GuardExceededError`. The helper catches it and returns what it has.

A time guard fires the run's abort signal when the time is up. See [Respecting cancellation](#respecting-cancellation-the-abort-signal).

These differ from the [`guard` block](/guide/guards) in Agency. A trip that `addCost` causes is thrown as an error, so nobody is asked for more budget. To let a handler or a person approve more, put the `guard` block in Agency, around code that calls `llm()`.

The callback is not handed a handle of its own. Take one before you call `withCostGuard`, as the example does.

### `agency.withLock(name, fn, opts?)`

Run `fn` while holding a named per-run mutex. Concurrent branches in the same run that use the same lock name execute one at a time; branches using different lock names continue independently. In subprocesses launched through `std::agency.run`, the child delegates acquisition to the parent over IPC so parent and child code share the same lock.

```ts
await agency.withLock("std::tty", async () => {
  await renderPromptAndReadAnswer();
});
```

Options:

```ts
type WithLockOptions = {
  ownerId?: string;     // for diagnostics/reentrancy detection
  timeoutMs?: number;   // fail before acquisition if waiting too long
  warnAfterMs?: number; // print a wait diagnostic; default 30s
};
```

Locks are non-reentrant for the same `ownerId`. They are released in `finally`, so thrown errors and interrupt unwinds do not leave the mutex held.

### `agency.addCost(amount)`

Add USD spend to the active branch and bill all guards. Use this when a TS helper wraps its own paid call site (a custom LLM client, a third-party API) and wants the cost to participate in `agency.withCostGuard` / cost reporting the same way an `llm()` call does.

```ts
const run = agency.current();
const { tokens, cost } = await myCustomLLM(prompt);
run.addCost(cost);
```

`agency.addCost(cost)` would throw here, because the paid call was awaited first.

### Respecting cancellation (the abort signal)

When a [time guard](/guide/guards#timeout) trips, a `race` loses, or the run is cancelled (`ctx.cancel()` / the REPL's Esc), the runtime fires an `AbortSignal`. In-flight `llm()`, `fetch`, `sleep`, and `input` calls in Agency code already observe it and unwind on their own. **A TS helper (or JS-bodied tool) that runs its own long loop or I/O must observe it too** — otherwise it runs to completion after a trip, the "JS-bodied work can't be aborted mid-execution" limitation described in [Guards](/guide/guards#limitations-v1).

Read the signal from the handle:

```ts
import { agency } from "agency-lang/runtime";

export async function fetchAll(urls: string[]): Promise<string[]> {
  const run = agency.current();
  const signal = run.ctx.getAbortSignal(run.stack);

  // Pass it straight into anything AbortSignal-aware:
  return Promise.all(
    urls.map((u) => fetch(u, { signal }).then((r) => r.text())),
  );
}
```

For a compute loop with no natural `AbortSignal` sink, poll `signal.aborted` and bail cooperatively:

```ts
const run = agency.current();
const signal = run.ctx.getAbortSignal(run.stack);
for (const item of items) {
  if (signal.aborted) throw new Error("aborted"); // or return a partial result
  heavyWork(item);
}
```

Notes:

- **Use `run.stack`, not `ctx.stateStack`.** `ctx.getAbortSignal(stack)` composes the run-level cancel signal with the guard and race signals installed on the branch's stack. Inside a `fork` or `race` branch those two stacks differ. Passing the branch stack means a time guard on that branch is honored.
- The signal fires for **every** cancellation source — time-guard trip, race loss, `cancel()`, Esc. (Cost guards are the exception: they enforce at LLM-call boundaries and do **not** fire this signal.) Treat "aborted" as "stop and unwind."
- This is a **cooperative** hook. A synchronous CPU-bound loop that never checks `signal.aborted` still runs to completion; the runtime cannot preempt it.

---

## Testing TS helpers

`agency.withTestContext({ctx, stack, threads}, fn)` builds a run from explicit dependencies so unit tests can exercise TS helpers directly. `fn` is handed the run, and the run is current until `fn`'s first `await`:

```ts
import { describe, it, expect } from "vitest";
import { agency, RuntimeContext, ThreadStore } from "agency-lang/runtime";

describe("greetingPrompt", () => {
  it("counts existing turns", async () => {
    const ctx = new RuntimeContext({
      statelogConfig: { host: "https://x", apiKey: "k", projectId: "p", debugMode: false },
      smoltalkDefaults: {},
      dirname: "/tmp",
    });
    const threads = ThreadStore.withDefaultActive(ctx.statelogClient);
    threads.active()!.push(agency.thread.user("hello"));

    const result = await agency.withTestContext(
      { ctx, stack: ctx.stateStack, threads },
      () => Promise.resolve(greetingPrompt("alice")),
    );
    expect(result).toMatch(/Turn 1/);
  });
});
```

`withTestContext` is marked `@internal` — it's intended for testing, not production code paths. Anything you'd reach for it from in production should use the regular Agency entry points (`runNode`, `respondToInterrupts`) instead.

---

## Anti-patterns

- **Calling `agency.*` after an `await`.** It throws. Take `agency.current()` on the first line and use the handle, or take what you need before the `await`.
- **Asking the user from a helper.** Raise the interrupt in Agency. See [Code that can pause is written in Agency](#code-that-can-pause-is-written-in-agency).
- **Using `__call` or `currentRun` in a helper.** Compiled code uses them. A pause that passes through your helper runs the helper again from its first line.
- **Calling thread builtins from module-init scope.** Module top-level code runs before there is a thread, and every thread method throws there. If you have setup work that needs the thread, move it into the first node body.

---

## Reference: namespace at a glance

```ts
agency.current()                          // a handle on the current run
agency.ctx()                              // active RuntimeContext
agency.ctxMaybe()                         // RuntimeContext | undefined
agency.callsite()                         // CallsiteLocation | undefined
agency.global<T>(name, moduleId?)         // module global

agency.thread.current()                   // active MessageThread
agency.thread.user(content)               // push user message
agency.thread.system(content)             // push system message
agency.thread.assistant(content)          // push assistant message
agency.thread.store() / storeMaybe()      // active ThreadStore
agency.thread.with(threadId, fn)          // scoped thread switch

agency.threads.list()                     // every thread in the run
agency.threads.get(id, offset?, limit?)   // messages of one thread
agency.threads.current()                  // id of the active thread

agency.checkpoint()                       // capture checkpoint
agency.getCheckpoint(id)                  // retrieve by id
agency.restore(idOrCp, opts?)             // restore
agency.withCallsite(loc, fn)              // scoped callsite

agency.withCostGuard(maxCost, fn)         // scoped CostGuard
agency.withTimeGuard(maxMs, fn)           // scoped TimeGuard
agency.withLock(name, fn, opts?)          // scoped lock
agency.addCost(amount)                    // charge a cost
agency.addTokens(amount)                  // charge tokens

agency.withTestContext({ctx,stack,threads}, fn)  // (test only)
```

On the handle from `agency.current()`:

```ts
run.addCost(amount) / run.addTokens(n)    // charge this run
run.threads                               // the run's ThreadStore
run.ctx.getAbortSignal(run.stack)         // fires on time-guard trip, race loss, cancel/Esc
```

For running a node from TypeScript, and cancelling it, see [TypeScript Interoperability](/guide/ts-interop).
