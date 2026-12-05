# Review: asking the owner

Reviewed: `2026-12-04-asking-the-owner.md` (the version with the guide page section).

## Verdict

The direction is right. It answers the owner's objection to `askOwner`. Under this plan the run stops, the tool's interrupts come back as data, and the host answers them later with `respondToInterrupts`. That is the way the guide (`docs/site/guide/interrupts-from-typescript.md`) already says TypeScript answers an interrupt. The callback only says that a run has stopped. It returns nothing that changes the run.

The plan is not ready to build yet. Two parts can't be built as they're written: how the handler reaches the stdlib node (finding 1), and how it learns that the caller gave up (finding 2). Findings 3 to 6 are gaps in behavior that the plan should settle before the build starts. The rest are smaller.

I checked these names against the code, and they exist as the plan describes them: `invokeLearnedFunction` (`lib/runtime/learnedFunction.ts`, re-exported from `agency-lang/runtime`), `buildDecider` (`lib/runtime/interruptResolution.ts:94`), `unansweredMode` (`lib/runtime/runPolicyHandler.ts:21`), the one-batch rule in `lib/runtime/heldQuestions.ts:58-61`, and the "Appendix" group in `docs/site/.vitepress/config.mts:197`. No release contains `createAgentHandler` yet (`git tag --contains 507a8b929` is empty), so changing what it returns is safe, as the plan says.

## Findings that block the build

### 1. The plan doesn't say how the handler reaches a node in `stdlib/connect.agency`

Today the handler runs code only through the program it loaded: `program.runNode` and `program.runFunction` are the program's own `__invokeNodeForServe` and `__invokeFunctionForServe` (`createAgentHandler.ts`). A node in `stdlib/connect.agency` is in a different compiled module, `stdlib/connect.js`. To run that node and to resume it, the handler needs that module's `__invokeNodeForServe` and `__respondToInterruptsForServe`.

The plan doesn't say how the handler gets them, and the obvious ways have problems:

- **A static import from `lib/serve/agent/`.** Nothing under `lib/` imports a compiled `.agency` module today. Every `../../stdlib/*.js` import in `lib/` is a TypeScript helper in `lib/stdlib/`. The compiled `stdlib/connect.js` is built by `make` after `tsc` runs, not by `pnpm run build`, so a static import would put the build in the wrong order.
- **`loadCompiledModule` on `stdlib/connect.js`.** It loads with a cache-bust token, which can create a second copy of the module. That copy is separate from the one the program imported through `std::connect`. A program isn't required to import `std::connect` at all, because the `public` check accepts a `Caller` type the program declares itself (dev doc, "The `public` modifier").

The second experiment (`pausingCallElsewhere.experiment.test.ts`) doesn't settle this. It compiles both files as fixtures in one folder and loads both through `loadCompiledModule`. It shows that the node can live in another file. It doesn't show how the handler would find the real stdlib file.

Test 2 raises a related question: does a top-level `callback(...)` in the offering file fire when the stdlib module runs the node? The plan leaves the answer to the build ("If it does not, the compiler adds the node…").

**Recommendation:** decide now, and use the compiler-added node. The compiler emits a node such as `__callOffered(tool, args)` into any file that has `public node tools`. Names that start with `__` already belong to the compiler (`docs/dev/language/reserved-names.md`). The handler then runs it with `program.runNode("__callOffered", …)` and resumes it through the program's own `respondToInterrupts`. That answers both questions by construction: there is no second module to find, and the program's own callbacks apply. It costs one codegen change. If you keep the stdlib node, the plan needs a step that says exactly how the handler gets that module's two functions, and a test that runs against the real `stdlib/connect.js` instead of a fixture.

### 2. The handler can't tell that the caller gave up

The plan says that if the caller has stopped waiting, `respondToInterrupts` runs nothing. But the handler has no way to learn this. `AgentRequest` (`agentHandler.ts:48-58`) has no signal, and `agentServer.ts` doesn't watch for the request closing. An app that calls `createAgentHandler` runs its own listener, so it would also have to pass the close event in.

