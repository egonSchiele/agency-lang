import type { AgencyFunction } from "./agencyFunction.js";
import type { Run } from "./asyncContext.js";
import type { Interrupt } from "./interrupts.js";
import { hasInterrupts } from "./isInterrupt.js";
import type { PromptRunner } from "./promptRunner.js";
import type { State } from "./state/stateStack.js";
import { callFromOutside, invokeOnFreshThreadStore } from "./toolInvocation.js";

/** One call of a function that is not a tool, made by the tool loop. */
export type BranchCall = {
  runner: PromptRunner;
  run: Run;
  /** The tool loop's frame, where the branch is kept. */
  stack: State;
  /** The branch's name, unique within one `llm()` call. */
  key: string;
  fn: AgencyFunction;
};

export type BranchCallValue = { kind: "value"; value: unknown };
export type BranchCallPaused = { kind: "interrupts"; interrupts: Interrupt[] };

/**
 * Call `fn` with no arguments on a branch named `key`, on an empty thread,
 * so the function can pause on an interrupt and resume from it.
 *
 * A branch is how a paused function's frame gets into the saved state: the
 * checkpoint made at its `interrupt` line is kept on the branch. A call
 * made straight from a step would lose that frame. On a resume, calling
 * this again with the same key continues the function from its `interrupt`
 * line. The empty thread keeps an `llm()` call inside the function out of
 * the conversation. No tool hooks fire and no `toolCall` event is logged:
 * the function is not a tool call.
 *
 * Call it only when the frame has no other live branch: `runBatch` removes
 * every branch on the frame when the batch succeeds. The tool loop calls it
 * before the first request and after every call of a round has finished.
 */
export async function callOnBranch(call: BranchCall): Promise<BranchCallValue | BranchCallPaused> {
  let value: unknown = undefined;
  const result = await call.runner.parallel(
    call.run,
    call.key,
    [call.fn],
    () => call.key,
    async (fn, branch, _index, branchRun) => {
      const outcome = await invokeOnFreshThreadStore(branchRun, (inner) =>
        fn.invoke(inner, callFromOutside({})),
      );
      if (hasInterrupts(outcome)) {
        call.stack.setInterruptOnBranch(
          call.key,
          outcome[0].interruptId,
          outcome[0].interruptData,
          outcome[0].checkpoint,
        );
        branch.interrupts = outcome;
        return;
      }
      value = outcome;
    },
  );
  if (result.kind === "interrupts") {
    return { kind: "interrupts", interrupts: result.interrupts };
  }
  return { kind: "value", value };
}
