# Asking the owner: plan

This replaces "PR 3: asking the owner" in `2026-12-04-agents-connecting-to-agents.md`. It waits for the owner's approval. Nothing here is built yet, except the two experiment tests named below.

## The problem

Perry calls one of BMO's tools. The tool raises an interrupt that no handler and no policy rule settles. Today the call is rejected and Perry gets "The call was not approved." The owner of BMO should be asked instead, and Perry should have no say.

How the owner is asked differs for every agent. BMO shows a card on an iPad and may get the answer much later. Perry's engine has an approval queue. A program on the command line prompts in a terminal. So the agent handler must hand the question to the host and let the host do the rest.

## How hosts answer interrupts today

| Who | What happens |
| --- | --- |
| BMO, Perry, `agency serve http` | The run returns its interrupts, each with a checkpoint. The host stores them, asks someone, and calls `respondToInterrupts`. |
| `agency run` | Rejects, or prompts with `--interactive`, or holds with `--wait-for-response`. |
| `agency agent` | A handler written in Agency asks at the terminal and waits. |

This plan uses the first row for a host written in TypeScript and the second for the command line. It adds no new way to answer an interrupt.

## What gets built

### 1. A tool call that can pause

A tool call from another agent runs as a bare function today, and a bare function run cannot checkpoint, because a checkpoint names the node to restart. The handler will run the tool inside a hidden node in `stdlib/connect.agency`:

```
node _callOffered(tool: any, args: any) {
  return invokeLearnedFunction(tool, args)
}
```

`invokeLearnedFunction` is the runtime helper `learn` already uses to call a function value with named arguments inside a node. The experiment tests `lib/serve/agent/pausingCall.experiment.test.ts` and `pausingCallElsewhere.experiment.test.ts` show that this pauses, resumes after a JSON round trip, keeps bound arguments, carries an approval's value, and works when the node is in a different file from the tool.

### 2. A callback that hands the host the paused call

```ts
const agent = await createAgentHandler("dist/agent/agent.js", {
  policy,
  onUnansweredInterrupts: async ({ caller, tool, interrupts }) => {
    await showCard({ caller, tool, interrupts });
  },
});

// when the person answers:
const result = await agent.respondToInterrupts(interrupts, [approve()]);
```

- The name follows the runtime's own word for this case (`unansweredMode` in `lib/runtime/runPolicyHandler.ts`).
- The callback decides nothing. It is told that a run another agent started has paused, as `onCheckpoint` tells a host that a checkpoint exists.
- `interrupts` is the array a paused run returns, unchanged. It never leaves the offering side.
- `respondToInterrupts` resumes the run under the same policy. If the run pauses again, the callback is called again. The final result goes to the caller's open request.
- If the caller has stopped waiting (it gives up after ten minutes), `respondToInterrupts` runs nothing and returns a failure that says so. The host can then remove its card.
- With no callback, the handler resumes with a rejection for each interrupt, so the caller sees what it sees today.
- The same callback is used for an interrupt in the `tools` node and the `chat` node. `tool` is `"tools"` or `"chat"` there.

**A change to a merged function.** `createAgentHandler` returns a function today. It will return `{ handle, respondToInterrupts }`. It merged this week and has no users outside this repo.

### 3. `agency serve agent --interactive`

It prompts in the terminal with the prompt `agency run --interactive` shows (`buildDecider` in `lib/runtime/interruptResolution.ts`), one prompt at a time, and names the caller. With no terminal the flag is refused at startup. It is built on the callback above.

### 4. A guide page

There is no guide page for agent connections yet. The only user-facing text is the generated reference at `docs/site/stdlib/connect.md`. This plan adds `docs/site/guide/connecting-agents.md` and lists it under "Appendix" in `docs/site/.vitepress/config.mts`. It covers the whole feature, including what merged earlier:

1. Offering tools: `public node tools(caller)`, and `public node chat(caller, message)`.
2. Serving: `agency serve agent`, its flags, and the policy rule that lets a caller connect.
3. Calling: `connect`, `tool`, and the failure a caller gets.
4. Who answers an interrupt: the offering side, never the caller. `--interactive` on the command line, and `onUnansweredInterrupts` with `respondToInterrupts` from TypeScript.
5. What a caller is never sent: checkpoints, effect names, and the chat history.

Each part has one short example, written in the style of `docs/site/guide/spawning-processes.md`. Every Agency example is run through `pnpm run ast` before the page is committed.

## What is left out

- **`--wait-for-response`.** The held-question store holds one batch per process and throws on a second (`lib/runtime/heldQuestions.ts`). A served agent can have several callers waiting. Making it hold several changes `agency attach`, so it is a separate piece of work.
- **An answer that arrives after the caller gave up.** It does nothing. Sending the result to the caller's callback address comes later.
- **Asking the owner about an incoming connection.** Still decided by the policy alone.
- **The user and the policy in BMO.** BMO's `tools` node can return wrapper functions that bind the user from the caller and wrap the real tool in the `handle` block `main` uses. That is BMO's code, not this plan's.

## What is deleted

The `askOwner` experiment: `InvocationOptions.askOwner`, `askOwnerAbout` in `lib/runtime/interrupts.ts`, and its test. The `cannotPause` rule stays, because `agency serve http` and `agency serve mcp` still call bare functions.

## Tests

1. The ten experiment cases, moved into a finished test against the stdlib node.
2. A top-level `callback(...)` in the offering file still fires when the tool runs through the stdlib node. If it does not, the compiler adds the node to any file with `public node tools` instead.
3. With a callback: it is called once with the caller, the tool, and the interrupts. Approving returns the tool's value to the caller. Rejecting returns "The call was not approved."
4. A program's own `handle ... with approve`, a policy approve rule, and a policy reject rule never reach the callback.
5. Two callers paused at once are answered in either order, and each answer reaches its own caller.
6. The caller gives up first: `respondToInterrupts` runs nothing and says so.
7. No callback: the caller gets "The call was not approved.", and the reply holds neither the effect's name nor a checkpoint.
8. `--interactive` with no terminal is refused at startup.

## Order of work

1. Merge main into `adit/agent-connect-owner`, and delete the `askOwner` code.
2. The stdlib node, and the handler's call path through it (tests 1, 2, 7).
3. The callback and `respondToInterrupts` (tests 3 to 6).
4. `--interactive` (test 8).
5. The guide page, and its entry under "Appendix".
6. The dev doc `docs/dev/hosting/agent-connections.md`, and one pull request.