The plan needs these pieces:

- `AgentRequest` gets a `signal?: AbortSignal`.
- `agentServer.ts` aborts that signal when the caller's connection closes.
- The dev doc and the guide page tell an app with its own listener to pass the signal in.
- When the signal fires, the handler drops the waiting call. A later `respondToInterrupts` then finds nothing and says so (test 6).

**Something to check on the calling side.** `connect.ts` fetches through `run.ctx.host.network.fetch`, which on Node is the built-in `fetch`. As far as I know, Node's built-in `fetch` gives up after 300 seconds if no response headers arrive, and `CALL_LIMIT_MS` doesn't change that. If so, a caller stops waiting after five minutes, not ten. Today that rarely matters, because a call finishes quickly. With this plan it matters a lot, because a person on an iPad often takes more than five minutes to answer. The way to confirm this is to run one call against a server that holds its reply for six minutes. If it's true, the fix belongs on the calling side: give the call's request a header timeout that matches `CALL_LIMIT_MS`. Either way, the plan should state the limit a caller actually gets.

## Gaps the plan should settle

### 3. How `respondToInterrupts` finds the waiting call

The plan doesn't say what the handler keeps while a call waits, or how a response is matched to it. I suggest stating it like this:

- The handler keeps an object keyed by the first interrupt's `interruptId`. Each entry holds the waiting request's resolve function, the caller, the interrupts with their checkpoints, and the request's signal.
- `respondToInterrupts(interrupts, responses)` uses the host's array only to find the entry. It resumes from the checkpoints the handler stored, not from the copy the host passed back. The host is trusted, so this isn't a security fix. It means the handler never resumes a checkpoint it didn't produce.
- The entry is removed before the resume starts. So a second answer to the same interrupts runs nothing, for example when someone taps "approve" twice on the iPad. Add that case to test 6.

### 4. The policy must still apply after a resume

This is the part of the plan that touches handler safety. The handlers listed in `CLAUDE.md`'s "Handlers are safety infrastructure" aren't saved in a checkpoint. A resume only gets the serving policy back if `invocation: { policy }` is passed again (`interrupts-from-typescript.md`, "Pausing a run from outside"). The plan says "resumes the run under the same policy", but no test checks it. Test 4 covers only the first part of a run.

Add a test: a tool raises `app::first` and then `app::second`. The policy has no rule for `app::first` and has a reject rule for `app::second`. The owner approves `app::first`. The tool must then fail with "The call was not approved.", and the callback must not be called a second time. Add the same case with the program's own `handle` block around the second raise.

### 5. Drop the case of an interrupt in the `tools` node

The `tools` node runs for List, Describe, and Call. If it can pause and ask the owner, then:

- a List that only reads the tool menu would show the owner a card;
- a Call would pause twice in a row, once in `tools` and once in the tool, and the plan doesn't say how the handler continues from the first pause to the call.

