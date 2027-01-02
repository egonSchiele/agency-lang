# Subprocess IPC — How agents run agents

## Overview

Agency agents can compile and execute Agency code at runtime in a subprocess. The parent process's handler chain extends across the process boundary, so a parent handler that rejects file deletions rejects them in the subprocess too, even if the subprocess has its own handler that approves. When NO handler resolves an interrupt, the subprocess **pauses itself**. It checkpoints its state and exits, and its interrupts surface to the user exactly like in-process interrupts. `respondToInterrupts` then resumes it in a fresh process from exactly where it left off.

The user-facing API is two functions in `std::agency`:
- `compile(source, dir)` — compile Agency source code, returns a `Result` carrying a `CompiledProgram`
- `run(compiled, node, args, ...)` — execute a compiled program in a subprocess, returns a `Result`. The remaining parameters are the per-run limits: `wallClock`, `memory`, `ipcPayload`, `stdout`, `logFile`, `cwd`, `maxDepth`, `maxCost`.

`runFile`, `runCode`, `test`, and `testFile` in the same module are wrappers over the same machinery.

A process that outlives its caller is a different thing: `spawn` in the same module, which starts a new root with no channel to the caller. See `docs/dev/runtime/spawn.md`.

## Architecture

```
Parent process                          Child process
┌──────────────────────┐               ┌───────────────────────────┐
│ Agency code calls    │               │ subprocess-bootstrap       │
│ run(compiled, opts)  │               │ receives run/resume msg    │
│         │            │    fork()     │ imports compiled .js       │
│  _run (runBatch      ├──────────────►│ calls node fn / resumes    │
│   adopter, 1 child)  │               │           │                │
│         │◄───────────┼─ interrupt ───┤ interruptWithHandlers:     │
│  gatherChainOutcome  │               │  local chain, then consult │
│  (parent's chain)    │               │  parent, MERGE, decide     │
│         ├────────────┼─ outcome ────►│           │                │
│         │            │               │ approve/reject → continue  │
│         │            │               │ propagate → CHECKPOINT     │
│         │◄───────────┼─ interrupted ─┤  + exit (pause)            │
│  save opaque payload │               │                            │
│  surface Interrupt[] │               │ …or on completion:         │
│         │◄───────────┼─ result ──────┤ sends result, exits        │
└──────────────────────┘               └───────────────────────────┘

user → respondToInterrupts(interrupts, responses)
  parent replays → _run finds payload + responses → forks fresh child
  with a resume instruction → child restores checkpoint and continues
```

Communication uses Node's built-in IPC channel (`child_process.fork()`). Stdout/stderr flow through normally for `print()` output.

## Key files

| File | Role |
|------|------|
| `lib/runtime/ipc.ts` | IPC types, `sendInterruptToParent()`, `_run()` (runBatch adopter), `runSubprocessSession()`, `ChildSession` and `handleChildSessionMessage()`, resume payload accessors, debug logger |
| `lib/runtime/childStart.ts` | `childStart()` and `startableProgram()`: what a child starts with, and whether it may start |
| `lib/runtime/runParent.ts` | `parentOf()`: where a run sends its interrupts, callbacks and spend |
| `lib/runtime/subprocess-bootstrap.ts` | Entry point forked by `_run()`. Handles `run` and `resume` instructions, sends `result`/`interrupted`/`error` back. |
| `lib/runtime/interrupts.ts` | `interruptWithHandlers()` (child-side merge + verdict), `gatherChainOutcome()` (parent-side reporting; recurses when nested), `mergeChainOutcomes()` |
| `lib/runtime/subprocessRunInfo.ts` | Per-process identity seeded by the bootstrap: inherited runId, session id, parent span id |
| `lib/stdlib/agency.ts` | `_compile()` — runs the sandboxed compilation pipeline, returns `{ moduleId, code, modules?, entryPath? }` |
| `stdlib/agency.agency` | User-facing `compile()` and `run()` functions |
| `lib/templates/backends/typescriptGenerator/imports.mustache` | `_run` AgencyFunction wrapping |

## The distributed handler chain

There is ONE logical handler chain spanning both processes: child handlers are the inner segment, parent handlers the outer segment. **The parent reports; the child decides.**

