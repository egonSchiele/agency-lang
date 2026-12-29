---
name: TypeScript helpers — the `agency.*` namespace
description: Reference for the `agency` namespace exported from `agency-lang/runtime`, which lets TypeScript code participate in an Agency run — reading context, manipulating threads, installing handlers, taking checkpoints, and issuing LLM calls.
---

*This feature is in active development. This information was written by an LLM and may be out of date.*

# TypeScript helpers — the `agency.*` namespace

Agency's runtime exposes a single namespace, `agency`, that lets TypeScript code participate fully in an agent run: read execution context, push thread messages, install handlers and guards, take checkpoints, issue LLM calls, and write resumable workflows. Everything you need for first-class TS interop is reachable from one import.

```ts
import { agency } from "agency-lang/runtime";
```

There are no individual named exports for the helpers — `agency.<method>` is the canonical surface. Types (`ResumableScope`, `ResumableScopeOpts`, `LlmOpts`, `CallsiteLocation`) and a small set of low-level primitives (the `Interrupt` shape, the `RuntimeContext` class) remain accessible as named exports for cases where you need to write a type annotation.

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

The one place this contract is relaxed is `agency.withTestContext({ctx, stack, threads}, fn)`, covered in [Testing TS helpers](#testing-ts-helpers).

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

```ts
import { agency } from "agency-lang/runtime";

export async function fakeRepl(onSubmit, lines: string[]) {
  return agency.withResumableScope({ name: "fakeRepl" }, async (s) => {
    for (const line of lines) {
      await s.step(() => {
        const run = agency.current();
        return run.call(onSubmit, line);
      });
    }
  });
}
```

Each line gets a step of its own because `onSubmit` may stop to ask the user something. See [One pausing call per step](#one-pausing-call-per-step).

| On the handle | What it does |
| --- | --- |
| `run.call(fn, ...args)` | Call an Agency function or a plain function under this run |
| `run.callWith(fn, descriptor)` | The same, with named arguments or a trailing block |
| `run.interrupt(opts)` | `agency.interrupt`, raised from this run |
| `run.addCost(amount)`, `run.addTokens(amount)` | Charge this run |
| `run.ctx`, `run.stack`, `run.threads` | The run's context, branch stack, and thread store |

TypeScript code raises one interrupt per step. A second `run.interrupt` throws, whether it comes after the first or at the same time, and whether or not a handler would approve it. So does a second `agency.interrupt()`. It makes no difference how the second raise is reached. This loop throws on its second item, because every `run.call` is in the same step:

```ts
// ❌ Wrong: `deleteFile` raises, and all the raises are in one step
for (const file of files) {
  await run.call(() => deleteFile(file));
}
```

To ask more than once, use `agency.withResumableScope`, give each `s.step(...)` one interrupt, and take `agency.current()` on the first line of that step.

An `interrupt` statement in Agency code has no such limit. Calls from Agency code to a helper that raises do. In `ask("a") && ask("b") && ask("c")` the last two calls are in one step, so the raise in `ask("c")` throws. Put the calls on separate lines.

`run.call` is how a helper reaches the rest of `agency.*` after an `await`. It calls the function with the run current again, so the function's own first line can use `agency.*`:

```ts
export async function promptFromFile(path: string) {
  const run = agency.current();
  const question = await readFile(path, "utf8");
  return run.call(() => agency.llm("Be brief: " + question));
}
```

`agency.llm` comes after an `await`, so it goes through `run.call`.

A helper that makes two calls gives each one a step. Each step's function starts with the run current, so `agency.llm` works there directly:

```ts
export async function twoPrompts(question: string) {
  return agency.withResumableScope({ name: "twoPrompts" }, async (s) => {
    const brief = await s.step(() => agency.llm("Be brief: " + question));
    const longer = await s.step(() => agency.llm("Now elaborate: " + question));
    return { brief, longer };
  });
}
```

Two calls can be in flight through one handle at once:

```ts
const [first, second] = await Promise.all([run.call(a), run.call(b)]);
```

Do this only with calls that cannot pause, and never with two TypeScript functions that both raise an interrupt: the second raise throws, as above. If `a` has finished when `b` asks the user something, the question is rejected without being shown. If `a` is still running, the user is asked, and whatever `a` does after that happens a second time on the resume. Give each call its own step when either one can pause.

A handle stays usable after your helper returns. By then the run may have moved on, so work that outlives its helper should not expect to raise interrupts or see new thread messages.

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

`agency.thread.with(threadId, fn)` runs `fn` with `threadId` pushed as the active thread, then pops it on the way out (including on throw). Accepts sync or async callbacks. Use it to run an LLM call against an auxiliary thread without disturbing the main conversation.

```ts
const store = agency.thread.store();
const auxId = store.create();

const auxResponse = await agency.thread.with(auxId, () =>
  agency.llm("Summarize the last user message"),
);
```

---

## LLM

`agency.llm(prompt, opts?)` issues an LLM call through the same `runPrompt` pipeline the codegen `llm(...)` emission uses. Cost, threads, trace events, and checkpoint integration all flow through automatically.

```ts
const text  = await agency.llm("Suggest a name for a SaaS product");
const obj   = await agency.llm("Extract first/last", { schema: NameSchema });
const aux   = await agency.llm("...", { thread: someThread });
const fast  = await agency.llm("...", { model: "gpt-4o-mini" });
```

### Return type

Generic + overload pair:

```ts
agency.llm(prompt)                  // Promise<string>
agency.llm(prompt, { schema: S })   // Promise<z.infer<S>>
agency.llm(prompt, { model })       // Promise<string>
```

The schema overload wins when `schema` is set; otherwise you get the raw string response. TypeScript narrows the result type automatically.

### `LlmOpts`

```ts
import type { LlmOpts } from "agency-lang/runtime";

type LlmOpts<S extends z.ZodSchema = z.ZodSchema> = {
  /** Per-call model override. Does NOT mutate the active client. */
  model?: string;
  /** Zod schema for structured output. */
  schema?: S;
  /** Override the thread (default: active thread). */
  thread?: MessageThread;
};
```

### Tools — not in v1

`agency.llm` intentionally does **not** accept a `tools` field. Agency's tool registry is per-module and codegen-managed; exposing it to TS callers would leak codegen internals into the public surface.

If you need LLM-driven tool dispatch from a TS helper, write the call as an Agency `def` (which inherits the tool registry automatically) and invoke that `def` from TS:

```agency
def runWithTools(prompt: string): string {
  return llm(prompt, { tools: [getWeather, lookupOrder] })
}
```

```ts
import { runWithTools } from "./agent.js";
const r = await runWithTools("What's the weather in NYC?");
```

### Model override is per-call

`opts.model` applies to a single prompt. It does **not** rebind the active LLM client. Subsequent `agency.llm` calls without `opts.model` fall back to the default model. If you need to switch the default across a whole run, configure the client up front.

### Cost tracking and threads

Every `agency.llm` call increments the active branch's `localCost` and `localTokens` accumulators the same way the codegen path does. Inside a `withCostGuard(...)`, the guard sees the spend in real time and trips if exceeded. The prompt and assistant response are appended to the active (or overridden) thread, so subsequent `agency.llm` / Agency `llm()` calls in the same flow see them.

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

## Handlers, guards, and cost

### `agency.withHandler(handler, fn)`

Push a handler onto `ctx.handlers` for the duration of `fn`; pop on return (including on throw). Handlers respond to interrupts the same way `handle { ... }` blocks in Agency code do.

```ts
await agency.withHandler(
  (intr) => {
    if (intr.kind === "std::read") return approve("auto-y");
    return undefined; // let it propagate
  },
  () => doWorkThatMightInterrupt(),
);
```

### `agency.withCostGuard(maxCost, fn)` / `agency.withTimeGuard(maxMs, fn)`

Install a `CostGuard` / `TimeGuard` on the active branch's stack for the duration of `fn`. The guards are charged automatically by every `agency.llm` and `llm(...)` call in scope and throw `GuardExceededError` on trip.

These install the exact same runtime guards the Agency `guard(...) { }` construct does, and their trips are just as resumable. One difference: they are invisible to the static `raises` analysis. The construct marks its containing function as raising `std::guard`; a guard installed from TypeScript cannot, the same way any interrupt raised from TypeScript is invisible to `raises`. The runtime is the backstop, as everywhere at the TS boundary.

```ts
await agency.withCostGuard(0.05, () =>
  agency.withResumableScope({ name: "twoPrompts" }, async (s) => {
    await s.step(() => agency.llm("Be brief: " + question));
    await s.step(() => agency.llm("Now elaborate slightly: " + question));
  }),
);
```

A guard that trips can pause the run, so each prompt has a step of its own.

The callback is not handed a handle of its own. Its first `agency.*` call works directly, and a call after an `await` goes through a handle taken earlier.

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

Add USD spend to the active branch and bill all guards. Use this when a TS helper wraps its own paid call site (a custom LLM client, a third-party API) and wants the cost to participate in `agency.withCostGuard` / cost reporting the same way `agency.llm` does.

```ts
const run = agency.current();
const { tokens, cost } = await myCustomLLM(prompt);
run.addCost(cost);
```

`agency.addCost(cost)` would throw here, because the paid call was awaited first.

### Respecting cancellation (the abort signal)

When a [time guard](/guide/guards#timeout) trips, a `race` loses, or the run is cancelled (`ctx.cancel()` / the REPL's Esc), the runtime fires an `AbortSignal`. In-flight `agency.llm`, `fetch`, `sleep`, and `input` calls already observe it and unwind on their own. **A TS helper (or JS-bodied tool) that runs its own long loop or I/O must observe it too** — otherwise it runs to completion after a trip, the "JS-bodied work can't be aborted mid-execution" limitation described in [Guards](/guide/guards#limitations-v1).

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

### Catching errors from an Agency function {#catching-errors-from-an-agency-function}

A program that calls your agent can [pause a run](/guide/interrupts-from-typescript) while your helper is calling an Agency function. The pause passes through your helper as a thrown `PauseSignal`, so a `catch` in your helper sees it:

```ts
import { agency, RunControlSignal } from "agency-lang/runtime";

export async function withRetry(fn: any): Promise<string> {
  const run = agency.current();
  while (true) {
    try {
      return await run.call(fn);
    } catch (error) {
      if (error instanceof RunControlSignal) {
        throw error;
      }
      console.log("trying again");
    }
  }
}
```

The same thing happens when the function you call [raises an interrupt](/guide/interrupts) that nobody has answered yet. `run.call` throws, and the run stops until there is an answer.

`RunControlSignal` is the base class of every signal that stops a run from inside: a pause, an interrupt, and a restore of a checkpoint. Rethrow it from a `catch`.

If your `catch` returns a value, Agency discards the value and stops the run anyway. When the run is resumed, your helper is called again from the start. The code in your `catch` still runs, so a `catch` that logs a failure logs one that did not happen.

A loop with no limit on its attempts, like the one above, must rethrow it. Every attempt after the pause throws the same signal, so the loop would never end.

---

## Resumable scopes

A resumable scope wraps a TS body in the same substep-counter + serialized-frame machinery generated Agency function bodies use. Interrupts that happen inside a step body re-enter exactly where they left off on resume: already-completed steps are skipped, and the deepest in-flight step re-runs from scratch.

If you've used Temporal, this is the same model: each `s.step(...)` is a journaled point that survives crash/interrupt/resume.

### Basic shape

```ts
import { agency } from "agency-lang/runtime";

export async function processOrder(orderId: string) {
  return agency.withResumableScope({ name: "processOrder" }, async (s) => {
    const order     = await s.step(() => loadOrder(orderId));
    const validated = await s.step(() => validate(order));
    const stored    = await s.step(() => persist(validated));
    return stored;
  });
}
```

### The `ResumableScope` API

```ts
type ResumableScope = {
  step<T>(fn: () => T | Promise<T>): Promise<T>;
  getLocal<T>(key: string): T | undefined;
  setLocal<T>(key: string, value: T): void;
  halt(result: unknown): void;
  readonly halted: boolean;
};
```

- **`s.step(fn)`** — each call gets an auto-incrementing id (0, 1, 2, ...) tied to call order. On resume, the body re-runs only if not already completed; cached return values are returned without re-executing. A step whose function returns interrupts halts the scope, and the scope returns those interrupts.
- **`s.getLocal` / `s.setLocal`** — frame-local storage that survives resume. Use these for state you want available across step boundaries (counters, retry accumulators).
- **`s.halt(result)`** — sets the underlying runner's halt flag and makes the scope return `result`. Subsequent `s.step(...)` calls short-circuit. Useful for bubbling out an interrupt response that a step body has already handled. **Does not throw** and **is not an interrupt** — for that, use Agency-level `interrupt(...)`.
- **`s.halted`** — whether the scope has stopped, because of `s.halt(...)`, a step that paused, or a cancelled run. Check it in a loop that has no other end: `while (!s.halted) { await s.step(...) }`.

### `ResumableScopeOpts`

```ts
type ResumableScopeOpts = {
  name: string;                      // shown in traces / debugger
  moduleId?: string;                 // default: "<ts-helper>"
  pinResultCheckpoint?: boolean;     // default: false
};
```

`pinResultCheckpoint: true` pins a `result-entry` checkpoint at scope entry. A failure from inside the scope then carries it, so the calling Agency function's `result.retry()` rewinds back to the scope's start. It is off by default, because a pinned checkpoint is never evicted and each one copies the whole state. A compiled Agency function never pins one either, so turn this on only for a helper whose failures should be retried from its start.

### ⚠️ Determinism contract

**This is load-bearing.** Resumable scopes work because the runtime can replay step calls in a stable order to find the in-flight step on resume. Break the order and resume picks the wrong step body.

The rules:

1. **Step bodies must be pure with respect to inputs.** On resume, the in-flight step's body re-runs from scratch — any non-pure work (`Date.now`, `Math.random`, cumulative I/O) will diverge from the pre-interrupt run.
2. **All I/O that should run exactly once must live inside a `s.step(...)` body.**
3. **Step calls MUST be issued in a stable order across the original run and every resume.** Don't put `s.step(...)` behind a condition whose outcome could change between runs (random branching, wall-clock, external state). Straight-line code, loops with deterministic bounds, and conditions over stable inputs are all fine.
4. **A step may make one call that can pause.** The section below explains why.

```ts
// ❌ Wrong: condition over wall-clock — outcome may differ on resume
await agency.withResumableScope({ name: "bad" }, async (s) => {
  if (Date.now() % 2 === 0) {
    await s.step(() => sideEffectA());
  }
  await s.step(() => sideEffectB());
});

// ✓ Right: I/O lives inside steps; ordering is stable
await agency.withResumableScope({ name: "good" }, async (s) => {
  const now = await s.step(() => Date.now());
  if (now % 2 === 0) {
    await s.step(() => sideEffectA());
  }
  await s.step(() => sideEffectB());
});
```

### One pausing call per step {#one-pausing-call-per-step}

This helper breaks when `save` asks the user something:

```ts
// ❌ Wrong: every call is in the same step
export async function saveAll(save, items: string[]) {
  const run = agency.current();
  for (const item of items) {
    await run.call(save, item);
  }
}
```

Say `save` for the second item asks the user something. After the answer, the helper would run again from its start and save the first item a second time. So the runtime rejects the question without showing it, and `save` returns a failure that begins:

```
`save` paused, and this step called `save` before it.
```

The same goes for a helper that finishes a call and then asks with `run.interrupt`. The answer is a rejection, and it says to use a step for each.

An interrupt that a handler approves does not pause, so it works as usual. That is true of a call to an Agency function. A second raise from TypeScript in one step throws even when a handler would approve it.

Give each call a step:

```ts
// ✓ Right: finished steps are skipped on the resume
export async function saveAll(save, items: string[]) {
  return agency.withResumableScope({ name: "saveAll" }, async (s) => {
    for (const item of items) {
      await s.step(() => agency.current().call(save, item));
    }
  });
}
```

Things that can pause are a function that raises an interrupt, an `llm` call whose tools raise one, and any call under a guard that can trip. A resumable scope counts as a call too, so a step should hold one scope at most.

The code before a pausing call also runs again on the resume. It has to give the same result the second time:

```ts
// ❌ Wrong: the resume takes the next item off the queue
export async function writeNext(confirm) {
  const run = agency.current();
  const item = queue.shift();
  const ok = await run.call(confirm);
  if (ok) write(item);
}
```

The user approves the first item, and the resume writes the second. Nothing reports an error, because the runtime cannot see that `item` changed. Put the read in a step, which runs once:

```ts
// ✓ Right: the item is kept across the pause
export async function writeNext(confirm) {
  return agency.withResumableScope({ name: "writeNext" }, async (s) => {
    const item = await s.step(() => queue.shift());
    const ok = await s.step(() => agency.current().call(confirm));
    if (ok) await s.step(() => write(item));
  });
}
```

### Pairing with `agency.llm` and interrupts

`agency.llm` calls inside a `s.step(...)` body inherit the scope's resumability. If the LLM call interrupts (cost-guard trip, future cancellation, etc.), the scope serializes its frame and on resume picks up at the same step:

```ts
return agency.withResumableScope({ name: "analyze" }, async (s) => {
  const claims = await s.step(() =>
    agency.llm("Extract claims from: " + doc, { schema: ClaimList }),
  );
  const verified = [];
  for (const claim of claims) {
    verified.push(await s.step(() => verifyClaim(claim)));
  }
  return verified;
});
```

If `verifyClaim` itself issues an `agency.llm` call and the third one trips a cost guard, only that one re-runs on resume — the extracted claims are cached, the first two verifications are cached, and the resume picks up at the third.

### Side-by-side: Agency vs TS

The same workflow expressed two ways. Both are resumable.

**Agency:**

```agency
def analyzeDocument(doc: string): Verified {
  const claims = llm("Extract claims from: " + doc, { schema: ClaimList })
  const verified = parallel { for (c in claims) { verifyClaim(c) } }
  return verified
}
```

**TypeScript:**

```ts
export async function analyzeDocument(doc: string): Promise<Verified> {
  return agency.withResumableScope({ name: "analyzeDocument" }, async (s) => {
    const claims = await s.step(() =>
      agency.llm("Extract claims from: " + doc, { schema: ClaimList }),
    );
    const verified = [];
    for (const claim of claims) {
      verified.push(await s.step(() => verifyClaim(claim)));
    }
    return verified;
  });
}
```

The TypeScript version verifies the claims one after another. The Agency version verifies them at the same time, because each branch of `parallel` can pause and resume by itself.

Pick whichever reads better for the task. Agency wins when the workflow uses named args, blocks, `match`, or first-class function semantics. TS wins when you need complex data wrangling, TS-only libraries, or gradual migration of an existing TS codebase.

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

- **Calling `agency.*` after an `await`.** It throws. Take `agency.current()` on the first line and use the handle.
- **Calling thread builtins from module-init scope.** Module top-level code runs inside a bootstrap frame whose `ThreadStore` is a sentinel — every method throws. If you have setup work that needs the thread, defer it into the first node body.
- **Two calls in one step, when a later one can pause.** Its question is rejected without being shown. Give each call its own `s.step(...)`.
- **Non-determinism inside `s.step` bodies.** `Math.random`, `Date.now`, reading mutable module-level state — all break the resume contract. Capture those values into a `s.step(() => Date.now())` so the captured value is cached and re-used on resume.
- **Mutating module-level state from inside steps without `s.setLocal`.** Frame-locals are serialized into the checkpoint and restored on resume. Module-level mutations are not. Use `s.setLocal` for anything that needs to survive resume.
- **Passing `tools` to `agency.llm`.** The option doesn't exist. If you need tool dispatch from a TS helper, define a small Agency `def` that issues the `llm(...)` call (with `tools`) and invoke that `def` from TS.
- **Wrapping every TS helper in `withResumableScope`.** The scope adds bookkeeping; only use it when you have meaningful "I/O that should run exactly once on resume" sub-steps. A pure-function helper doesn't need a scope.
- **Forgetting that `s.halt(value)` does not throw.** Code after `s.halt(...)` runs to the next `s.step(...)` boundary; only `s.step` short-circuits. If your step body needs to exit immediately, `return;` after `s.halt(...)`.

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

agency.llm(prompt, opts?)                 // typed LLM call

agency.checkpoint()                       // capture checkpoint
agency.getCheckpoint(id)                  // retrieve by id
agency.restore(idOrCp, opts?)             // restore
agency.withCallsite(loc, fn)              // scoped callsite

agency.withHandler(handler, fn)           // scoped interrupt handler
agency.withCostGuard(maxCost, fn)         // scoped CostGuard
agency.withTimeGuard(maxMs, fn)           // scoped TimeGuard
agency.addCost(amount)                    // custom cost contribution

agency.withResumableScope(opts, body)     // Temporal-style resumable scope

agency.withTestContext({ctx,stack,threads}, fn)  // (test only)
```

On the handle from `agency.current()`:

```ts
run.call(fn, ...args)                     // call under this run, also after an await
run.callWith(fn, descriptor)              // the same, with named args or a block
run.interrupt(opts)                       // raise an interrupt
run.addCost(amount) / run.addTokens(n)    // charge this run
run.ctx.getAbortSignal(run.stack)         // fires on time-guard trip, race loss, cancel/Esc
```

For the broader interop story (cancelling agents, importing Agency code from TS, gotchas around serializability), see [TypeScript Interoperability](/guide/ts-interop).
