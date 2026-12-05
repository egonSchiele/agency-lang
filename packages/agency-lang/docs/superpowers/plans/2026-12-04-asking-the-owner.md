# Asking the owner: plan

This replaces "PR 3: asking the owner" in `2026-12-04-agents-connecting-to-agents.md`. It waits for the owner's approval. Nothing here is built yet, except the experiment test named below. Two reviews are applied: `2026-12-04-asking-the-owner-review.md` and `2026-12-04-asking-the-owner-review-2.md`.

## The problem

Perry calls one of BMO's tools. The tool raises an interrupt that no handler and no policy rule settles. Today the call is rejected and Perry gets "The call was not approved." The owner of BMO should be asked instead, and Perry should have no say.

How the owner is asked differs for every agent. BMO shows a card on an iPad. Perry's engine has an approval queue. A program on the command line prompts in a terminal. So the agent handler must hand the question to the host and let the host do the rest.

## How hosts answer interrupts today

| Who | What happens |
| --- | --- |
| BMO, Perry, `agency serve http` | The run returns its interrupts, each with a checkpoint. The host stores them, asks someone, and calls `respondToInterrupts`. |
| `agency run` | Rejects, or prompts with `--interactive`, or holds with `--wait-for-response`. |
| `agency agent` | A handler written in Agency asks at the terminal and waits. |

This plan uses the first row for a host written in TypeScript and the second for the command line. It adds no new way to answer an interrupt.

## What gets built

### 1. A tool call that can pause

A tool call from another agent runs as a bare function today, and a bare function run cannot checkpoint, because a checkpoint names the node to restart. The tool will run inside a node that the compiler adds to any file with `public node tools`.

**What the node means.** Written as Agency, it would be:

```
import { _invokeLearned as __invokeOffered } from "std::agency"

node __callOffered(tool: any, args: any) {
  return __invokeOffered(tool, args)
}
```

**How it is built.**

- It is built as tree nodes, the way `lib/preprocessors/liftCallbacks.ts` builds its `__cb_` functions. It is never parsed from text: the parser refuses every name that starts with `__` (`docs/dev/language/reserved-names.md`), which is also what stops a program from defining this node itself.
- The helper is `_invokeLearned` from `std::agency`, which `learn` already uses to call a function value with named arguments inside a node, and which the experiment ran. It is imported under the alias `__invokeOffered`, so no name of the program's can clash with it.
- A `std::` import is allowed under `--agency-only`, where an import of `agency-lang/runtime` might not be.
- The pass is a new file, `lib/preprocessors/addOfferedCallNode.ts`. It runs in both places `liftCallbackBlocks` runs, right after it: `lib/compiler/prepareProgram.ts:261` and `lib/compiler/buildSession.ts:468`.
- The node is not exported and is not in `__publicNodes`, so `agency serve http`, `agency serve mcp`, and the List message never show it.

**How the handler uses it.** It runs the node with `program.runNode("__callOffered", { tool, args }, { policy })` and resumes it with the program's own `__respondToInterruptsForServe`. There is no second module to find, and the program's own top-level callbacks apply.

**A file compiled before this change.** The compiled file exports `__offeredCallNode = "__callOffered"` when the pass added the node. `createAgentHandler` refuses a file without that export, or without `__respondToInterruptsForServe`, with the "Recompile it with the current Agency." message it already uses. `AgentProgram` gains `respondToInterrupts` and loses `runFunction`, which the agent handler no longer uses.

The experiment test `lib/serve/agent/pausingCall.experiment.test.ts` shows that a node of this shape pauses, resumes after a JSON round trip, keeps bound arguments, and carries an approval's value. It becomes a finished test against the compiler's node. `pausingCallElsewhere.experiment.test.ts` is deleted.

### 2. A callback that hands the host the paused call

```ts
const agent = await createAgentHandler("dist/agent/agent.js", {
  policy,
  onUnansweredInterrupts: async ({ caller, call, interrupts }) => {
    await showCard({ caller, call, interrupts });
  },
});

// when the person answers:
const outcome = await agent.respondToInterrupts(interrupts, [approve()]);
```

The types:

