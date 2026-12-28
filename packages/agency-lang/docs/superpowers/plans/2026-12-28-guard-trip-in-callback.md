# Ask the handlers after a guard trips in a callback

When a guard goes over its limit inside a callback, a handler that should be asked later is skipped (#1771). The fix is in the guard code: a trip that no handler settles, in code that cannot pause, now stops that code the way a rejection does.

```
callback("onThreadEnd") as data {
  const note: string = llm("a note about the thread")   // the guard trips here
}
```

Today the runtime makes a question for a person here and stores its id. The callback throws the question away, because a callback cannot pause. The next guard check finds the id, raises the same question again, and does not ask the handlers.

## Steps

- **Refuse the trip in any code that cannot pause.** Small effort, high impact. `raiseOneTrip` already does this for a handler function. It will ask one shared function, `isInCodeThatCannotPause`, which covers handler functions, callbacks, and `finalize` blocks. `canStopHere` in `pause.ts` already lists these three, so the function comes out of it.
- **Run a validator as a callback body runs.** Small effort, high impact. A validator that calls `llm()` has the same bug. The hidden-tools function already runs this way, for the same reason. An aborted validator also throws now. A cast such as `draft as GoodText!` kept the aborted value and went on.
- **Let a time guard trip again when its error was dropped.** Small effort, high impact. A time guard reports its trip once. `Runner.thread` drops what an `onThreadEnd` callback throws, so the limit stopped working.
- **Add tests and update the docs.** Medium effort, medium impact.

## What I found by running programs

**1. What happens to the trip.** The handlers are asked inside the callback. If none decides, the error is thrown into the callback's `llm()` call and the callback stops. `fireWithGuard` passes the error on; it does not swallow it. Then it depends on the hook:

| Hook | What happens |
| --- | --- |
| `onThreadEnd`, and the summary call of `thread(summarize: true)` | The thread block drops the error and the work goes on. The next check, outside the callback, asks the handlers again. A person can be asked there. |
| Other hooks, such as `onFunctionStart` and `onLLMCallEnd` | The error reaches the guard, and the guard fails there. The handlers were asked. No person is asked. |

**2. The leftover `runPrompt` frame.** On main it stays in the saved state. A resume does not fail, but no guard on that stack trips afterwards, because a guard waits until every saved frame is claimed. With the fix the `llm()` call throws, so it removes its own frame.

**3. Other code that cannot pause.**

| Place | Can a trip there leave an id behind on main? |
| --- | --- |
| `invokeCallback` in `hooks.ts` | Yes. Fixed. |
| The summary hook in `threads.ts` | Yes. Fixed, because it runs as a callback. |
| A hidden-tools function (`hiddenTools.ts`) | It runs as a callback too, so the fix covers it. I did not run one. |
| A validator (`validateChain.ts`) | Yes. Fixed. |
| A `finalize` block (`abortedResult.ts`) | Yes, for an outer guard. Fixed. |
| `mcpCallInterrupt.ts`, `raiseOrRefuse.ts` | No. They raise their own effect and contain no guard check. |
| A TypeScript helper that ignores what `agency.llm` returns | Yes, and this change does not fix it. See Risks. |

**4. Time guards.** On main a time limit that runs out in an `onThreadEnd` callback is lost. The guard's block runs to its end and reports success. `--max-time` is lost the same way. If the callback was waiting on a model, the next model call ends the whole run with `Execution aborted (userKill)`.

## Decisions

- **Decide before storing the id.** The alternative is to store the id and later work out whether the question left the run. That would still leave the frame behind.
- **Keep asking a person where possible.** A trip in `onThreadEnd` is asked again outside the callback. I did not make the thread block pass the error on, because the guard would then fail with nobody asked.
- **Do not use the `unanswered` option of `interruptWithHandlers`.** It would also stop the command-line policy handler from asking the person inside the handler chain, which works today.

## Risks

- **A person is asked less often in other hooks.** On main a trip in `onFunctionStart` reached a person at the next check, with the handlers skipped. Now the guard fails.
- **`raiseDroppedTripsAgain` depends on one fact.** While a trip's error is on its way to the guard, no step runs where the run can stop. If that were wrong, a handler would be asked twice. It would not be skipped.
- **A helper that ignores the result of `agency.llm` still skips the handlers.** The plan to remove `agency.llm` closes this.

## Files, largest diff first

1. `tests/agency/guards/trip-where-nothing-can-pause.agency` and `trip-in-thread-summary.agency`, with their `.test.json` files
2. `lib/runtime/guardTripInterrupt.cannotPause.test.ts`, `validateChain.test.ts`
3. `lib/runtime/guardTripInterrupt.ts`
4. `docs/dev/runtime/interrupts.md`, `callback-hooks.md`, `pause.md`, `docs/dev/language/validation-annotations.md`, `docs/site/guide/callbacks.md`
5. `lib/runtime/validateChain.ts`, `guard.ts`, `pause.ts`, `runner.ts`, and comments in `hooks.ts` and `asyncContext.ts`
