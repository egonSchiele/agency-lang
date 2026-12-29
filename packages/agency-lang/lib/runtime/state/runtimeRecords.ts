/** The records in a checkpoint that belong to the runtime and not to the program.
 *  A checkpoint writes them with no object IDs: code in the runtime, the
 *  debugger and the checkpoint edits reads them straight from the stored
 *  JSON, and some are built again for every checkpoint. Each is told apart
 *  by a name the saved frame keeps, so the answer is the same after a
 *  restore. */

/** The scope name of the frame an `llm()` call keeps its tool loop in.
 *  Every argument and local of that frame is the loop's bookkeeping. */
export const PROMPT_SCOPE = "runPrompt";

/** True for a tool loop's frame. The loop claims its frame with no module
 *  (`runPrompt` in `lib/runtime/prompt.ts`), which is how it is told from a
 *  program's own function that is named `runPrompt`. */
export function isPromptFrame(scopeName: string | null, moduleId: string | null): boolean {
  return scopeName === PROMPT_SCOPE && !moduleId;
}

/** The local a `run()` call keeps its child process's checkpoint in. The
 *  IDs in that checkpoint come from the child's own process. */
export const SUBPROCESS_PAYLOAD_KEY = "__subprocess_state_0";

/** The local a call to another agent keeps the pause it is waiting on in. */
export const REMOTE_PAUSE_KEY = "__remote_call_state_0";

/** The locals of any frame that are written with no IDs. */
export const RUNTIME_LOCALS = [SUBPROCESS_PAYLOAD_KEY, REMOTE_PAUSE_KEY];

/** True for a globals module the runtime keeps its own records in, such as
 *  `__internal`, the fetch cache's `__fetchCache` and the agent's
 *  `__agentTranscript`. A name that starts with `__` belongs to the runtime
 *  (docs/dev/language/reserved-names.md), so no program's module has one. */
export function isRuntimeModule(moduleId: string): boolean {
  return moduleId.startsWith("__");
}