```ts
export type PausedCall = {
  caller: Caller;
  /** What was called. A tool is named; chat has no name. */
  call: { type: "tool"; name: string } | { type: "chat" };
  /** The array the paused run returned, unchanged. */
  interrupts: Interrupt[];
};

export type AgentHandlerOptions = {
  // ...the options that exist today
  onUnansweredInterrupts?: (paused: PausedCall) => void | Promise<void>;
};

export type AnswerOutcome =
  | { type: "finished" }          // the caller has its reply
  | { type: "pausedAgain" }       // the run paused again, and a new entry is stored
  | { type: "nobodyWaiting" };    // the caller gave up, or it was answered already

export type AgentHandle = {
  handle: (request: AgentRequest) => Promise<AgentReply>;
  respondToInterrupts: (
    interrupts: Interrupt[],
    responses: InterruptResponse[],
  ) => Promise<AnswerOutcome>;
};

export type AgentRequest = {
  // ...the fields that exist today
  /** Aborted when the caller's connection closes. */
  signal?: AbortSignal;
};
```

`createAgentHandler` returns a function today and will return `AgentHandle`. No release contains it yet.

**The rules.**

- The callback decides nothing. It is told that a run another agent started has paused, as `onCheckpoint` tells a host that a checkpoint exists.
- **The handler calls the callback and does not wait for it.** It stores the entry first, then calls. `respondToInterrupts` returns `pausedAgain` as soon as the new entry is stored, before the callback for it has finished. Waiting would deadlock a host whose callback answers one paused call at a time, as `--interactive` does: the second callback would wait for the first to end, the first for `respondToInterrupts`, and `respondToInterrupts` for the second.
- With no callback, the handler resumes with a rejection for each interrupt. A callback that throws, or returns a promise that rejects, is treated the same way and logged. The tool gets the failure it gets today.
- `interrupts` never leaves the offering side.

**What the handler keeps while a call waits.** One entry per paused call, in an object keyed by the first interrupt's `interruptId`:

```ts
type WaitingCall = {
  paused: PausedCall;                       // the handler's own copy, with the checkpoints
  reply: (result: AgentReply) => void;      // answers the caller's open request
  signal: AbortSignal | undefined;
  timer: ReturnType<typeof setTimeout>;     // the handler's own limit, below
};
```

- `respondToInterrupts` uses the host's array only to find the entry. It resumes from the handler's own copy, so the handler never resumes a checkpoint it did not produce.
- The entry is removed before the resume starts. A second answer to the same interrupts, such as a double tap, finds nothing and returns `nobodyWaiting`.
- The resume passes `invocation: { policy }` again, because a checkpoint holds no handlers.

**When the caller gives up.** Two things remove an entry, and after either one `respondToInterrupts` runs nothing and returns `nobodyWaiting`:

- The request's `signal` fires. `agentServer.ts` aborts it when the caller's connection closes before the reply is written. An app with its own listener passes its own signal.
- The handler's own limit passes. It equals `CALL_LIMIT_MS`, so an app that passes no signal still cannot keep entries for ever. The open request, if there still is one, gets "The call was not approved.", because nobody approved it.

**How long a caller really waits: five minutes, not ten.** The merged code sets `CALL_LIMIT_MS` to ten minutes, and that number is not true. Node's built-in `fetch` gives up when no response headers arrive for 300 seconds. I measured it on Node 25.1 with a server that held its reply for 330 seconds: the request failed after 301 seconds with `UND_ERR_HEADERS_TIMEOUT`. The caller then gets a network failure, not the time-limit failure the code meant it to get.

This plan sets `CALL_LIMIT_MS` to 290 seconds, so the caller's own limit is the one that fires and its message is the one the caller reads. The comment on the constant names the `fetch` header limit, the Node version, and the error code, so a later reader can check whether the limit has changed. The guide page and the dev doc say "just under five minutes".

A longer wait is possible in two ways, and this plan takes neither:

- The offering server could send its response headers when a call pauses and write a space every few seconds until the result is ready. Leading spaces are valid JSON, so callers would not change. An app with its own listener would have to do the same.
- The result could go to the caller's callback address, with no open request at all. That is the later work listed under "What is left out", and it is the one that fits an answer that takes hours.

