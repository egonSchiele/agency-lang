# Ask the handlers after a guard trips in a callback

When a guard goes over its limit inside a callback, a handler that should be asked later is skipped (#1771). With this change the handlers are asked in the callback, and if none approves, the guard fails there.

```
callback("onThreadEnd") as data {
  const note: string = llm("a note about the thread")   // the guard trips here
}
```

Today the runtime makes a question for a person here and stores its id. The callback throws the question away, because a callback cannot pause. The next guard check finds the id, raises the same question again, and does not ask the handlers.

**A person is no longer asked about such a trip.** When a thread summary or an `onThreadEnd` callback takes a guard over its limit and no handler decides, the guard fails there. This is the same for every hook.

## Steps

- **Refuse the trip in any code that cannot pause.** Small effort, high impact. `raiseOneTrip` already does this for a handler function. It will ask one shared function, `isInCodeThatCannotPause`, which covers handler functions, callbacks, and `finalize` blocks. `canStopHere` in `pause.ts` already lists these three, so the function comes out of it.
- **Pass the trip on wherever it is dropped today.** Medium effort, high impact. The places are `Runner.thread` and the summary hook, a validator in a cast, a hidden-tools function, and `withFinalize`.
- **When two aborts meet, let the outermost go on.** Small effort, high impact. One method on `StateStack` decides, for the thread block and for `withFinalize`.
- **Fire `onThreadEnd` when the block ends, and not when it pauses.** Small effort, medium impact.
- **Keep the cause when a signal is already aborted.** Small effort, high impact.
- **Release the `llm()` frame in code that cannot pause.** One line, high impact.
- **Add tests and update the docs.** Medium effort, medium impact.

## What I found by running programs

**1. Passing the trip on in `Runner.thread` is not enough alone.** I tried only that. Four programs went wrong:

| Program | What went wrong | What fixes it |
| --- | --- | --- |
| The block pauses for a person, and the callback goes over the limit | The callback ran at the pause. Its trip replaced the question, and the guard failed. | Fire `onThreadEnd` when the block ends |
| A handler rejects the outer guard's trip in the block. The callback then trips the inner guard. | The inner guard took the trip. The outer work ran on, so the rejection was lost. | The outermost abort goes on |
| An outer time limit runs out in an inner guard's `finalize` | The trip was lost and the outer work ran on | The same rule in `withFinalize` |
| A time limit runs out in the block, and the callback calls a model | The whole run ended with `Execution aborted (userKill)` | Keep the cause |

**2. The leftover `runPrompt` frame.** On main it stays in the saved state. After a resume no guard on that stack trips, because a guard waits until every saved frame is claimed. There were two ways to get one. A trip in a callback was the first. The second is a validator whose `llm()` call has a tool that raises an interrupt nobody answers: after a later pause, three paid calls ran past the limit. Both are fixed.

**3. Other code that cannot pause.**

| Place | On main |
| --- | --- |
| The summary of `thread(summarize: true)` | The same bug. Fixed. |
| A validator | The same bug. Fixed. A cast such as `draft as GoodText!` also kept an aborted value and went on. |
| A hidden-tools function | The trip became an ordinary error, "returned object, not a list of tools". Fixed. |
| A `finalize` block, for an outer guard | The same bug. Fixed. |
| `mcpCallInterrupt.ts`, `raiseOrRefuse.ts` | They raise their own effect and contain no guard check. From reading only. |
| A TypeScript helper that ignores what `agency.llm` returns | The same bug, and this change does not fix it. See Risks. |

**4. Time guards.** On main a time limit that runs out in an `onThreadEnd` callback is lost, and the guard's block runs to its end. `--max-time` is lost the same way. Both are fixed, because the trip reaches the guard.

**5. `try`.** A `try` around the thread block does not catch the trip, also when the block's body failed with an ordinary error. The guard gets it.

## Decisions

- **The guard fails where it trips.** The first version of this change let the thread block drop the trip and had the guard report it again later, so that a person could be asked. It needed three additions to every guard, treated `onThreadEnd` unlike other hooks, and lost a rejection when no model call followed.
- **Decide before storing the id.** The alternative is to store the id and later work out whether the question left the run. That would still leave the frame behind.
- **Do not use the `unanswered` option of `interruptWithHandlers`.** It would also stop the command-line policy handler from asking the person inside the handler chain, which works today.

## Risks

- **A person is asked less often.** On main a trip in a callback reached a person at the next check, with the handlers skipped. Now the guard fails.
- **`withFinalize` takes the run instead of the logger.** A package compiled by an older version passes the logger. It has to be compiled again.
- **A helper that ignores the result of `agency.llm` still skips the handlers.** The plan to remove `agency.llm` closes this.

## Files, largest diff first

1. `tests/agency/guards/trip-where-nothing-can-pause.agency` and `trip-in-thread-summary.agency`, with their `.test.json` files
2. `lib/runtime/abortedResult.test.ts`, `guardTripInterrupt.cannotPause.test.ts`, `runner.test.ts`, `validateChain.test.ts`
3. `lib/runtime/runner.ts`, `abortedResult.ts`, `guardTripInterrupt.ts`, `state/stateStack.ts`, `validateChain.ts`, `pause.ts`
4. Dev docs: `interrupts.md`, `callback-hooks.md`, `saveDraft.md`, `pause.md`, `concurrent-interrupts.md`, `validation-annotations.md`. Guide: `callbacks.md`, `cross-thread-context.md`
5. A few lines each: `state/context.ts`, `prompt.ts`, `promptRequest.ts`, `interrupts.ts`, `hiddenTools.ts`, `threads.ts`, `finalizeCodegen.ts`