The `tools` node exists to pick tools from the caller's name. It has no clear reason to ask a person. **Recommendation:** keep today's behavior for `tools` (log the effect, drop the checkpoint, reply that the list couldn't be read), and add it to "What is left out". That also makes the callback's `tool` field simpler (finding 7).

### 6. Chat while it waits

The plan names the `chat` node but doesn't say what happens to two rules in `agentChat.ts`:

- **One Chat at a time on a connection.** While a chat turn waits for the owner, does the connection keep its lock? If it does, the caller's next Chat gets a 409 for up to ten minutes. That's probably right, because the turn hasn't finished. The plan should say so, and the guide page should too.
- **A turn is saved only when it finished.** After the resume finishes, the conversation has to be saved from the resumed result's `messages`, the way `firstThreadMessages` reads it today. If the turn is rejected or the caller gave up, the saved conversation stays as it was.

Add a test that approves a chat turn and checks that the next Chat sees that turn in its history.

## Smaller points

### 7. `tool: "tools" | "chat"` mixes node names with tool names

`checkOffered` refuses a function named `chat`, but not one named `tools`. A program can offer a tool called `tools`, and the host then can't tell the two cases apart. If finding 5 is taken, only chat is left. I suggest `{ caller, tool: string | null, chat: boolean, interrupts }`, or a `node` field next to `tool`.

### 8. With no callback, show that a rejection on resume reaches the tool the way today's does

Today, with no one to ask, `cannotPause` rejects at the raise (`renderVerdict`, `interrupts.ts:588-593`). The dev doc says that the tool's code can carry on past that rejection. Under the plan, the run stops and is resumed with a rejection instead. These two paths should give the tool the same failure. Test 7 checks only the reply text. Add a tool that catches the rejection and returns a value of its own, and check that it returns the same thing before and after this change.

### 9. `--interactive` needs one more test and two sentences

- When two callers wait at once, prompts must not overlap. Say which lock or queue keeps them apart (`docs/dev/runtime/lock.md` covers the run's own lock, but this is a lock across runs).
- Say what happens when a caller gives up while its prompt is on screen. The prompt should be withdrawn, or the answer ignored and reported as such.
- Test 8 checks only that the flag is refused when there's no terminal. Add a test that answers one prompt from scripted input and checks that the caller gets the tool's value.

### 10. Name every file the deletion touches

The `askOwner` experiment reaches further than the plan's list. `grep -rln "askOwner\|OwnerQuestion\|OwnerAnswer\|UnsettledInterrupt\|OWNER_DECLINED" lib` finds:

- `lib/runtime/interrupts.ts` (`askOwnerAbout`, and its call at line 746)
- `lib/runtime/invocationOptions.ts` (`askOwner`, `OwnerAnswer`, `UnsettledInterrupt`)
- `lib/runtime/state/context.ts`
- `lib/serve/agent/agentHandler.ts` (`AgentHandlerConfig.askOwner`, `OwnerQuestion`, `OWNER_DECLINED`, and the `declined` bookkeeping in `call`)
- `lib/serve/agent/createAgentHandler.ts` (`AgentHandlerOptions.askOwner`, and the re-export of `OwnerQuestion`)
- `lib/serve/agent/agentTestHelpers.ts`
- `lib/serve/agent/agentOwner.integration.test.ts`

Also check `lib/serve/public.ts` for a re-export.

### 11. The dev doc has more to rewrite than one new section

These parts of `docs/dev/hosting/agent-connections.md` become wrong:

- "Interrupts": the third bullet, "An interrupt nobody answers is rejected".
- "A function run from outside a node rejects what nobody answered": it lists "this server" among the hosts.
- "The `tools` node can pause": this stays only if finding 5 is taken.
- "Chat": "A `chat` node that pauses on an interrupt nobody answered… leaves the conversation as it was".
- The table in "What a caller is sent": its second row.

### 12. The plan is short on code

The order-of-work steps don't show the types that change: `AgentRequest` with its signal, the stored waiting entry, the new return type of `createAgentHandler`, and the callback's argument. They also don't say which test file each step's tests go in. Sketch those types in the plan, so the owner reviews the API before it's built.

### 13. The guide page

The section is good. One addition: part 4 should say plainly that the caller waits on an open request, and say how long that really is (see finding 2). A reader building something like BMO's iPad card needs to know that an answer given after that limit does nothing.

## Summary of what to change in the plan

1. Choose how the node is reached. I recommend a compiler-added `__callOffered`, and with it, drop test 2's fallback.
2. Add the request signal, and find out the real limit on how long a caller waits.
3. Describe the waiting-call entry, resume from the stored checkpoints, and handle a double answer.
4. Add the test that the policy applies after a resume.
5. Leave an interrupt in the `tools` node as it is today.
6. Say what happens to the chat lock and the saved conversation, and test it.
7. Then the smaller points: the callback's fields, the rejection-equivalence test, the `--interactive` lock and its test, the full list of deleted files, the dev doc sections, and type sketches.