### 3. Chat

The `chat` node already runs as a node. Its paused run goes through the same callback, with `call: { type: "chat" }`.

- The connection keeps its "one Chat at a time" lock while the turn waits. Another Chat on that connection gets the 409 it gets today, because the turn has not finished.
- The conversation is saved only when the resumed run finishes, from the resumed result's `messages`, through `firstThreadMessages` as today. A rejected turn, or one whose caller gave up, leaves the saved conversation as it was.

### 4. `agency serve agent --interactive`

It is built on the callback. The callback shows the prompt `agency run --interactive` shows (`buildDecider` in `lib/runtime/interruptResolution.ts`) with the caller's name above it, and then calls `respondToInterrupts`.

- **One prompt at a time.** Paused calls come from different runs, so the run's own lock (`docs/dev/runtime/lock.md`) does not cover them. `lib/cli/serveAgent.ts` keeps one promise chain, and each paused call waits for the one before it. A tool that pauses a second time joins the end of the chain.
- **A caller that left before its prompt was shown.** Before showing a queued prompt, the command checks that the entry still exists, and skips the prompt when it does not.
- **A caller that gives up while its prompt is on screen.** The prompt stays. The answer returns `nobodyWaiting`, and the command prints "perry stopped waiting, so nothing was run."
- With no terminal the flag is refused at startup.
- The prompt function is passed in, so a test answers from scripted input.

### 5. A guide page

There is no guide page for agent connections yet. The only user-facing text is the generated reference at `docs/site/stdlib/connect.md`. This plan adds `docs/site/guide/connecting-agents.md` and lists it under "Appendix" in `docs/site/.vitepress/config.mts`. It covers the whole feature, including what merged earlier:

1. Offering tools: `public node tools(caller)`, and `public node chat(caller, message)`.
2. Serving: `agency serve agent`, its flags, and the policy rule that lets a caller connect.
3. Calling: `connect`, `tool`, and the failure a caller gets.
4. Who answers an interrupt: the offering side, never the caller. `--interactive` on the command line, and `onUnansweredInterrupts` with `respondToInterrupts` from TypeScript. It says that the caller waits on an open request for just under five minutes, that an answer after the limit runs nothing, and that a call which timed out may still have run, when the owner approved just before the limit.
5. What a caller is never sent: checkpoints, effect names, and the chat history.

Each part has one short example, written in the style of `docs/site/guide/spawning-processes.md`. Every Agency example is run through `pnpm run ast` before the page is committed.

## What is left out

- **An interrupt in the `tools` node.** It keeps today's behavior: the effect is logged, the checkpoint is dropped, and the caller is told the list could not be read. The node runs for List and Describe as well as Call, and it exists to pick tools from the caller's name.
- **`--wait-for-response`.** The held-question store holds one batch per process and throws on a second (`lib/runtime/heldQuestions.ts:58`). A served agent can have several callers waiting. Making it hold several changes `agency attach`, so it is a separate piece of work.
- **An answer that arrives after the caller gave up.** It runs nothing. Sending the result to the caller's callback address comes later.
- **Asking the owner about an incoming connection.** Still decided by the policy alone.
- **The user and the policy in BMO.** BMO's `tools` node can return wrapper functions that bind the user from the caller and wrap the real tool in the `handle` block `main` uses. That is BMO's code, not this plan's.

## What is deleted

The `askOwner` experiment, in every file it reached:

- `lib/runtime/interrupts.ts`: `askOwnerAbout` and its call in `interruptWithHandlers`.
- `lib/runtime/invocationOptions.ts`: `askOwner`, `OwnerAnswer`, `UnsettledInterrupt`.
- `lib/runtime/state/context.ts`: the field that carried it.
- `lib/serve/agent/agentHandler.ts`: `AgentHandlerConfig.askOwner`, `OwnerQuestion`, `OWNER_DECLINED`, and the `declined` bookkeeping in `call`.
- `lib/serve/agent/createAgentHandler.ts`: `AgentHandlerOptions.askOwner` and the re-export of `OwnerQuestion`.
- `lib/serve/agent/agentTestHelpers.ts`, and `lib/serve/agent/agentOwner.integration.test.ts`, which is rewritten for the callback.

