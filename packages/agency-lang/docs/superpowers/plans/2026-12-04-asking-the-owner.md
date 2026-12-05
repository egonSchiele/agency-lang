# Asking the owner: plan

This replaces "PR 3: asking the owner" in `2026-12-04-agents-connecting-to-agents.md`. It waits for the owner's approval. Nothing here is built yet, except the two experiment tests named below. The review in `2026-12-04-asking-the-owner-review.md` is applied; each change names its finding.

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

A tool call from another agent runs as a bare function today, and a bare function run cannot checkpoint, because a checkpoint names the node to restart. The tool will run inside a node.

**The compiler adds the node (finding 1).** For a file with `public node tools`, the compiler adds this, as if the author had written it:

```
import { invokeLearnedFunction } from "agency-lang/runtime"

node __callOffered(tool: any, args: any) {
  return invokeLearnedFunction(tool, args)
}
```

- `invokeLearnedFunction` is the helper `learn` already uses to call a function value with named arguments inside a node (`stdlib/agency.agency:394`).
- Names that start with `__` belong to the compiler (`docs/dev/language/reserved-names.md`), so no program can define this node itself.
- The pass is a new file, `lib/preprocessors/addOfferedCallNode.ts`, written the way `lib/preprocessors/liftCallbacks.ts` adds its `__cb_` functions.
- The node is not exported and is not in `__publicNodes`, so `agency serve http`, `agency serve mcp`, and the List message never show it.
- The handler runs it with `program.runNode("__callOffered", { tool, args }, { policy })` and resumes it with the program's own `__respondToInterruptsForServe`. There is no second module to find, and the program's own top-level callbacks apply.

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

The types (finding 12):

```ts
export type PausedCall = {
  caller: Caller;
  /** What was called. A tool is named; chat has no name (finding 7). */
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
  | { type: "pausedAgain" }       // the callback was called again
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
  /** Aborted when the caller's connection closes (finding 2). */
  signal?: AbortSignal;
};
```

`createAgentHandler` returns a function today and will return `AgentHandle`. No release contains it yet.

**The rules.**

- The callback decides nothing. It is told that a run another agent started has paused, as `onCheckpoint` tells a host that a checkpoint exists.
- With no callback, or a callback that throws, the handler resumes with a rejection for each interrupt. The tool gets the failure it gets today (finding 8).
- `interrupts` never leaves the offering side.

**What the handler keeps while a call waits (finding 3).** One entry per paused call, in an object keyed by the first interrupt's `interruptId`:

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
- The resume passes `invocation: { policy }` again, because a checkpoint holds no handlers (finding 4).
- If the resumed run pauses again, a new entry is stored, the callback is called again, and the answer returns `pausedAgain`.

**When the caller gives up (finding 2).** Two things remove an entry, and after either one `respondToInterrupts` runs nothing and returns `nobodyWaiting`:

- The request's `signal` fires. `agentServer.ts` aborts it when the caller's connection closes before the reply is written. An app with its own listener passes its own signal.
- The handler's own limit passes. It equals `CALL_LIMIT_MS`, so an app that passes no signal still cannot keep entries for ever.

**How long a caller really waits: five minutes, not ten.** The merged code sets `CALL_LIMIT_MS` to ten minutes, and that number is not true. Node's built-in `fetch` gives up when no response headers arrive for 300 seconds. I measured it on Node 25.1 with a server that held its reply for 330 seconds: the request failed after 301 seconds with `UND_ERR_HEADERS_TIMEOUT`. The caller then gets a network failure, not the time-limit failure the code meant it to get.

This plan sets `CALL_LIMIT_MS` to 290 seconds, so the caller's own limit is the one that fires and its message is the one the caller reads. The guide page and the dev doc say "just under five minutes".

A longer wait is possible in two ways, and this plan takes neither:

- The offering server could send its response headers when a call pauses and write a space every few seconds until the result is ready. Leading spaces are valid JSON, so callers would not change. An app with its own listener would have to do the same.
- The result could go to the caller's callback address, with no open request at all. That is the later work already listed under "What is left out", and it is the one that fits an answer that takes hours.

### 3. Chat (finding 6)

The `chat` node already runs as a node. Its paused run goes through the same callback, with `call: { type: "chat" }`.

- The connection keeps its "one Chat at a time" lock while the turn waits. Another Chat on that connection gets the 409 it gets today, because the turn has not finished.
- The conversation is saved only when the resumed run finishes, from the resumed result's `messages`, through `firstThreadMessages` as today. A rejected turn, or one whose caller gave up, leaves the saved conversation as it was.

### 4. `agency serve agent --interactive` (finding 9)

It is built on the callback. The callback shows the prompt `agency run --interactive` shows (`buildDecider` in `lib/runtime/interruptResolution.ts`) with the caller's name above it, and then calls `respondToInterrupts`.

- **One prompt at a time.** Paused calls come from different runs, so the run's own lock (`docs/dev/runtime/lock.md`) does not cover them. `lib/cli/serveAgent.ts` keeps one promise chain, and each paused call waits for the one before it.
- **A caller that gives up while its prompt is on screen.** The prompt stays. The answer returns `nobodyWaiting`, and the command prints "perry stopped waiting, so nothing was run."
- With no terminal the flag is refused at startup.
- The prompt function is passed in, so a test answers from scripted input.

### 5. A guide page

There is no guide page for agent connections yet. The only user-facing text is the generated reference at `docs/site/stdlib/connect.md`. This plan adds `docs/site/guide/connecting-agents.md` and lists it under "Appendix" in `docs/site/.vitepress/config.mts`. It covers the whole feature, including what merged earlier:

