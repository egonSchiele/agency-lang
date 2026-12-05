# Review: agents connecting to agents

Reviewed 2026-12-04. The plan is `2026-12-04-agents-connecting-to-agents.md`,
beside this file. I read it against the spec, the architecture review, and
the code each task names. The plan is not changed by this review.

Paths are relative to `packages/agency-lang`.

## Summary

The plan holds together. It applies the architecture review, it splits the
work into PRs that each leave something working, and it names the places
where a builder is likely to go wrong. Most of its references to today's
code are right: the two serve invokers, `InvocationOptions.policy`,
`checkPolicyExplicit`, `createTool`, `_describeLearnedFunctions`,
`heldJobs` in the checkpoint schema, `startCli`, the `network.fetch` slot on
`memoryHost`, and the `@always` tag syntax all exist as described.

Four things should change before anyone builds:

1. The `public` keyword is enforced only by a list the TypeScript app
   passes in, so for Perry and BMO it enforces nothing (finding 1).
2. The plan does not say how the handler recognizes "nobody approved this
   interrupt". Today the only sign is an error string about something else
   (finding 2).
3. Task 7's way of seeding chat history would pass messages that the
   runtime ignores (finding 3).
4. A tool description from the other agent goes into `createTool`
   unchecked. Its name can differ from the one asked for, and a bad schema
   makes `tool` throw (finding 5).

Finding 4 answers an open question in Task 3 so the builder does not have
to stop. Finding 12 removes one candidate from the Task 9 experiment.

## Findings that change the plan

### 1. `public` is only as good as the `publicNodeNames` list

Task 3 makes `publicNodeNames` an option of `createAgentHandler`. The CLI
can compute it from the source with `collectServeMetadata`. A TypeScript
app, which is what Perry and BMO are (spec decision 11), has only the
compiled `.js` file, so it would type the list by hand.

Suppose an app passes `publicNodeNames: ["tools"]` for a program whose
`tools` node has no `public` in front. The handler serves it. The spec's
promise that "a program cannot offer something by accident through its
name" then holds only for `agency serve agent`.

What to change: have the compiler write the list into the compiled module,
next to the serve invokers in
`lib/templates/backends/typescriptGenerator/imports.mustache`:

```ts
export const __publicNodes = ["tools", "chat"];
```

`createAgentHandler` reads `__publicNodes` from the module it loads and
drops the `publicNodeNames` option. Add one test: a program with a plain
`node tools` compiles, and `createAgentHandler` refuses it with "This
program has no public `tools` node."

While there, check whether `moduleId` is needed at all.
`createServeHandler` uses it to filter discovered exports. The agent
handler gets its functions from the `tools` node and discovers nothing.

### 2. Say how the handler recognizes an interrupt nobody settled

The plan expects this reply for a call whose interrupt no rule settles:

```json
{ "success": false, "error": "The call needed an approval that nobody gave." }
```

It does not say how the handler knows that this is what happened. Today a
served function in that state returns a success envelope whose value is a
failed `Result` (`lib/serve/http/functionFrame.integration.test.ts:122-132`).
The failure's message comes from `lib/runtime/state/checkpointStore.ts:835`:

> Cannot create checkpoint: no current node id in state stack. This error
> can happen if you call a function that throws an interrupt from the
> global namespace…

A tool that returns an ordinary failure looks the same, apart from that
text. The only way to tell the two apart is to match the string, and the
string describes a different mistake.

The plan also leaves out the ordinary case. A tool that returns a failed
`Result` comes back from `__invokeFunctionForServe` as
`{ __type: "resultType", success: false, error }` inside a success
envelope. The handler has to turn that into the wire's
`{ success: false, error }`. Task 3 should say so and test it with a
fixture tool that returns `failure("no workouts")`.

What to change: give the runtime a signal it can check by type. For
example, the runtime throws a named error class, such as
`NoOneToAskError`, where a run with no node to pause gives up, and the
served outcome keeps that class. The handler checks the class. This
touches the runtime, so it is the owner's call. It is also the place PR 3
would hook into (finding 12).

### 3. Chat history: `RunNodeArgs.messages` does not seed the thread

"Where this plan differs from the spec", point 4, says `RunNodeArgs`
already has a `messages` field and the serve invoker only needs to pass
it. Passing it would do nothing useful. In `runNodeCore`, `messages` only
goes to the `onAgentStart` hook (`lib/runtime/node.ts:464`). The thread is
seeded from `takeSeedMessages()` (`lib/runtime/node.ts:475`), which reads
the `--messages` file once per process.

What to change: in Task 7, seed the thread from the new option at that
same spot:

```ts
const seed = invocation?.messages ?? (isIpcMode(execCtx.host) ? null : takeSeedMessages());
if (seed !== null) {
  seedFirstThread(threadStore, seed);
}
```