`lib/serve/public.ts` re-exports none of these. It gains the new types `AgentHandle`, `PausedCall`, and `AnswerOutcome`, and its `AgentHandler` export stays as the type of `handle`.

A `grep` for `askOwner|OwnerQuestion|OwnerAnswer|UnsettledInterrupt|OWNER_DECLINED` under `lib` must find nothing afterwards.

The `cannotPause` rule stays, because `agency serve http` and `agency serve mcp` still call bare functions.

## The dev doc

These parts of `docs/dev/hosting/agent-connections.md` are rewritten, and one section on the callback and the waiting entry is added:

- "Interrupts": the bullet "An interrupt nobody answers is rejected".
- "A function run from outside a node rejects what nobody answered": this server leaves the list of hosts.
- "The `tools` node can pause": it stays, and says why the owner is not asked there.
- "Chat": the sentence on a `chat` node that pauses.
- The table in "What a caller is sent": its second row.

## Tests

In `lib/serve/agent/pausingCall.integration.test.ts`:

1. The ten experiment cases, against the compiler's node.
2. A top-level `callback("onFunctionStart")` in the offering file fires when a tool is called.
3. The node is in neither `__publicNodes` nor the List reply. A program that defines `__callOffered`, and one that defines its own `_invokeLearned` or `invokeLearnedFunction`, both behave as they should: the first is refused, and the second compiles and serves.
4. A program with `public node tools` compiles under `--agency-only`.
5. `createAgentHandler` refuses a compiled file with no `__offeredCallNode` export, and says to recompile.

In `lib/serve/agent/agentOwner.integration.test.ts`:

6. The callback is called once, with the caller, the call, and the interrupts. Approving returns the tool's value to the caller. Rejecting returns "The call was not approved."
7. A program's own `handle ... with approve`, a policy approve rule, and a policy reject rule never reach the callback.
8. **The policy after a resume.** A tool raises `app::first` and then `app::second`. The policy has no rule for the first and a reject rule for the second. The owner approves the first. The tool fails with "The call was not approved.", and the callback is called once. The same with the program's own `handle` block around the second raise, which approves it: the tool finishes, and the callback is called once.
9. Two callers paused at once are answered in either order, and each answer reaches its own caller.
10. A tool that pauses twice: the first answer returns `pausedAgain` before the second callback has finished, and the second answer returns `finished`.
11. The caller's signal fires: `respondToInterrupts` runs nothing and returns `nobodyWaiting`. The same after the handler's own limit, where an open request gets "The call was not approved.", and for a second answer to interrupts already answered.
12. No callback: the caller gets "The call was not approved.", and the reply holds neither the effect's name nor a checkpoint.
13. **The same failure as today.** A tool catches the rejection and returns a value of its own. It returns that value with no callback, as it does on main.
14. A callback that throws, and one whose promise rejects, are each treated as no callback.

In `lib/serve/agent/agentChat.integration.test.ts`:

15. A chat turn that pauses and is approved returns its reply, and the next Chat sees the turn in its history. A second Chat while the first waits gets 409. A rejected turn is not saved.

In `lib/cli/serveAgent.spawn.test.ts` and a unit test of the prompt queue:

16. `--interactive` with no terminal is refused at startup.
17. One prompt answered from scripted input returns the tool's value to the caller. Two paused calls are prompted one after the other. A tool that raises two interrupts in a row is prompted twice and finishes. A queued prompt whose caller left is skipped.

In `lib/runtime/connections/agentClient.test.ts`:

18. `CALL_LIMIT_MS` is below 300 seconds. The test exists to fail when someone raises the number past the `fetch` limit.

## Order of work

1. Merge main into `adit/agent-connect-owner`, and delete the `askOwner` code.
2. The compiler's node, the check for an old compiled file, and the handler's call path through the node (tests 1 to 5, 12, 13).
3. The callback, the waiting entry, the signal, `respondToInterrupts`, and the caller's limit (tests 6 to 11, 14, 18).
4. Chat (test 15).
5. `--interactive` (tests 16, 17).
6. The guide page and its entry under "Appendix", then the dev doc, and one pull request.