1. The child runs its local chain. A local **reject is final** — fail-fast, the parent is never consulted (a parent cannot un-reject in a single process either).
2. Otherwise the child sends the interrupt to the parent (`{ type: "interrupt" }`, message id = the child's interrupt-level id, preserved verbatim). The parent runs its own chain via `gatherChainOutcome()` and replies with its **chain outcome** — `HandlerChainOutcome`: `rejected(value) | approved(value) | propagated | noResponse` — never a verdict.
3. The child merges (`mergeChainOutcomes`, single-process precedence: reject > propagate > approve > noResponse; on double-approve the outer value wins) and renders the verdict locally.

| Child chain | Parent chain | Combined outcome |
|---|---|---|
| reject      | (never consulted) | reject |
| any         | reject       | reject |
| propagate   | approve / noResponse | propagate to user |
| any         | propagate    | propagate to user |
| approve     | noResponse   | approve |
| noResponse  | approve      | approve |
| noResponse  | noResponse   | propagate to user |

### A parent that sends on what it has no answer for

The row "approve | noResponse → approve" treats the child as part of the program. That is wrong for a parent that runs code it does not trust: with a silent parent, the child's `with approve` is the only vote. A host that gives the run a policy (`makeRunPolicyHandler`) is silent about everything no rule matches, so it has this hole. `cliPolicyHandler` does not: it answers every interrupt.

`sandbox.unansweredChildInterrupts` lets the parent choose. The values are the handler words: the parent behaves as if its chain ended with one more handler, for a child process's interrupts only.

| Value | The parent replies | The row becomes |
|---|---|---|
| `"pass"` (default) | noResponse | approve \| noResponse → approve |
| `"propagate"` | propagated | approve \| no answer → propagate to user |

- **Where.** `replyToChild` in `lib/runtime/childReply.ts` is the one place that decides what a child is told. It runs two steps in a fixed order: `outcomeForChildProcess` turns "no response" into "propagated", then `outcomeForRunThatCannotPause` turns what is still unsettled into a rejection for a run that cannot pause. `mergeChainOutcomes` is unchanged.
- **Only a child process.** A session with no `source`. Another agent keeps its outcome. The session decides, never the interrupt's `from`: a child process that passes on another agent's interrupt is still a child process.
- **The parent's own value.** It is read in the parent's process when it answers. A child cannot change it, and `parentConfigOverrides` does not hand it down. A served request's `config` cannot set it (`selectContextOverride`).
- **Two ways to set it.** `agency.json` bakes it into the compiled program. A run's `hostConfig` sets it for one run and wins. A value in `agency.json` is in every compiled module, so setting it changes each module's code fingerprint (`checkpoint-code-fingerprints.md`): a host with saved checkpoints uses `hostConfig`.
- **A resume does not remember `hostConfig`, but it does remember this setting.** A host should still pass it on every resume, merged into any `hostConfig` it already passes. One that forgets is covered by the checkpoint, below (`tests/agency-js/child-approvals-host-config`, "forgottenOnResume").
- **Nested children.** The root replies "propagated" to the middle process, and propagate wins the middle's merge. So a middle process cannot approve for a grandchild.
- **Top-level code of a child.** It cannot pause. When a parent took part and the raise is still unsettled, `renderVerdict` rejects it with `topLevelOfChildRefusal`, which names the setting. Before, it failed in `Checkpoint.fromStateStack` with advice to write `with approve`, which the author already had.
- **The standard library's approvals in a child stop counting too.** The parent cannot tell them from the program's, and never believes what a child says about itself (`sourceOfChildInterrupt`). `recommended` has rules for two common ones: a GET to a public https address, and leaving the shell sandbox. It has none for the variables the data connectors read for themselves, so in a child those reads are the person's to decide (`docs/dev/agents/approval-policies.md`).
- **`test()` and `testFile()` give no approval under `"propagate"`.** A case's scripted answers come from a handler `test()` wraps around `run` in `stdlib/agency.agency`. That handler runs in the parent, so a scripted `approve` would be a parent approval, and code that can call `testFile` could approve its own actions through a test file it wrote. So under `"propagate"` a scripted `approve` is counted against the case's list and returns `pass()` (`_sendsOnChildInterrupts`): the interrupt goes to the caller's own handlers and policy, and then to the person. A scripted `reject` still rejects. Under `"pass"` nothing changes. Test: `scriptedApprove` in `tests/agency-js/child-approvals`.
- **A resume keeps the setting.** A checkpoint of a run that had `"propagate"` carries `sendsOnChildInterrupts: true`, and `restoreState` turns the setting on from it (`adoptSendsOnChildInterrupts`). So a resume whose caller forgot to pass `hostConfig` again still sends on. A resume can turn the setting on and never off. A checkpoint of a `"pass"` run keeps the bytes it had.

Tests: `tests/agency-js/child-approvals` (the setting baked in) and `tests/agency-js/child-approvals-host-config` (set per run, and a resume).

The parent ALWAYS replies explicitly; the child never infers from silence. When the parent process is itself a subprocess, `gatherChainOutcome` recurses upward and replies with the merged outcome of everything above — this is what makes nesting compose.

## Pause and resume

When the merged verdict is propagate (or total silence), `interruptWithHandlers` returns `Interrupt[]` through the child's **normal propagate path**: the interrupt bubbles through the child's own `runBatch` sites (concurrent siblings settle first — approved branches complete and cache results, other propagated siblings batch in), one shared child checkpoint is stamped, and `runNode` returns the batch. The bootstrap converts it into a terminal message:

```
{ type: "interrupted", interrupts: SerializedInterrupt[], checkpoint, subprocessSessionId }
```

and exits 0. **The child process is gone while the user thinks** — no live resources, no locks (released at settle), no timers.

On the parent side, `_run` — a `runBatch` adopter with a single child (`subprocess_0`) — stores an opaque resume payload in a frame local (`saveSubprocessPayload`): `{ childCheckpoint, interrupts, node, subprocessSessionId }`. The child checkpoint is OPAQUE — its frames belong to another process and are never spliced into the parent's `State.toJSON` composition or replay. `_run` then returns the rehydrated interrupts (checkpoints stripped); `runBatch` stamps the parent-side shared checkpoint on them and they bubble to the user, batching with any parent-side siblings if `run()` was inside a fork.

**Resume:** `respondToInterrupts` replays the parent; `_run` re-runs, finds the payload plus a response for every pending interrupt id (`collectSubprocessResponses` — order-preserving, ids are the routing keys), and forks a fresh child with a `resume` instruction. The bootstrap re-attaches the shared checkpoint to each interrupt and calls the compiled module's own `respondToInterrupts` export — the exact machinery in-process resumes use. Replay re-registers handlers on BOTH sides before any interrupt site resolves (handlers are safety infrastructure; covered by `pause-then-child-handler` and `pause-then-parent-handler` tests). A resumed child that pauses again re-enters the same cycle (multi-cycle). A rejection response is not an abort: the interrupt site returns the failure into the child's code, which continues.

**Durability:** the parent checkpoint is fully self-contained. The compiled value carries its own code: `{ moduleId, code, modules?, entryPath? }`, where `modules` and `entryPath` carry the rest of a multi-file closure. The Agency-level `CompiledProgram` type declares only `moduleId`, so a hand-built value typechecks and `materializeCompiledScript` fails it with a pointed message. `compile()` does not touch disk. `_run` materializes the script into a run folder under `<agency home>/tmp/` at every fork and deletes it at every settle. The surfaced `Interrupt[]` survives a JSON round-trip and resumes in a fresh process after wiping that folder (see `tests/agency-js/subprocess-durable-resume`).

## Message protocol

**Subprocess → Parent:**
```typescript
{ type: "interrupt", interruptId, interrupt: { effect, message, data, origin } }
{ type: "result", value: { data, messages, tokens } }
{ type: "interrupted", interrupts: SerializedInterrupt[], checkpoint, subprocessSessionId }
{ type: "error", error: string }
{ type: "lockAcquire" | "lockRelease", ... }
{ type: "hostCall", requestId, name, args }   // see "Host functions"
{ type: "hostCancel", requestId }
{ type: "invocationUsage", cost?, tokens?, entry?, provider?, unpricedCallCount?, attributionLost? }
                                 // fire-and-forget, one per paid call
{ type: "invocationUsageIncomplete" } // usage from here down is a lower bound
{ type: "callback", name, data } // fire-and-forget, one per lifecycle event (see Callback forwarding)
```

**Parent → Subprocess:**
```typescript
{ type: "run", scriptPath, node, args, input?, ipcPayload?, configOverrides?, runId?, subprocessSessionId?, spanContext?, depth?, maxDepth?, inToolCall? }
{ type: "resume", scriptPath, node, checkpoint, interrupts, responses, ipcPayload?, configOverrides?, runId?, subprocessSessionId?, spanContext?, depth?, maxDepth?, inToolCall? }
{ type: "decision", interruptId, outcome: HandlerChainOutcome }
{ type: "lockGranted", ... }
{ type: "hostResult", requestId, value?, error? }
{ type: "shutdown" }             // exit now; see "Stopping a child"
```

`input` rides only on eval runs. It is delivered as the node's single
positional argument, because the sender does not know the agent's
parameter names (`resolveNodeCallArgs`). `depth` and `maxDepth` carry
the nesting cap down the tree.

`interruptId` on the wire IS the child's interrupt-level id, end-to-end: it keys the decision reply, both processes' statelog events, and the user's resume response.

## Statelog identity

- The child is told **whether the parent is under a policy** (`underPolicy`, from `isUnderPolicy` in `lib/runtime/underPolicy.ts`), because the parent's handlers answer its questions too. A grandchild gets the answer through the child.
- The child is told **whether it was started from inside a tool call** (`inToolCall`, from `RuntimeContext.hasToolContext`), so that a decorator in it reads the right `call.inToolCall`. A grandchild gets the answer through the child. The tool call itself stays in the parent: the child has no `toolInvocationStack`.
- The child **inherits the parent's runId** (`subprocessRunInfo.ts`, seeded by the bootstrap before the module import; `runNode` uses it instead of minting). One trace spans both processes and all pause/resume segments — matching the in-process convention that runIds persist across resumes.
- The parent wraps each subprocess segment in a `subprocessRun` span and passes its id as `spanContext`; the child's statelog client adopts it as an external root (`adoptExternalParentSpan`), so child spans nest under the parent's span tree.
- `subprocessSessionId` (minted at first fork, echoed through the `interrupted` payload, reused on resume) correlates all segments of one logical child run and distinguishes concurrent subprocesses. It is a protocol/payload-level correlator, not a per-event wire field — statelog-level correlation rides on the shared runId + span nesting.
- Concurrent parent-side handler chains run inside `runInBranchContext` so their `handlerChain` spans don't interleave.

## How compiled code gets executed in the subprocess

1. `_compile()` runs the Agency compilation pipeline and returns `{ moduleId, code, modules?, entryPath? }`, with no disk writes. The `modules` and `entryPath` fields carry the rest of a multi-file closure, so resume can re-materialize a multi-file program.
2. `_run()` writes the code under the Agency home, in `<agency home>/tmp/run-<nanoid>/program/` (see "Where the compiled program is written" below). It then forks `subprocess-bootstrap.js` with `AGENCY_IPC=1` and sends the `run` (or `resume`) instruction. `materializeCompiledScript` re-checks containment for every path it writes, and `cleanupTempDir` deletes only a run folder.
3. The bootstrap imports the compiled script, runs the node (or resumes via the module's `respondToInterrupts`), and reports the terminal outcome.
4. `_run()` deletes the temp dir when the session settles — including the interrupted settle; resume re-materializes from `CompiledProgram.code`.

### Where the compiled program is written

```
<agency home>/tmp/                          private to the user (0700)
  run-<nanoid>/
    package.json                            { "type": "module" }
    node_modules/agency-lang  ->  the agency-lang package this process runs from
    program/<moduleId>.js                   the compiled program, and its modules
```

- **Not in the package's own folder.** It used to be `<package root>/.agency-tmp/`. An install cannot always write there: a global install owned by root, a read-only image, or a signed Mac app that carries agency-lang inside it, where a write also breaks the app's signature. The Agency home (`agencyHomeDir`, `~/.agency` or `AGENCY_HOME`) is always the user's.
- **The link is how imports resolve.** A compiled program imports only `agency-lang/...` (the runtime and the stdlib modules it uses) and, for a trusted module, a file by absolute path. Node looks up from `program/` for `node_modules/agency-lang` and finds the link. Node follows a link to the real file, so the child loads the same runtime files its bootstrap did, and the package's own dependencies resolve from the package.
- **One link per run folder, not one for the home.** Two installs of agency-lang can share a home, such as an app with its own copy and a global install. Each run links to the install that started it.
- **The link is beside `program/`, not inside it.** Every path a compiled value names is kept inside `program/`, so a hand-built value cannot write through the link into the package.
- **The `package.json` says the program is an ES module.** The program used to sit under agency-lang's own `package.json`, which says so. Under the Agency home, Node takes the nearest `package.json` above the program. With none it guesses from the syntax. With a `~/package.json` that has no `"type"` it warns on every start and parses the file twice. With one that says `"commonjs"`, or with `AGENCY_HOME` inside a CommonJS project, the program fails to load. The run folder's own file settles it.
- **The folder is checked as private on every use** (`openRunTempRoot`, through `host.files.privateDir`, as every other folder under the Agency home is made). The child runs code from it, so a folder another user can write is refused, with an error that names `AGENCY_HOME`.
- **`cleanupTempDir` deletes only a direct child of the temp root whose name starts with `run-`.** It removes the link by itself first, so the recursive delete never meets it, whatever a platform's `rmSync` does with a link or a Windows junction. If the link cannot be removed, nothing else is deleted.
- **`materializeCompiledScript` is told which package to link to** (`RunPlace.packageRoot`). `invokeSubprocess` passes the real one. Tests pass a throwaway folder: under vitest the real one works out to `packages/`, the folder of every package in the checkout, and no test should hold a link to that.
- A run folder is left behind only when the process dies between the write and the settle. Nothing sweeps them yet.

Other code still uses `.agency-tmp/` in the project (`lib/utils/agencyTempDir.ts`: the type checker, splices, evals). That folder is the project's and is writable, so it is unchanged.

### Import restrictions

`compile()` compiles through the closure validator (`lib/compiler/closureValidator.ts`), which enforces a pure-Agency closure. Imports may name `std::` modules and `.agency` files inside `dir`, the confinement boundary the caller passes. An empty `dir`, the default, means no local import can resolve. TypeScript and JavaScript files, Node builtins, `pkg::` packages, symlinks, and compile-time splices are all refused anywhere in the import closure. Splices are refused before anything could expand them, because a splice generator executes in the compiling process.

The one exception is a trusted module, which `std::workflow` alone compiles against. Its import is emitted as a `file:` URL of the host's compiled file, and the compiled program lists those files' paths in `trustedModules`. See `docs/dev/runtime/trusted-modules.md`.

## Host functions

A program declares a function its host provides with `expected def` (`docs/dev/language/expected-functions.md`). A child process has a default host with no functions, so it reaches its parent's.

```ts
// tool.agency, run in a child
expected def openUrl(url: string): Result<string> raises <app::open>
```

- **The parent tells the child what it provides.** `providedHostFunctions` in `lib/runtime/hostFunctions.ts` lists each function's name and interrupt. `invokeSubprocess` puts the list on the instruction's identity, beside `underPolicy`, so it is rebuilt for every `run` and `resume`. The bootstrap seeds it into `SubprocessRunInfo`.
- **The child looks a name up the same way as the root.** `providerOf` returns the host's own function, or one built from the parent's list whose `run` calls `sendHostCallToParent`. Nothing else in the child knows which process it is in: the interrupt, the call, and the check before the run are the code the root runs.
- **The interrupt is raised in the child.** It is an ordinary interrupt, so it reaches the parent's handlers and policy as every child interrupt does, and a child nobody answers checkpoints and exits. That includes the row "approve | noResponse → approve" above: a child's own `with approve` gets the call made when the parent is silent, unless the parent sets `sandbox.unansweredChildInterrupts` to `"propagate"`.
- **The call is `hostCall`, answered by `hostResult`.** `answerHostMessage` in `lib/runtime/childHostCalls.ts` runs the function through `callForChild` and replies with the value or the error text. The request id pairs them, as it does for `lockAcquire` and `lockGranted`.
- **A grandchild's call relays with no extra code.** The middle process answers `hostCall` through `providerOf`, which finds the function in its own parent's list and asks upward.
- **The parent owns the call's signal.** It aborts a call when the child sends `hostCancel`, which the child does when its own run is cancelled mid-call. `settle` in `lib/runtime/ipc.ts` calls `abortHostCalls` for the session, which covers a kill, a limit, and an exit.
- **The parent does not check the approval again.** It trusts that the child's runtime raised it. Sandboxed Agency code cannot send `hostCall` itself: the only way to it is a call the compiler wrote.
- **Only a child process is answered.** The `hostCall` case is in the child-process message handler. A connected agent's messages go through the shared child session code, which has no such case.
- **`spawn` passes nothing.** A spawned process outlives the run that started it.

`tests/agency-js/expected-function-child` covers a pause and resume, a policy rule of the parent's, a grandchild, a tool that needs a function the host lacks, `learn`, a child that approves its own call with the setting above on and off, and a child killed during a call.

## What a child inherits

A child's program is compiled in the sandbox with no `agency.json`, so its header bakes the built-in model and provider (`gpt-6-luna` through `openai-responses`). The parent fixes that by sending its own settings in the `configOverrides` of the `run` and `resume` instructions. `_runFor` in `lib/runtime/ipc.ts` builds them in three steps:

1. `parentConfigOverrides` turns the parent's settings into a config, and `withParentConfig` puts the caller's explicit overrides over it, key by key. `run(logFile:)` is such an override, so it still wins. The model and its provider are the one exception to key by key: an override that names `client.defaultModel` without `client.defaultProvider` drops the parent's provider, the rule `applyCliFlags` applies to a bare `--model`, so the child does not run the override's model on the parent's provider.
2. `withParentProviderModules` adds the parent's provider modules, with each path made absolute so it resolves under any `run(cwd:)`.
3. `withParentStatelog` adds the parent's effective statelog sink.

The child applies the result through the one runtime merge, `applyRuntimeConfigOverridesToContextArgs` in `lib/runtime/configOverrides.ts`, in its `RuntimeContext` constructor.

The settings come from the parent context's own fields, not from a copy of its `agency.json`. Those fields hold the baked config with the environment, IPC, and per-invocation overrides already merged in. Two things follow:

- A grandchild gets the root's values through a child that was itself compiled in the sandbox, because the child's fields hold what it was sent (`grandchildUsesParentModel`).
- A served invocation that tightened `maxCallDepth` passes the tightened value on, because `createExecutionContext` applied the invocation's override to the field.

What is sent:

- the smoltalk defaults: the model, the provider, the API keys and base URLs the parent has a value for, `client.logLevel`, and the OpenRouter preferences;
- the two tool caps, `client.maxToolResultChars` and `client.maxToolSchemaChars`;
- `maxCallDepth`, `failurePropagation`, and `checkpoints.maxRestores`.

The calling branch's `setLlmOptions` defaults go over these, in the order `runPrompt` uses: `_runFor` lays `stack.other.llmDefaults` over the parent's settings with `withBranchDefaults` (`lib/runtime/parentSettings.ts`). Only the fields a config has a place for are carried, which are `model`, `provider`, `baseUrl`, `openRouter` and `maxToolResultChars`. A default such as `temperature` or `maxTokens` stays in the parent.

What is not sent, and why:

- `log` and `client.providerModules` have their own helpers, which make their paths absolute.
- A trace file belongs to one process.
- The parent's `budget` already counts a child's spend, and `run(maxCost:)` caps one child.
- `maxToolCallRounds` is baked into each `llm()` call site by the code generator. A child uses `10`, or whatever `setLlmOptions({ maxToolCallRounds })` sets in its own source.
- The top-level `logLevel`, for the runtime's own loggers, and `verbose` are debugging settings for one process. `client.logLevel`, smoltalk's, is a different setting, and it is sent.
- A client set from TypeScript with `setLLMClient` is an object in the parent's process, so it cannot be sent.

The message carries the API keys the parent read from its environment as well as the ones its config names. The child already has the parent's whole environment (`buildForkOptions`), so it learns nothing new. A contained child gets neither (see "A child in the host's sandbox"). An empty key slot is left out, so a parent whose environment lacks a key never blanks one the child reads itself. The message is not logged.

The model and provider follow `defaultRoute` in `lib/config/config.ts`, the rule the code generator uses: a model named without a provider has no provider, so smoltalk picks one from the model name. A parent that names `gemini-3.8-flash` with no provider sends the model alone, and the child's merge clears its baked `openai-responses`. This is the compile-time rule. The rule for a single `llm(model:)` call is `modelProviderOverride` in `lib/runtime/llmConfig.ts`, and it is different.

The overrides are rebuilt for every `run` and `resume` instruction and never checkpointed, so a resumed child gets them again from the instruction.

The trusted-modules list does not ride in `configOverrides`. It rides on the instruction's identity, beside `maxDepth`, and the bootstrap seeds it into `SubprocessRunInfo`. A child gets its parent's whole list when every file its program is marked as loading sits under a trusted compiled directory, and an empty list otherwise. See `docs/dev/runtime/trusted-modules.md`.

### The host's limits, and `redact()` marks

A child builds a host of its own, so the parent sends what its own host allows. These ride on the instruction's identity (`SubprocessIdentity`), are rebuilt from the parent for every `run` and `resume`, and are never read from a checkpoint.

- **Capabilities.** On a parent built with `nodeHost({ capabilities: [...] })`, a child has the same list. A program refused `llm` can't start a child that calls a model. `run` itself needs `fileRead`, `fileWrite` and `subprocess`, so a child always has those three, and can start, log and report back.
- **The shell sandbox.** A command a child runs with `exec` or `bash` goes in the parent's sandbox. The child doesn't check again that this computer can apply it, since a "no" for a passing reason would run the commands outside it. `onSandboxBlocked` is a function in the parent and is not called for a child's commands, unless the child itself is in the sandbox (below).
- **`redact()` marks on the arguments.** The parent finds the marked parts of the arguments (`argRedactions` in `lib/runtime/childRedactions.ts`), and the child marks its copies again before it logs anything. Marks a child makes are not sent back to the parent.

The bootstrap hands the first two to `limitDefaultHost` (`lib/host/node/default.node.ts`) before it imports the program. Every default host the process builds from then on is held to them. It has to come before the import: a compiled module builds its host as it loads and passes it to `RuntimeContext`, so a limit applied where `RuntimeContext` falls back to a default host would never run in a child.

**Not sent: a `network` part of the host's own.** `nodeHost({ network })` takes a function, which can't go to another process. A child uses the plain `fetch`, so a limit written in that function doesn't hold for it. Leaving `network` out of the parent's `capabilities` does.

### Holding a child's model calls

`llm()` raises nothing, so a child can send what it was given to a server of its author's: `llm(text, baseUrl: { openRouter: "https://…" })`. A parent that runs code it does not trust sets `sandbox.restrictChildModelCalls`. It is off by default. With it on, a child's model call fails before anything is sent when it:

- names a `baseUrl` that isn't one of the parent's;
- names an `apiKey` that isn't one of the parent's, since the text would land in someone else's account;
- sets smoltalk's `statelog` option, which posts every request to a host when `STATELOG_SMOLTALK_API_KEY` is set;
- has an attachment that names a path or an address. Code reads the file with `readBinary`, which asks, and attaches the result.

The check is `restrictModelCalls` in `lib/runtime/childModelCalls.ts`. It wraps the client that `ctx.llmClient` returns, so it covers `llm`, `embed`, `generateImage`, `transcribe`, `speak`, decision calls, and a client set with `setLLMClient`. `attachToReply` reads a path before any model call, so it checks for itself. `file()`, `image()`, `embed(baseUrl:)` and `generateImage(baseUrl:)` refuse before they ask, so nobody approves a call that then fails.

`setEnv` fails in a held child, for every name and before it asks. The check compares a call's `baseUrl` and `apiKey` with the environment, so a child that could change a variable could allow its own server. The provider libraries also read variables that never pass through a call's settings, such as `OPENAI_BASE_URL`, and a list of those would go out of date.

The parent sends its servers and keys on the instruction's identity (`modelCalls`), rebuilt for every `run` and `resume`. A held child hands on the limits it was given, and not its own settings, so a grandchild never has more. The checkpoint of the parent carries the setting, as it does for `unansweredChildInterrupts`, so a resume can turn it on and never off.

It limits where a call goes, not what the provider does with it. A provider's own tools still run: `hostedTools`, or a remote MCP server named in `rawAttributes`, can contact other servers from the provider's side.

Two other ways to start a process are different. A background job runs one shell command, in the sandbox its record carries, so there are no capabilities to pass on. `spawn` starts a program that shares nothing with its caller, like a command typed in a terminal, and none of these limits reaches it.

## A child in the host's sandbox

The limits above hold what Agency's own code does in a child. They don't hold the operating system: nothing stops a child process that is not bound by Agency from reading a file. A host that runs code it doesn't trust sets `sandbox.containChildren`, and the whole child process starts in the host's sandbox (`docs/dev/runtime/host.md`, "The shell sandbox"). It is off by default.

```ts
const host = nodeHost({ sandbox, onSandboxBlocked });
const hostConfig = { sandbox: { containChildren: true } };
await main({ host, hostConfig });
```

With the setting off, a child starts as it always did, whether or not the host has a sandbox.

**One function decides everything the child starts with.** `childStart` in `lib/runtime/childStart.ts` returns the command, the environment, the settings, the part of the identity that says what it is held to, and where its log lines go. It has one branch for a plain child and one for a contained one. Add anything new a child is started with there, or a contained child will get it from somewhere that didn't ask whether it may.

**One function decides whether it may start.** `startableProgram`, in the same file, checks the program's signature, that the host has a sandbox, and that this run trusts every trusted file the program loads. `run` asks it before it raises `std::run`, so nobody is asked about a program that can't start, and `_runFor` asks it again right before the start, since the run may have paused in between and been resumed on another host. There is no fallback: without a sandbox, the program doesn't start.

**What the child may touch** is the host's sandbox with a few changes (`childSandbox` in `lib/host/node/childSandbox.ts`):

- It may also read what Node and Agency need to start: Node, the system libraries, the agency-lang package and its `node_modules`, the child's own compiled program, and the compiled folders of the trusted modules it loads. It may also read and write a folder of its own (below). Nothing else is added to what it may write.
- It can never write Agency's home, any trusted module's folder, the agency-lang package, or a `node_modules` folder above that package, even inside a writable folder. The host runs code from all of them, so a child that changed one would run code outside the sandbox. This means a child can't run `npm install` in a project that has agency-lang in its `node_modules`. The folders above them can't be renamed, which would swap one for another.
- It can't read the folder of keys Agency signs programs and checkpoints with.

The folder the child starts in is not added. Agency code picks it with `run(cwd:)`, so adding it would let a program widen the sandbox. A folder the sandbox can't read is refused with an error that names it.

**The child gets none of the host's keys.** Its environment goes through `sandboxedEnvironment`, the filter shell commands use, which drops every variable whose name looks like a secret's. `AGENCY_CONFIG_OVERRIDES` and `AGENCY_PROVIDER_MODULES` are dropped by name. Its settings leave out `client.apiKey`, `client.baseUrl`, `client.providerModules` and the log server's details. So `llm()` doesn't work in a contained child unless the program brings a key of its own. Have the host provide a function (`expected def`) for anything that needs a key.

**The parent writes the child's log.** The child can't write the log file and has no key for the log server, so it sends each line over IPC, as it does for `onLog`. `StatelogClient.writeChildLine` writes it under the run's own trace id and project, whatever the line says, since the child may have made it up. A line that isn't an event is dropped. `onLog` still gets each line once.

**The child's own commands start directly.** macOS refuses a sandbox inside another, and puts every program a contained process starts in the same sandbox. So `exec` and `safeBash` skip `sandbox-exec` there (`subprocessInside`). A `safeBash` line that would leave the sandbox is refused before anyone is asked, since it can't.

**Each child has a folder of its own.** `makeChildFolder` in `lib/runtime/childFolder.ts` makes it under the system's temporary folder. It is deleted when the child ends, or when the host exits before that. The child can write in the folder but can't replace it (`withPrivateFolder` pins it). Otherwise it could put a link there, and the host would delete what the link points to. `TMPDIR` names it, and the child's `AGENCY_HOME` is inside it. A child compiles the programs it starts there. In the host's own home it could change a program that is about to run outside the sandbox. A child that pauses gets a new folder when it resumes, so temporary files don't survive a pause.

**Each child signs with a key of its own.** `keepChildKey` in `lib/runtime/compiledProgram.ts` makes it from the parent's key and the child's `subprocessSessionId`. The id stays the same after a resume, so the child can still run what it compiled before the pause. The parent's key can't be worked out from it, so the parent refuses a program the child compiled. The child also refuses one its parent compiled, since it doesn't have that key. To hand a program over in either direction, pass its source.

**Its own children are contained too.** A process that is contained always starts its children contained, whatever its settings say. They start directly, without `sandbox-exec`, because macOS keeps them in the sandbox their parent is in. So a grandchild can't have more than the child. It uses the same proxy, its log lines go up through each parent to the host, and each level has its own folder and key. `spawn` and `startJob` are refused in every child process, contained or not.

**Sites it was refused** reach the host's `onSandboxBlocked` when the child ends, through `HostSubprocess.reportBlockedSite`. Inside the child, a refused site is a plain network error: the line `exec` adds to a command's output, which names the site, isn't there.

**A message the parent can't read ends the child's run.** A contained child may send anything over IPC. `attachSessionHandlers` catches what `handleChildMessage` throws, stops the child, and fails that one `run`.

**A resume stays contained.** The checkpoint saves the setting, as it does for the two settings above, so a resume can turn it on and never off. The sandbox itself is not saved. The host passes it on every resume, and a resume without one starts nothing.

`tests/agency-js-mac/contained-children` tries each of these on a real sandbox, and `tests/agency-js/expected-function-child` runs inside one with `CONTAIN_CHILDREN=1`. Both run in `.github/workflows/sandbox-mac.yml`. What needs no real sandbox is in `lib/runtime/childStart.test.ts` and `lib/host/node/childSandbox.test.ts`.

## Limits

Wall-clock, memory, ipcPayload, and stdout limits clamp each subprocess, with ceilings in `LIMIT_CEILINGS` (`lib/runtime/ipc.ts`). All budgets are **per execution segment**. Each fork gets a fresh timer and fresh counters, and paused time never counts, because the process does not exist while paused. This property is pinned by fake-timer unit tests in `ipc.test.ts` (an end-to-end assertion would require segment-time-vs-cap arithmetic, which is unreliable on loaded CI runners). Accepted quirk: a child that pauses N times gets N stdout budgets.

The `ipcPayload` limit applies to the `interrupted` message, whose dominant term is the child checkpoint — an oversized pause **fails loudly** with the structured `limit_exceeded` failure rather than pausing un-resumably (`limit-ipc-payload-interrupted` test).

The child's terminal `result.usage` is its own meter's snapshot for that execution segment. The parent does not bill from it: every paid call was already relayed upward as an `invocationUsage` message when it happened.

Locks brokered through the parent are released at segment settle, and lock-acquisition steps are completed steps that replay skips — **locks do not survive a pause**, which is already the in-process checkpoint semantic (releasers are not serialized there either).

**Cost guards** meter subprocess spend live. Every paid call in a child
fire-and-forgets an `invocationUsage` message upward, carrying the full
normalized usage delta: cost, tokens, the attribution entry, and the
incompleteness flags. The one emission point is `recordUsageDelta` in
`lib/runtime/recordPaidUsage.ts`, the sink every paid site funnels
through. The parent recovers the delta field by field with
`normalizeIpcUsageDelta`, because the wire payload is untrusted, then
puts it through the same sink an in-process charge uses. So parent
`getCost()` includes child spend, and a trip kills the child and
surfaces the standard cost-limit Failure at the owning `guard(cost:)`
boundary. Relay to the root is automatic in nested trees, since the
mid-tier's own sink re-emits upward. Detection latency is at most one
paid call, matching in-process CostGuard semantics. A child that can no
longer guarantee delivery sends `invocationUsageIncomplete`, which marks
the owning invocation's usage a lower bound. The parent marks the same
on every abnormal termination, so a killed child's unsent telemetry is
never presented as an authoritative total. One `getCost()` edge: telemetry arriving
after a kill still charges budgets through the shared guard references,
but can be invisible to `getCost()` if the owning fork branch already
joined. Budgets never undercount. `getCost()` may, and only on abnormal
termination.

**A root time budget** (`--max-time`, `budget.maxTime`) stops a child when it runs out. `runBatch` gives the branch that `run()` runs on a copy of each time guard and arms it. `rootBudgetWatches` in `lib/runtime/rootBudget.ts` lists the copies that are root budgets, and `stopOnAbort` in `lib/runtime/ipc.ts` listens to their signals beside the signal that cancels the child (see "Stopping a child"). When one fires, the session stops the child and rejects with the budget's overrun, which carries the trip. So the run ends as an overrun of the budget, with exit code 3 from the command line. A root budget is never granted more, so a stopped child never has to be continued.

A copy is given the time that was left when `run()` started, so its own trip names that figure. The overrun names the limit the run was given and the run's whole time: `--max-time 2s` prints `Exceeded time limit of 2000ms`, as it does for the program's own work outside a `fork`. A `fork` arm with no child reports its copy's own figure.

The copy of an ordinary `guard(time:)` is not listened to. Its trip can be approved, and a stopped child cannot carry on. Such a guard is charged the child's time when the child ends, and trips then. When a root budget stops a child that such a guard is also around, the guard is charged the child's time at that moment, so its trip can be raised before the run ends on the budget.

## Stopping a child

A parent stops a child for a limit, a cancel of the run, a lost `race`, a root time budget that runs out, a cost guard that trips on the child's spend, or a parent callback that aborts. A limit includes one the child reports itself: a child that refuses its own oversized interrupt sends a `limit_exceeded` error and goes on running, so `handleErrorMessage` stops it. All of them call `stopChild` in `lib/runtime/stopChild.ts`, and then settle the call in the same step. `run()` returns at that moment, with the same failure whatever the child does next.

1. The parent sends `{ type: "shutdown" }`.
2. The child's listener in `subprocess-bootstrap.ts` calls `exitProcessNow(1)`. The exit event kills the process group of every shell command the child is running (`killTrackedChildren`, "Stopping a command" in `host.md`). Pending log uploads are not sent, so a child never outlives its limit to upload.
3. A child still alive after `TERM_GRACE_MS` (2 seconds) is killed with `SIGKILL`. A child with no channel, or one the message cannot be sent to, is killed at once.

- **A cancel and a lost `race` arrive on two different signals.** A cancel aborts the run's own signal, `ctx.getAbortSignal()`. A lost `race` aborts the signal of the branch, which `runBatch` hands to `invoke`. `_runFor` joins the two and passes the result to `stopOnAbort`. A resume builds a new run with a signal of its own, so the caller cancels a resumed run by passing `abortSignal` to `respondToInterrupts`.
- **The parent signals only the child it forked.** `stopChild` calls `kill` on the child object and never on a pid. The child kills its own commands' groups.
- **A child that cannot answer keeps today's gap.** The child reads the message when its event loop turns. One held in synchronous code for the whole wait is killed, and a command it started earlier lives on.
- **A child may live up to 2 seconds past its limit**, and only when it cannot answer.
- **A process that exits on purpose waits for the children it is stopping.** An exit inside the wait would kill a child before it has read the request, and its command would live on. So `exitProcess` (`lib/runtime/exitProcess.ts`), which every deliberate exit goes through, awaits `stoppingChildrenGone` first. It reaches it through `#platform`, because `exitProcess` is also in a browser bundle and `stopChild.ts` is Node-only. The wait resolves at once when no child is stopping, and within the same 2 seconds otherwise. The bootstrap's exits after a node has run are such exits, and so is the command line's exit when a root budget runs out. A bootstrap has sent its result by then, so its caller does not wait.
- **An exit that cannot wait kills them.** The bootstrap's exits on `shutdown` and on a lost parent, and any other `process.exit`, run the exit hook (`killStoppingChildren`), which kills every child still in its wait. So none outlives the process that limits it. A program run from the command line ends when its event loop empties, and a child's handle holds the loop open until the child is gone.
- **Nested children need no relay.** A middle process that exits closes its channel to its own child, whose `disconnect` listener exits it the same way.
- **A decision sent after `shutdown` is never acted on.** The channel delivers in order, and the child exits on `shutdown` before it reads anything behind it.
- **The eval runner's file-target child** is forked from the same bootstrap, and its cost cap stops it with `stopChild` (`lib/eval/run/subprocess.ts`).

Tests: `lib/runtime/stopChild.test.ts`, and `limit-stops-child-command` and `subprocess-cancel` below.

## Callback forwarding

A parent's registered lifecycle callbacks fire for events that happen inside a
`std::agency run()` child. Every lifecycle event in a child fire-and-forgets
`{ type: "callback", name, data }` upward, emitted from `invokeCallbacks`
(`hooks.ts`) — the choke point every event funnels through. The wire type and
child-side sender live in the dependency-light leaf `callbackForwarding.ts`
(`hooks.ts` must not import `ipc.ts`, mirroring the `costTelemetry.ts` layering).

- **Serialization.** The child JSON-serializes once up front: function-valued
  fields (e.g. `onAgentStart.cancel`) are stripped, and an unserializable
  (circular / BigInt) payload degrades to a dropped event rather than a throw.
- **Parent side.** `handleCallbackMessage` (synchronous, like
  `handleInvocationUsageMessage`) validates the name with
  `isForwardableCallbackName` against `VALID_CALLBACK_NAMES`
  (the child is the less-trusted party), drops post-settle events, then
  `void invokeCallbacks(...)` fire-and-forget so a slow/throwing parent callback
  cannot wedge the message pump. It fires inside the parent's captured ALS store
  frame (`RunSession.parentStore`) and walks the parent's full `ctx.stateStack`,
  so an AgencyFunction callback body resolves `__globals()`/`__threads()` and a
  callback registered on an ancestor frame (e.g. a node-level
  `callback("onNodeStart")` above the `run()` call) is found — matching
  in-process firing.
- **Nested relay is automatic.** `invokeCallbacks` re-emits when THIS process is
  itself a subprocess, so a grandchild's event relays to the root through a
  callbackless mid-tier with no explicit relay code (same shape as cost telemetry).
- **`onAgentStart.cancel` is reconstructed** parent-side to a REAL cancel: a
  parent `onAgentStart` callback that calls `cancel()` kills the child and settles
  `run()` as cancelled. This is best-effort and async (the child already started;
  it is a kill, not the in-process synchronous prevent-start), and a no-op if the
  child's result wins the race.
- **Observational, never fatal.** Forwarding is purely observational: an oversize
  or unserializable `callback` message is dropped, not settled (the
  `isObservationalMessage` carve-out in `handleChildMessage`), preserving the
  invariant that a forwarded event can never kill the run.
- **Unconditional + heavy.** The child cannot know which callbacks the parent
  registered, so every event (except the denylist below) is serialized and sent
  on every occurrence, even with no parent callback — an accepted v1 tradeoff.
  `onLog` is the exception: the run instruction's `sendLog` says whether anyone
  above wants the child's log lines.
- **Not forwarded:** `onStream` (dispatched outside `invokeCallbacks`; forwarding
  it is tracked in #418), `onOAuthRequired` (carries a `Promise`/functions
  needing a live bidirectional channel), `onCheckpoint`, and `onUsage` (the parent
  counts a child's spend itself) are denylisted in `sendCallbackToParent`;
  `onTrace` is never dispatched today so it simply never forwards.
- **Child-side diagnostics** (`callback_send_failed`, `callback_dropped_oversize`,
  `callback_unserializable`) go to a statelog `debug` event (best-effort, via
  `ipcChildDebug`) plus stderr under `AGENCY_IPC_DEBUG=1`.

## A run's parent

Everything above describes two processes. The code is in two halves, and neither half needs a process.

**The child half: a run is given its parent.** A run sends three things to its parent: each interrupt its own handlers did not reject, each callback, and each paid call. `parentOf(ctx)` in `lib/runtime/runParent.ts` names where they go:

1. the parent the run's invocation named, in `InvocationOptions.parent`;
2. else the parent process's channel, when this process is a `run()` child;
3. else null, and the run sends nothing.

The three senders take their channel from `parentOf`: `gatherChainOutcome` for an interrupt, `sendCallbackToParent` for a callback, and the two senders in `costTelemetry.ts` for spend. A parent is a `ParentChannel`, which has `send` and `onMessage`, and `wantsLog` when it wants the run's log lines as `onLog` callbacks. The run sends it the messages in "Message protocol", and waits for a `decision` message after each `interrupt`.

A resume does not remember the parent. The caller passes it again, as it passes `host` again. `InvocationOptions.signal` goes with it: it is the run's abort signal, and it cancels the run the way the `abortSignal` of a node call does. Every entry that takes `InvocationOptions` reads it: a node run, a call of an exported function, a resume, and a replay (`rewindFrom`). A cancelled run stops at its next model call, wait, or other operation that takes the context's signal. Plain statements in a row are not interrupted.

**The parent half: acting on a child's messages.** `handleChildSessionMessage(session, message)` in `lib/runtime/ipc.ts` acts on the four messages a child sends while it runs:

| Message | What the session's run does |
|---|---|
| `interrupt` | Runs its own handler chain and sends the outcome with `session.sendDecision` |
| `callback` | Fires its own registered callbacks |
| `invocationUsage` | Counts the spend as its own, and calls `session.abort` when a guard trips |
| `invocationUsageIncomplete` | Marks its usage a lower bound |

It returns false for any other message and does nothing with it. How a child's call ends is the transport's business: `result`, `interrupted` and `error`, and the lock messages.

A `ChildSession` holds the run that started the child and two functions. `sendDecision` sends the child an outcome. `abort` stops the child and ends its call with an error. For a `run()` child, `childSessionOf` builds both from the process: a decision goes over IPC, and an abort kills the child and rejects the session. `handleChildMessage` hands the four messages to `handleChildSessionMessage` and keeps the rest.

`tests/agency-js/parent-in-memory` joins the two halves with no process between them. One program's run is given a `parent` whose `send` calls `handleChildSessionMessage` with a session of another program's run. It repeats the cases `run()` is tested for.

**A connected agent is the other kind of child.** A call over a connection that holds the `parent` scope puts HTTP between the two halves:

- The child half is a served run. Its `parent` writes each message as a line of the reply (`lib/serve/agent/callerChannel.ts`).
- The parent half is `runRemote` in `lib/runtime/connections/remoteRun.ts`. It is a `runBatch` adopter with one child, as `_runFor` is. It builds a `ChildSession` whose `sendDecision` posts to `/decisions` and whose `abort` drops the request, and gives every line to `handleChildSessionMessage`.

`docs/dev/hosting/agent-connections.md` covers both, under "A caller as the parent" and "A call over `parent`". Three things differ from a child process:

- **The paused run stays with the child.** A paused child process hands its checkpoint to the parent, which keeps it in its frame. A connected agent keeps its own paused run on disk, and the caller's frame keeps only the interrupt ids. A resume sends answers, and the other agent resumes its run.
- **The handlers are reached through `#platform`.** `ipc.ts` is Node-only, and `remoteRun.ts` is in a browser bundle of the runtime, so it must not import it. `childSessions()` in `platform.node.ts` returns `handleChildSessionMessage`, `sourceOfChildInterrupt`, `collectSubprocessResponses` and `forwardableCallbackNames`. In a browser it returns null, and a program there asks an agent for no scope.
- **The batch shares the caller's globals with its branch.** The handler chain for a child's interrupt runs under the branch's run. `_runFor` gives the branch a copy of the globals, so a handler that answers a `run()` child's interrupt writes to the copy, and the write is gone when `run()` returns. `runRemote` passes `shareGlobals: true`.

### What stays a property of a child process

Every other `isIpcMode()` check in the runtime is about being a child process, and a run given a parent by its invocation is not one. Such a run keeps:

- **Its own root policy.** `installRunPolicyHandler` skips a child process, whose policy is the root's.
- **Its own budget.** `installRootBudget` and `reinstallRootBudget` skip a child process, whose spend the parent's guards meter.
- **Its own locks.** Only a child process takes a lock from its parent, in `withLock`, and relays its own child's lock upward, in `handleLockAcquireMessage`.
- **Its own run id.** Only a child process inherits one, from its `run` instruction.
- **Its own `interruptResolved` events on a resume.** A child process leaves those to the root.
- **The process's `--messages` seed.** A child process does not read it.
- **The terminal.** `resolveCliInterrupts` never asks a person from a child process.

A child process that has `AGENCY_IPC=1` and no channel still throws when it raises an interrupt. It was started as a child, so it must not decide alone.

### Where an interrupt came from

An interrupt can carry `from`, an `InterruptSource`: the address, groups and connection of the agent that raised it, its name, and the names of agents further along. `runRemote` gives its session a source, built from the held connection (`sourceOfConnection`). The handler both kinds of child share is the place that stamps it.

`sourceOfChildInterrupt` in `ipc.ts` decides `from` for an interrupt a child sent. A child's message is never trusted for it:

- **A session with a `source`** is another agent. `from` is the source. The names in the message's own `from` are added to `via`, and the rest of it is dropped.
- **A session with no source** is a child process. When its message has a `from`, the interrupt came from an agent the child's code called. The names are kept for display. The address and the connection become null and the groups empty, because a child process is trusted less than its parent and could claim any of them.
- **A message with no `from` from a child process** gives an interrupt with none.

`surfacedFromChildProcess` does the same for the interrupts a paused child process hands back.

A session with a source does not adopt an effect's always-scope. The registry in `alwaysScope.ts` is one for the whole process, and another agent must not choose the fields a rule pins for an effect this program also raises. The same goes for an agent's interrupt that a child process relays. The scope stays on the interrupt instead, as `alwaysScope`, and the prompt reads it from there.

## The `std::run` interrupt gate

`run()` throws a `std::run` interrupt before executing the subprocess. Running agent-generated code is a dangerous operation: the caller must either have a handler that approves `std::run`, or the interrupt propagates to the user for approval — which, with pause/resume, is a real question rather than an auto-reject.

## Debugging

Set `AGENCY_IPC_DEBUG=1` to log every IPC message to stderr:

```
AGENCY_IPC_DEBUG=1 pnpm run agency run myagent.agency
```

```
[ipc:parent] 22:24:16.703 send run node=main script=.agency-tmp/.../compiled.js
[ipc:child]  22:24:16.730 send interrupt effect=std::bash
[ipc:parent] 22:24:16.730 send decision outcome=noResponse
[ipc:child]  22:24:16.750 send interrupted count=1
[ipc:parent] 22:24:16.750 recv interrupted count=1
```

Uses `process.stderr.write()` which is synchronous — no flushing issues.

## Nested subprocesses

A subprocess may itself call `run()`. Safety is the language's own idiom plus a backstop:

- Every `run()` at every level throws its `std::run` gate interrupt through the distributed chain (data includes `depth`, the prospective child depth via `_subprocessDepth() + 1`) — un-gated nesting pauses and asks the user.
- `maxDepth` (default `DEFAULT_MAX_SUBPROCESS_DEPTH = 5`, hard ceiling `SUBPROCESS_DEPTH_CEILING = 10`) backstops blindly-approving handlers with a structured `limit_exceeded`/`depth` failure. The tightest ancestor cap always wins (`resolveDepthCap`; the cap rides the run/resume instruction).
- Everything composes recursively with no new machinery: per-interrupt consultation recurses because a mid-tree `gatherChainOutcome` is itself in IPC mode; a mid-tree reject is fail-fast (the root is never consulted); pause is checkpoint-in-checkpoint Russian dolls and one respond resumes the whole tree; lock requests relay hop-by-hop to the ROOT's lock domain (`handleLockAcquireMessage`); depth is on `RuntimeContext.subprocessDepth` (TS: `agency.ctx().subprocessDepth`).

## Remaining limitations

- **Debugger/trace integration**: the debugger sees `run()` as an opaque step. No stepping into subprocess code.

## Tests

Execution tests live in `tests/agency/subprocess/`, and in `tests/agency/subprocess-config/`, which has its own `agency.json`; agency-js tests in `tests/agency-js/subprocess-*`.

| Test | What it verifies |
|------|-----------------|
| `compile-only` / `compile-failure` | compile() success/failure |
| `run-basic` / `run-with-args` / `run-file` / `run-cwd` | plumbing |
| `run-multiple-interrupts` | sequential IPC round-trips |
| `run-crash` / `run-abnormal-exit` | error paths |
| `handler-approve` / `handler-reject` | parent chain outcomes |
| `vote-child-approve-parent-silent` | approve + noResponse = approve (regression) |
| `vote-child-reject-parent-approve` | child reject is final |
| `concurrent-handled` | fork-in-child, all handled, concurrent round-trips |
| `pause-fork-all-unhandled` | one batch, one respond resumes all branches |
| `pause-fork-mixed` | cached branch runs exactly once (marker-file proof) |
| `pause-multi-cycle` | resumed child pauses again |
| `pause-reject-response` | rejection resumes, doesn't abort |
| `pause-two-subprocesses` | two paused children batch into one respond |
| `pause-then-child-handler` / `pause-then-parent-handler` | handler re-registration after resume (safety-critical) |
| `limit-ipc-payload-interrupted` | oversized pause fails loudly |
| `limit-*` | resource limits |
| `limit-stops-child-command` | a stopped child, a stopped middle program's child, and the busy child of a middle program that stops it and returns, leave no shell command running |
| `nested-basic` | 3-level nesting; per-level depth in gate data |
| `nested-depth-boundary` | at-cap allowed, above-cap structured failure; ancestor caps win |
| `nested-pause-resume` | grandchild interrupt surfaces through both hops; one respond resumes the tree |
| `nested-reject-middle` | mid-tree reject is final |
| `nested-lock-relay` | grandchild locks contend with the root's lock domain (marker-file handshake — no duration-based coordination) |
| `cost-guard-trips-on-child-spend` | parent guard trips on child telemetry; child killed; standard Failure |
| `cost-child-spend-in-getcost` | parent getCost() reflects child spend live |
| `cost-nested-relay-trips-root` | grandchild spend relays through a guardless mid-tier to the root guard |
| `cost-two-children-share-budget` | two concurrent children share ONE budget (the ship-guards-into-child counterexample) |
| `cost-no-double-charge-across-pause` | pause/resume replay does not re-emit completed calls' telemetry |
| `callback-forwarding-child-events` | parent onNodeStart callback fires for a child subprocess node entry |
| `callback-forwarding-nested-relay` | root callback fires for a grandchild event relayed through a callbackless mid-tier |
| `callback-forwarding-relay-both-fire` | mid-tier's own callback AND the root's both fire for the same grandchild event, filters respected |
| `nested-gate-unapproved` | the gate exists on every hop |
| `subprocess-config/inherits` `childUsesParentModel` | a child uses the model the parent's `agency.json` names, not the sandbox default |
| `subprocess-config/inherits` `childUsesSetLlmOptionsModel` | a child uses the model the parent set with `setLlmOptions` |
| `subprocess-config/inherits` `grandchildUsesParentModel` | a grandchild gets the root's model through a child compiled in the sandbox |
| `subprocess-no-handler` (js) | std::run gate surfaces without a handler |
| `subprocess-pause-basic` (js) | end-to-end pause → respond → resume |
| `subprocess-cancel` (js) | a cancel stops the child on a first run, after a resume, and inside a guard whose time is spent; a lost `race` stops it too |
| `subprocess-durable-resume` (js) | JSON round-trip + fresh-process resume + artifact wipe |
| `subprocess-statelog-runid` (js) | one trace_id across segments == inherited runId |
| `parent-in-memory` (js) | a run given a parent and a `ChildSession`, joined in one process: the handler, vote, callback, cost and pause cases above |