Decide which one wins when both are present. The sketch above lets the
option win and skips the process seed. The served process should never
hand its own `--messages` file to a caller's chat.

The plan's other unknown in Task 7 is already answered.
`createReturnObject` (`lib/runtime/utils.ts:280`) puts the thread on the
node's result as `messages`, so the handler reads the conversation from
there. Remove the "add the smallest thing that does" fallback.

### 4. Task 3's open question: what `tools` returns

Task 3, Step 4 asks the builder to stop if the value of the `tools` node
"holds copies that are no longer `AgencyFunction`s". The code answers this
now. `createReturnObject` sends the node's result through
`JSON.stringify` and `JSON.parse` with `nativeTypeReplacer` and
`nativeTypeReviver` (`lib/runtime/utils.ts:289`). Each function becomes a
`FunctionRef` and is rebuilt from the process-wide registry
(`lib/runtime/revivers/functionRefReviver.ts`).

So the handler gets `AgencyFunction`s, but not the same objects the node
returned. Bound arguments from `.partial(...)` survive, because the
reviver rebuilds them. A created tool survives through its `created`
field. A function the registry does not know goes to `reviveMiss`.

What to change: replace the "stop and report" with this fact, and add one
case to the fixture. `tools` returns `greet.partial(name: "Ada")`, and a
Call with no arguments returns "Hello, Ada".

### 5. A tool description from the other agent is untrusted input

`tool` passes the Describe reply to `createTool`. The other agent wrote
that reply. Task 6 checks its shape with `wireToolSchema` and nothing
more. Three gaps follow.

1. **The name.** The callable takes its name from the reply, not from the
   name the program asked for. An agent asked for `getWorkouts` can answer
   with a tool named `read`. If the caller passes that callable to `llm`
   next to its own `read`, the model sees two tools named `read`. Check
   that the reply's name equals the requested name, and that it matches
   the tool-name rule `_createLearnedTools` applies (`MAX_TOOL_NAME_LEN`).
   A mismatch returns "sent a tool description this version cannot read."
2. **A schema `createTool` refuses.** `buildCreatedTool` throws when
   `z.fromJSONSchema` does not give an object
   (`lib/runtime/createdTool.ts`), and `validateForLLM` can throw too.
   Review Focus 5 says `connect` must not throw. `tool` needs the same
   rule. Catch the throw, return the same failure, and test it with a
   schema of `{ "type": "string" }`.
3. **The description text.** Spec decision 3 says text from another agent
   carries no authority. A tool's result reaches the model as a tool
   result, which fits that decision. A tool's description goes into the
   model's tool list, which models tend to follow. The spec does not
   cover this. I would not change the design here. The dev doc in Task 8
   should say it, and the owner may want a length limit on the
   description.

### 6. The `tools` and `chat` nodes can pause too

Fact 2 covers functions. `tools` and `chat` are nodes. A node whose
interrupt nothing settles pauses and returns its interrupts and a
checkpoint (`lib/runtime/node.ts:524`). For example, a `tools` node could
read a config file to decide what to offer. Or `chat` could call
`llm(message, tools: offered(caller))`, and the model could pick a tool
that raises an interrupt.

The plan tests the paused case only for Call. The global constraint says
the caller never sees a checkpoint, but no test checks it on these two
routes.

What to change: in Task 3, the handler treats a paused result from
`tools` as refused. It replies with one fixed sentence, logs the effect,
and drops the checkpoint. Task 7 does the same for `chat` and does not
save the conversation. Add one test for each, checking that the reply
contains neither "checkpoint" nor the effect's name.

### 7. The incoming-connection check

Task 3 checks `{ effect: "std::incomingConnection", data: caller }` with
`checkPolicyExplicit`. That function also takes `message`, `origin`, and
`dirs` (`lib/runtime/policy.ts:78`). The plan should say what goes in each.

A `"*"` rule also matches this record (`lib/runtime/policy.ts:97`). Here
is a serving policy someone might write so that BMO's own tools never
prompt:

```json
{ "*": [{ "action": "approve" }] }
```

The same policy approves a connection from anyone. That follows from how
policies work, and I would not special-case it. Add a test that pins it,
and say it in one sentence in `docs/site/cli/serve.md` and in the dev doc.

### 8. Look up keys with `Object.hasOwn`

Task 3 checks `keys[name]`, and the caller picks `name`. With
`name: "constructor"`, `keys[name]` is `Object`'s constructor function, not
`undefined`. Use `Object.hasOwn(keys, name)` and check that the value is a
string before comparing. Add a test that connects with
`name: "constructor"` and expects `verified: false`.

### 9. Two Chat messages at once on one connection

