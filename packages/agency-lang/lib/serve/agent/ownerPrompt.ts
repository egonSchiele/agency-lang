// `agency listen --interactive`: asks the agent's owner, at this
// terminal, about each call another agent made that paused. See "Asking
// the owner" in docs/dev/hosting/agent-connections.md.
import type { DecideFn } from "../../runtime/interruptResolution.js";
import { callerLabel } from "./callerLabel.js";
import type { InterruptResponse } from "../../runtime/interruptResponse.js";
import type { AgentHandle } from "./agentHandler.js";
import type { OnUnansweredInterrupts, PausedCall } from "./pausedCalls.js";

export type OwnerPromptDeps = {
  /** The handle whose paused calls are answered. Read when a prompt is
   *  shown, because the handle is made after this callback is. */
  agent: () => Pick<AgentHandle, "respondToInterrupts" | "isWaiting">;
  /** Makes the function that asks about one interrupt. A new one for each
   *  pause, so an "always" answer covers the interrupts of that pause and
   *  nothing after it: not another caller's call, and not this call's next
   *  pause. */
  newDecider: () => DecideFn;
  print: (line: string) => void;
};

/** What the caller did, to finish a sentence that starts with its name. */
function whatItDid(paused: PausedCall): string {
  if (paused.call.type === "scopes") {
    // The interrupt's own message says what a scope gives. Each scope is
    // its own pause with its own decider, so an "always" answer here
    // covers nothing later: a lasting grant is a rule in the policy.
    return "asked for a scope";
  }
  return paused.call.type === "chat" ? "called chat" : `called the tool ${paused.call.name}`;
}
/**
 * The callback for `onUnansweredInterrupts` that prompts at a terminal.
 *
 * One prompt at a time. Paused calls come from different runs, so the
 * run's own lock does not cover them: each one waits here for the one
 * before it. A call that pauses a second time joins the end.
 */
export function ownerPrompt(deps: OwnerPromptDeps): OnUnansweredInterrupts {
  let last: Promise<void> = Promise.resolve();

  async function ask(paused: PausedCall): Promise<void> {
    const agent = deps.agent();
    const who = callerLabel(paused.caller);
    // Its caller left while it waited in line, so nobody would get the
    // answer.
    if (!agent.isWaiting(paused.interrupts)) {
      return;
    }
    deps.print(`${who} ${whatItDid(paused)}.`);
    const decide = deps.newDecider();
    const responses: InterruptResponse[] = [];
    for (const interrupt of paused.interrupts) {
      responses.push(await decide(interrupt));
    }
    const outcome = await agent.respondToInterrupts(paused.interrupts, responses);
    if (outcome.type === "nobodyWaiting") {
      deps.print(`${who} stopped waiting, so nothing was run.`);
    }
  }

  return (paused) => {
    // Not returned: the handler does not wait for a callback, and a
    // prompt that fails must not stop the ones behind it.
    last = last
      .then(() => ask(paused))
      .catch((error) => {
        deps.print(
          `Could not ask about a call from ${callerLabel(paused.caller)}: ${String(error)}`,
        );
      });
  };
}