1. Offering tools: `public node tools(caller)`, and `public node chat(caller, message)`.
2. Serving: `agency serve agent`, its flags, and the policy rule that lets a caller connect.
3. Calling: `connect`, `tool`, and the failure a caller gets.
4. Who answers an interrupt: the offering side, never the caller. `--interactive` on the command line, and `onUnansweredInterrupts` with `respondToInterrupts` from TypeScript. It says that the caller waits on an open request, how long that is, and that an answer after the limit does nothing (finding 13).
5. What a caller is never sent: checkpoints, effect names, and the chat history.

Each part has one short example, written in the style of `docs/site/guide/spawning-processes.md`. Every Agency example is run through `pnpm run ast` before the page is committed.

## What is left out

- **An interrupt in the `tools` node (finding 5).** It keeps today's behavior: the effect is logged, the checkpoint is dropped, and the caller is told the list could not be read. The node runs for List and Describe as well as Call, and it exists to pick tools from the caller's name.
- **`--wait-for-response`.** The held-question store holds one batch per process and throws on a second (`lib/runtime/heldQuestions.ts:58`). A served agent can have several callers waiting. Making it hold several changes `agency attach`, so it is a separate piece of work.
- **An answer that arrives after the caller gave up.** It runs nothing. Sending the result to the caller's callback address comes later.
- **Asking the owner about an incoming connection.** Still decided by the policy alone.
- **The user and the policy in BMO.** BMO's `tools` node can return wrapper functions that bind the user from the caller and wrap the real tool in the `handle` block `main` uses. That is BMO's code, not this plan's.

## What is deleted (finding 10)

The `askOwner` experiment, in every file it reached:

- `lib/runtime/interrupts.ts`: `askOwnerAbout` and its call in `interruptWithHandlers`.
- `lib/runtime/invocationOptions.ts`: `askOwner`, `OwnerAnswer`, `UnsettledInterrupt`.
- `lib/runtime/state/context.ts`: the field that carried it.
- `lib/serve/agent/agentHandler.ts`: `AgentHandlerConfig.askOwner`, `OwnerQuestion`, `OWNER_DECLINED`, and the `declined` bookkeeping in `call`.
- `lib/serve/agent/createAgentHandler.ts`: `AgentHandlerOptions.askOwner` and the re-export of `OwnerQuestion`.
- `lib/serve/agent/agentTestHelpers.ts`, and `lib/serve/agent/agentOwner.integration.test.ts`, which is rewritten for the callback.
- `lib/serve/public.ts` re-exports none of these. It gains the new types `AgentHandle`, `PausedCall`, and `AnswerOutcome`, and its `AgentHandler` export stays as the type of `handle`.

A `grep` for `askOwner|OwnerQuestion|OwnerAnswer|UnsettledInterrupt|OWNER_DECLINED` under `lib` must find nothing afterwards.

The `cannotPause` rule stays, because `agency serve http` and `agency serve mcp` still call bare functions. `program.runFunction` is no longer used by the agent handler and is removed from `AgentProgram`.

## The dev doc (finding 11)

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
3. The node is in neither `__publicNodes` nor the List reply, and a program that defines `__callOffered` is refused.

In `lib/serve/agent/agentOwner.integration.test.ts`:

4. The callback is called once, with the caller, the call, and the interrupts. Approving returns the tool's value to the caller. Rejecting returns "The call was not approved."
5. A program's own `handle ... with approve`, a policy approve rule, and a policy reject rule never reach the callback.
6. **The policy after a resume (finding 4).** A tool raises `app::first` and then `app::second`. The policy has no rule for the first and a reject rule for the second. The owner approves the first. The tool fails with "The call was not approved.", and the callback is called once. The same with the program's own `handle` block around the second raise, which approves it: the tool finishes, and the callback is called once.
7. Two callers paused at once are answered in either order, and each answer reaches its own caller.
8. The caller's signal fires: `respondToInterrupts` runs nothing and returns `nobodyWaiting`. The same after the handler's own limit, and for a second answer to interrupts already answered.
9. No callback: the caller gets "The call was not approved.", and the reply holds neither the effect's name nor a checkpoint.
10. **The same failure as today (finding 8).** A tool catches the rejection and returns a value of its own. It returns that value with no callback, as it does on main.
11. A callback that throws is treated as no callback.

In `lib/serve/agent/agentChat.integration.test.ts`:

12. A chat turn that pauses and is approved returns its reply, and the next Chat sees the turn in its history. A second Chat while the first waits gets 409. A rejected turn is not saved.

In `lib/cli/serveAgent.spawn.test.ts` and a unit test of the prompt queue:

13. `--interactive` with no terminal is refused at startup.
14. One prompt answered from scripted input returns the tool's value to the caller. Two paused calls are prompted one after the other.

In `lib/runtime/connections/agentClient.test.ts`:

15. `CALL_LIMIT_MS` is below 300 seconds, with a comment that names the `fetch` limit it must stay under.

## Order of work

1. Merge main into `adit/agent-connect-owner`, and delete the `askOwner` code.
2. The compiler's node, and the handler's call path through it (tests 1 to 3, 9, 10).
3. The callback, the waiting entry, the signal, `respondToInterrupts`, and the caller's limit (tests 4 to 8, 11, 15).
4. Chat (test 12).
5. `--interactive` (tests 13, 14).
6. The guide page and its entry under "Appendix", then the dev doc, and one pull request.