A Chat reads the saved conversation, runs, and saves. If two Chats on one
connection overlap, both read the same history, and the second save
overwrites the first. One turn is lost. This can happen without anyone
trying: a model can call the `chat` tool twice in one reply.

What to change: the handler value keeps an object of connection ids with
a Chat in progress. A second Chat on the same id gets 409 with
`{ error: "This agent is still answering an earlier message." }`. Add a
test that starts two Chats on one connection without awaiting the first.

### 10. Where `_callAgentTool` gets the address

Task 6 says `_callAgentTool` raises `std::agentCall` "with the address".
The plan should say that address comes from the held connection. It must
not come from the `Connection` value or from the callable's bound
arguments, because both are in the checkpoint and can be edited. The same
held address is the one the request goes to.

What to change: state it in Task 6, and add a case to the checkpoint-edit
test. Edit the `Connection` value's `address` and keep its `id`. The
interrupt's data shows the held address, and the request goes there.

### 11. The checkpoint test in Task 6 passes for the wrong reason

The case "the checkpoint from that pause does not contain the text of
`greet`'s description" uses a pause between `connect` and `tool`. At that
point no callable exists, so the test would pass even if the held
connection carried every description.

A created callable does carry its own definition into every checkpoint
(`created` in `functionRefReviver.ts:29`, restored by
`restoreCreatedTool`). One tool's description in a checkpoint is expected
and fine.

What to change: connect as `perry` with the key, so three tools are
offered. Get only `greet` with `tool`, then pause. The checkpoint holds
`greet`'s description and does not hold `secretNote`'s. The held
connection entry has only `id`, `address`, and `secret`.

The same code answers most of Step 5's worry. A created tool rebuilds from
its checkpoint through `restoreCreatedTool`. Keep the test, but a failure
there would be a bug to fix and not a reason to redesign.

### 12. Task 9: candidate A cannot pass its second case

Candidate A puts an asking handler outermost and asks: will it be asked
about an interrupt that a handler inside the program already approved?
`runHandlerChain` (`lib/runtime/interrupts.ts:306`) answers this. It calls
every handler with the interrupt alone. It collects approvals and merges
them after the walk. No handler sees another handler's verdict, so an
outermost asking handler would ask the owner about every interrupt,
including ones the program approved. That is the second case in Step 1,
so candidate A fails it by construction.

What to change: drop candidate A from the experiment. Put this candidate
in its place. When the chain ends with nobody approving and the run has
no node to pause, the runtime calls `askOwner` from `InvocationOptions`
if one is set, and fails as today if not. That is the spot finding 2
names. Candidate B stays as the alternative.

### 13. The dynamic import

The global constraints say "no dynamic imports". Task 3 loads the
compiled module "the way `createServeHandler` does", and that is a
dynamic import with an eslint exception
(`lib/serve/createServeHandler.ts:70-71`). Loading a compiled file whose
path is known only at runtime needs it.

What to change: move the load and the "is this a compiled Agency program"
check into one function in `lib/serve/`. `createServeHandler` and
`createAgentHandler` both call it, so the codebase still has one
exception.

## Smaller points

- **The empty callback.** `connect` defaults `callback` to `""`, and
  `Caller.callback` is `string | null`. Say that `_connect` leaves the
  field out of the Connect request when it is `""`, so the offering side
  sees `null`.
- **`AgentRequest.address` behind a proxy.** A TypeScript app behind a
  reverse proxy passes the proxy's address, and a policy rule that
  matches on `address` then matches the proxy. Add one sentence to the
  `createAgentHandler` doc comment.
- **A variable named `public`.** I compiled a program with
  `const public = 1`. It becomes `__stack.locals.public`, which is valid
  JavaScript, so Task 1's test is sound. A parse test is enough.
- **PR 1's last task edits the spec.** That is right. Step 5 should also
  carry the plan's points 2 and 5 into the spec, not only point 1.

## What I checked and found correct

- `__invokeFunctionForServe(fn, namedArgs, invocation)` takes a function
  value (`imports.mustache:81`).
- `NODE_MODIFIER_KEYWORDS` is `["export"]` at `parsers.ts:1429`. The
  function markers `destructive`, `idempotent`, and `handoff` are reserved
  words, so making `public` a modifier without reserving it has no
  precedent. The plan's "stop and report" covers that.
- `InvocationOptions.policy` is the root handler, and its reject beats an
  approval from the program's own handlers (`invocationOptions.ts:20`).
- `constantTimeStringEqual` exists in `lib/serve/http/auth.ts:21` and is
  not exported, as the plan says.
- `heldJobs` is listed in `checkpointSchema` (`schemas.ts:124`), so
  `heldConnections` must be listed too, as Task 5 says.
- `Record<string, any>` is valid in an effect's fields. `std::run` in
  `stdlib/agency.agency` uses the same form.
