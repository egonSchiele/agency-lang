## Jan 1 2027 — v0.64.1

### Child processes

- **On macOS, a TypeScript program can now run its agent's child processes in a sandbox.** Set `sandbox.containChildren` to `true` and pass a sandbox to `nodeHost`. It is off by default. See the [guide](https://agency-lang.com/guide/handlers.html#running-a-child-in-a-sandbox).

  ```ts
  const host = nodeHost({ sandbox });
  await main({ host, hostConfig: { sandbox: { containChildren: true } } });
  ```

  - The sandbox limits which files a child can read and write, and which sites it can reach. Programs the child starts have the same limits.
  - A child in the sandbox gets none of your API keys, so `llm()` fails in it.
  - If there is no sandbox to use, the child isn't started.
  - `spawn` is not covered. Reject `std::spawn` in your policy if your agent shouldn't use it.

- **Children in the sandbox can use Agency code that calls TypeScript.** List its folders in `sandbox.trustedModules` in `hostConfig`, and `runFunction`, `learn`, `runCode` and the other `std::agency` functions can use it. The list in `agency.json` still works for workflows only. See the [guide](https://agency-lang.com/guide/handlers.html#letting-a-child-use-typescript).
- If a child sends a message its parent can't read, only the child's run ends. Before, it could crash the parent.

## Jan 1 2027 — v0.64.0

### Breaking

- **TypeScript helpers can no longer raise an interrupt, call an Agency function, or call a model.** A helper that paused could lose its question, so nobody was asked. Write that code in Agency, as the [guide](https://agency-lang.com/guide/ts-helpers.html) shows.

  | Removed                                    | Use instead                                                             |
  | ------------------------------------------ | ----------------------------------------------------------------------- |
  | `run.interrupt`, `agency.interrupt`        | `interrupt` in Agency                                                   |
  | `run.call`, `run.callWith`                 | call the function in Agency                                             |
  | `agency.llm`                               | `llm` in Agency                                                         |
  | `agency.withHandler`                       | a `handle` block in Agency                                              |
  | `agency.withResumableScope`                | an Agency function                                                      |
  | `run.call(() => agency.thread.user(text))` | take `agency.thread.current()` before the `await`, or use `run.threads` |

- **You can't use a call as a condition if its interrupt can be rejected** (AG3032). A rejected call returns a failure, which counts as true, so this program deleted the files after you said no:

  ```ts
  // Before
  if (confirmDelete()) {
    deleteFiles()
  }

  // After
  if ((confirmDelete() catch false)) {
    deleteFiles()
  }
  ```

  The check covers `if`, `while`, `match` guards, `!`, `&&` and `||`, and includes standard library calls such as `gitIsRepo()`. See the [guide](https://agency-lang.com/guide/interrupts.html).

### Security

- **If an approval prompt fails, the action is now rejected.** Before, `cliPolicyHandler`, which `agency agent` uses, approved it, and could also save an "always approve" rule you never finished choosing.
- Checkpoints can now be encrypted. Setting AGENCY_CHECKPOINT_ENCRYPTION_KEY to 64 hex digits now encrypts checkpoints with AES-256-GCM.

### Subprocesses

- Cancelling a run now stops a program it started with `run`, `runFile`, `runCode` or `runFunction`. Before, the program carried on to its end. In `agency agent`, Esc now stops such a program too.

### Models

- smoltalk is updated to 0.24.3, which refreshes model prices, shutdown notices, and speed estimates.

## Dec 29 2026 — v0.63.0

### Breaking

- You can't resume runs or `agency agent` sessions saved by an older version.
- Compile your programs and packages again.
- `safeBash` now raises `std::copy` for `cp` and `std::move` for `mv`.
- In a TypeScript helper, `run.call` now throws if the function pauses. If you catch errors there, rethrow `RunControlSignal`. See the [guide](https://agency-lang.com/guide/ts-helpers.html).
- If a guard runs out in a callback or thread summary, your handlers can approve more budget.
- `onThreadEnd` no longer runs when a thread pauses; it runs once when the thread ends.
- You can't pause a run that holds an object that contains itself, or one nested more than 1,000 levels deep.
- Lists and objects in a saved checkpoint now have IDs. To read the plain values from TypeScript, use `storedWithoutIds` from `agency-lang/runtime`.

### Interrupts

- Some calls skipped their interrupt. This code deleted the files without asking:

  ```ts
  if (ready && confirmDelete()) {
    deleteFiles();
  }
  ```

  Agency now asks first. The same fix covers `while` conditions, `for` lists, and calls like `holder.ask()`.

- Two variables that hold the same list or object still share it after a resume. Before, each got its own copy.
- Interrupts have a new `toolCallId` field. It tells you which tool call raised the interrupt.

### Guards

- Agency no longer skips your handlers after a guard runs out in a callback or validator.
- Time limits, including `--max-time`, now work inside `onThreadEnd`.
- If a handler rejects an interrupt in `onThreadEnd`, the guard now fails.
- Guards keep working after a resume. Before, a cut-off `llm()` call in a callback or validator could turn them off.

### Language

- You can use `interrupt` and `?` on the right side of `&&`, `||`, `??`, and `catch`.
- `const value = go && second("a")` no longer moves to the node `second` when `go` is false.

### Safe Bash

- `cp` and `mv` ask once per source and show both real paths. Some commands still raise `std::bash`, such as a copy through a link.
- Security: `cat .app/*.json` could read a file you had blocked with `**/.app/key.json`. Agency now refuses it.
- File limits now apply to the source and destination of `cp` and `mv`.
- You can use braces in arguments, as in `cp src/{a,b}.ts out`.
- When a sandboxed command fails, the agent now sees up to 20 of the folders it can write to. Before, it saw one.

## Dec 28 2026 — v0.62.0

This release fixes many cases where a paused run resumed with the wrong state or skipped a question. It also closes more ways for code you haven't read to run something.

### Breaking

- If you update to this version, **Runs paused by an older version can't be resumed, and saved `agency agent` sessions can't be continued.**
- **Compile your programs and packages again for this release.**
- **A docstring can only interpolate a constant from the same file**, set to a string, number, or boolean. Anything else is the new error AG6047.
- **You can't assign to a `for` loop's variable, or declare it again, inside the loop** (AG4016 and AG4015). Use a new name for the changed value.
- **Commands that check code no longer run splice generators.** `agency tc` and `agency mcp` report AG8016 for a file with a `$( ... )`, and `typecheck()`, `typecheckFile()`, `getEffects()`, and `describe()` return a failure. To check such a file, compile it with `"typechecker": { "strict": true }`. Your editor still runs generators.
- **A TypeScript helper that makes two calls in one step can no longer pause in the second.** The question is rejected with a message that says what to change. Give each call its own `s.step(...)` in `agency.withResumableScope`. See the [guide](https://agency-lang.com/guide/ts-helpers.html).
- **A second interrupt raised from TypeScript in one step now always throws**, even through `run.call`, and even when a handler would approve it.
- **A TypeScript helper that retries forever in a `catch` must rethrow `RunControlSignal`.** Otherwise the loop never ends after a host pauses the run.
- **A rejected MCP tool call now returns a failure with the reason.** Code that compared the old sentence must check for a failure instead.
- **`run()` and `test()` in `std::agency` refuse an argument the node does not take.** Before, it was ignored.
- **`input` in a `.test.json` file must be JSON values.** A JavaScript expression there is refused.
- **Under `--agency-only`, and in programs compiled with `std::agency`, a local import must start with `./` or `../`.** File names can't contain `?`, `#`, `%`, backslashes, or control characters.
- **A policy rule with one backslash too many may stop matching.** `rm \\-rf*` used to match `rm -rf x`, so a reject rule written that way now lets the command through. Write it as `rm -rf*`.
- **`interrupt.checkpoint.stack` now holds stored values**, such as a tagged record in place of a live `Set`. The debugger, `agency resume` overrides, and HTTP edits can only set JSON values.
- **A validator can no longer pause inside a cast.** If it raises an interrupt that no handler answers, the check fails.

### Interrupts and resuming

Several bugs fixed:

- When one step makes several calls, a resumed call no longer gets another call's saved state or approval.
- A resumed function keeps the arguments it paused with. Before, a command approved for one folder could run in another.
- A `while` loop no longer rechecks its condition again on a resume. `if` statements cache their conditions so they don't recheck on resume, but `while` and `for` did not. They do now.
- A resumed `fork` or `race` runs the branches it started, even if the list has changed. Before, a branch you had approved might never run.
- When a time guard trips and the run pauses, a rejection now gives the guard block its failure or its saved draft, instead of throwing out of the node. Handlers around the guard are no longer skipped on the resume.
- A pause requested by a host now waits for a statement the run can resume from. Before, it could ask an approved question again or lose the value of a `finalize` block.
- `updateData` returns a failure if the key changed while the update waited for an answer.
- `xs[0:2] = ask()` no longer loses the interrupt when `ask` pauses.

### Security

- **A record that looks like a stored function stays a record.** Before, a model, a tool, or a sandboxed program could return one, and it became the real function after a fork or a resume.
- **Top-level code no longer runs before your policy applies.** In a file with an interpolated docstring, a top-level `write(...) with approve` used to take effect even under `--reject std::write`.
- **A `.test.json` file can no longer run code**, through its `input`, its `nodeName`, or the name of the tested file.
- `agency test run --agency-only` no longer loads JavaScript named by an `agency.json` beside the program. `--coverage` is refused under the flag unless you add `--collect-only`.
- `--agency-only` refuses to write its output through a symlink.
- `--max-time` now stops a run that never waits on anything, and handlers can't keep it going.

### Git tools and Safe Bash

- **A repository's own git config can no longer choose a program for git to run**, such as a signing program, a credential helper, or a hook. The tools use the value from your own git config, or git's default.
- If a repository's config sets a file filter that yours doesn't have, as git-crypt does, the tools that read or write files refuse. To allow it, copy the filter to your `~/.gitconfig`.
- `gitSwitch` with `create: true` no longer fails with "invalid reference".

### Language

- You can list several handlers for one block: `handle { ... } with (logHandler, approveReads)`. The first one is the innermost, and every handler is asked until one rejects.
- `task.done = true` on a `for` loop's variable now changes the item in the list. Before, it crashed or changed an outer variable of the same name.
- `obj.v: number! = 5` now checks and sets the field. Before, it replaced the whole object.
- `try llm(...)` where you expect something other than text has its own error, AG2026, which says what to write instead.
- `agency fmt` indents a wrapped `|>` chain one level past its match arm.

### Testing

- A test case can set `expectedError` to check that a run fails with the right error.
- A test case can pass its arguments by name: `"args": { "name": "Ada" }`.
- One file that doesn't compile no longer stops the other tests. It is reported as `compile-failed`, and `agency test run --json` always prints one JSON document.

### Evals

- `agency eval run --no-agent-statelog` runs and grades an agent that is not an Agency program, such as Claude Code or Codex. Its cost and LLM calls are unknown, so graders that need them are refused.
- A grader function can read `ended` and `error` to see how the run ended.
- When a command agent exits or hits its time limit, the processes it left in its process group are stopped. A finished command is no longer recorded as a timeout because of one of them.

### Agents and policies

- When a connected agent's call pauses, you are now offered "always approve when" with the fields that agent declared.
- An "always approve" rule for a folder with `..` in its name, such as `v1..v2`, now covers that folder. Before, it approved `/` instead, so save any such rule again.
- After five rejections in a row, an MCP tool is removed for the rest of the `llm()` call, as an Agency function already was.
- `call.inToolCall` is now true for a decorator in a subprocess that a tool call started.

### Other

- A served node that paused now sets `interrupted: true` on its route result, so a host can tell a pause from a returned value.
- `agency local list` tags image models with `edits` or `redraws`, to show how each one uses a picture you give it.

## Dec 25 2026 — v0.61.2

### Safe Bash

- **In a sandbox, more lines with a `git worktree add` are refused before anything runs.** Before, a line was refused only if Safe Bash had a rule for every command in it, so `git worktree add .worktrees/x x; cp -R a b` still ran, failed, and could leave a new branch behind.
- The refusal now says what to send instead, and keeps the line's order. For example, a `git fetch` before the worktree add stays with it, so the worktree isn't made from an old `origin/main`.
- When a command is rejected as too complex, the agent is told to write simpler commands. It is no longer told to put the script in a file, which is the same script and no easier to review.

## Dec 25 2026 — v0.61.1

This release fixes three problems in caller tools, which came out in v0.61.0.

### Caller tools

- **Security: a lent function now runs once for each request.** Before, the agent you called could ask again under a request id it had already used, and your function ran again. Now a round that reuses an id, changes the call's id, or has a call id or request id over 128 characters runs nothing, and the call fails.
- **Security: `callerTool` with schemas now compares property names correctly.** Before, a property named `title`, `description`, `default`, `$schema`, `required` or `__proto__` was dropped from the comparison along with descriptions. So `callerTool(caller, "x", schema(Args), schema(Returns))` accepted a tool whose `title` was a number when your code expected a string. Values in `const` and `enum` now count too.
- **The answers to one round always fit in one request.** Before, a large failure message was never shortened, so the answers could pass 8 MB and the other agent closed the connection. Now the whole body is measured, and the largest answers, failures included, are cut to one sentence until it fits.
- **`connectByName` takes `callerTools`**, as `connect` does, and raises `std::connectWithCallerTools`.

### Shell sandbox

- A `ShellSandbox` can set `refusedPrograms`: the programs a sandboxed command may not start, and a note to add to the failure, such as what to use instead. Use it for programs that crash in the sandbox, such as a web browser: starting one now fails with "Operation not permitted" instead of showing a "quit unexpectedly" dialog.

### Safe Bash

- A line like `git worktree add .worktrees/x x && cd .worktrees/x && pnpm install` now asks one narrow question instead of one broad `std::bash` question, and you approve it once instead of twice. In a sandbox, the worktree add is refused before anything on the line runs.
- `disallowedDirs` now refuses a `git worktree add` into a blocked folder before asking, as it already did for `git clone`.

## Dec 25 2026 — v0.61.0

This release closes more ways for a program run with `--agency-only` to get around its checks. It also lets a program lend its own functions to an agent it calls.

### Breaking

- **`setEnv` refuses the variables that hold a run's policy, limits, and keys.** That includes the time and cost limits, the home folders, the signing keys, and variables that load code, such as `NODE_OPTIONS`. To set one of them for a single shell command, put it in the command: `HOME=/tmp/work npm test`.
- **`env` reads `AGENCY_CHECKPOINT_KEY` and `AGENCY_CHECKPOINT_KEY_OLD` as unset**, and `move` and `remove` refuse the Agency home and any folder that holds it.
- **`run()` refuses a program that `compile()` did not make, or that changed after it was compiled.** Compile programs made by an older version again, and teach the agent again any tools it learned in a saved `agency agent` session.
- **If a program compiles another, pauses, and resumes on a different machine, both machines need the same `AGENCY_CHECKPOINT_KEY`.**
- **Some paused runs can't be resumed after upgrading**, because every function with a return type now gets a return schema, which changes the compiled code.

### Caller tools

- A program can lend its own functions to an agent it calls, for the length of the call: `connect(address, callerTools: [showWidget.partial(chatId: id)])`. The agent finds them in `caller.tools`. See the [guide](https://agency-lang.com/guide/connecting-agents.html).
- When the agent calls a lent function, its run pauses on `std::callerTool` until the caller runs the function and sends back the result. A policy that approves every effect needs a `propagate` rule for `std::callerTool`.
- A `connect` that lends functions raises `std::connectWithCallerTools`, so a rule for a plain connect doesn't approve it.
- A connection now keeps 100 paused runs, up from 8. Set `pausedRunLimit` to change it.

### `--agency-only`

- A `node_modules/agency-lang` folder beside the program is no longer loaded in place of the real package.
- `agency test --agency-only` ignores `distDir` in `agency.json`, so it runs the source it checked, not compiled JavaScript someone put beside it.
- Child programs, programs started with `spawn`, and the resume command a held run prints all keep the flag and its checks. An approved `setEnv` can't turn it off.
- A program can no longer change built-in objects such as `Array.prototype` for the whole process. The run uses Node's `--frozen-intrinsics`, and Agency's own function class is frozen too.

### Interrupts

- An interrupt in a loop now asks in every round. Before, the first answer could be reused for later rounds when the loop was inside an `if`, a guard, a fork branch, or a decorated function, or when a TypeScript helper called `agency.interrupt()` in a loop. You don't need to recompile.
- A `race` inside a loop no longer crashes on its second round.

### Safe Bash

- When the sandbox refuses part of a line that still exits 0, such as `git commit -m x; git log`, `safeBash` now returns the refusal instead of hiding it.
- A command can now commit in any worktree of the repo. A `git worktree add` combined with other commands on one line is refused before it runs.
- A command can no longer escape the sandbox by replacing a worktree's git folder or writing a submodule's config.

## Dec 24 2026 — v0.60.1

### Breaking

- **21 OpenRouter decision models are no longer recognised by name**, because smoltalk dropped them from its list. They are minor, lesser-known ones.

### Models

- `claude-opus-5-6`, `claude-sonnet-5-6`, and `gemini-helium` are now known models, with prices and limits. `setHiddenTools` keeps the prompt cache on the two Claude models.
- Web search on `gemini-2.5-pro` and `gemini-2.5-flash` is now priced per query instead of per prompt, to match how Google bills it, so reported costs may change.
- Three Gemini preview text-to-speech models are enabled again, since Google moved their shutdown to January 30, 2027.
- smoltalk is updated to 0.24.2.

## Dec 24 2026 — v0.60.0

This release is mostly about security. More of the standard library asks before it acts, and code you run in a child process is held to more of your program's limits.

### Breaking

- **`image`, `file`, and `audio` now ask before they attach something from outside your program.** A path raises `std::viewFile` and a URL raises `std::http::fetch`, so add a handler or a policy, including for a top-level constant. A symlink is refused, and data your program already holds raises nothing.
- **More standard library functions raise an interrupt, so calls to them need a handler or a policy:**
  - `removeModel` raises `std::remove`.
  - `downloadModel` and `registerLocalModel` raise the new `std::downloadModel`, unless the model is already on disk.
  - `aliasModel`, `unaliasModel`, and `refreshCatalog` raise `std::write` for `agency.json`.
  - `evalExtract`, `evalJudge`, `evalJudgeSuite`, `evalRecord`, `evalValues`, `evalOutputs`, and `finalEvalOutput` raise `std::read` for each log or run folder.
  - `compile` raises `std::read` for each local file the program imports.
  - `embed`, `embedMany`, `generateImage`, `mlxServerModels`, `mlxServerRunning`, and `refreshCatalog` raise `std::http::fetch` when you give them an address. `generateImage` also does for each input image given by its URL.
- **Connecting to an HTTP MCP server now raises `mcp::connect`, with the address in a new `url` field.** `agency agent` asks once per server, and in one-shot mode (`-p`) the server needs a policy rule. Rules saved for stdio servers still match.
- **MCP needs `@agency-lang/mcp` 0.0.7, and you need to log in to each OAuth server once more.** A login used to be saved under the server's name alone, so a different address using the same name could be sent it. It now belongs to the name and the address.
- **`--agency-only` no longer lets a program approve its own effects.** An effect your policy doesn't decide goes to you, even if the program says `with approve`. If the run can't ask you, the effect is rejected with a note on stderr. A scripted `approve` in a `.test.json` doesn't count either.
- **Relative paths in `sandbox.trustedModules` are now relative to the config file's folder**, not to where the process starts. If you use this setting, compile your files again.
- **Some paused runs can't be resumed after upgrading**, because the compiled code changed. This includes runs waiting on a shell approval in `safeBash`, and any run paused in a project that sets `sandbox.trustedModules`.

### Child processes

- `sandbox.restrictChildModelCalls: true` limits a child's model calls to your program's servers and API keys, and to data the child already holds. It is off by default. See the [guide](https://agency-lang.com/guide/handlers.html).
- A child started with `run` or `runFile` now gets its parent's capabilities and shell sandbox. Values you marked with `redact()` stay redacted in the child's logs.
- When a child is stopped, for example at its `wallClock` limit, the shell commands it was running are stopped too.
- `--max-time` now stops a child that is still running, and the run exits with code 3.
- A child now uses the model you set with `setLlmOptions`.

### Interrupts and resuming

- In `try f(g(x))` and `f(g(x)) with approve`, `g` no longer runs a second time when `f` pauses and is resumed. This often failed with a "Resume desync" error.
- `with approve`, `with reject`, and `with propagate` on an async call now also cover the calls in its arguments.
- A guard opened after a resume could get the same id as a restored guard, which let a block run past its limit. Guard ids are now unique.
- `try f(llm("..."))` now works, as do a checked cast or an `interrupt` in the arguments of a call under `with`.
- A `match` or an if-expression under `with approve`, `with reject`, or `with propagate` is now a clear parse error instead of a compiler crash.

### Attachments

- `attachmentFromBase64(data, mimeType)` makes an image or file attachment from data your program already has. It raises nothing and works in the browser.
- When an attachment is rejected, `llm()` returns the failure and sends nothing. It used to crash the program.

### Evals

- The cost cap, `eval.limits.maxCostUsd`, now stops an agent that is an `.agency` file. Before, it had no effect on those.
- A `count` grader takes `min` as well as `max`, so a test can require that a tool was called at least once.
- A failed setup command is recorded as a void run, so it no longer lowers the mean.
- One test with an unexpected trace id no longer aborts the whole eval run.

### Other

- The Bluesky connector uses `api.bsky.app`, because the old host now refuses requests. If you saved a policy rule for the old host, you'll be asked again.
- Policies no longer throw on an effect with a name like `constructor` or `toString`.

## Dec 20 2026 — v0.59.1

- Rename "gate" to "interrupt" for expected functions
- Fix a bug in `llama-server` where tools that are taken away still show up as available.

## Dec 20 2026 — v0.59.0

### Expected functions

Agency code can now declare a function it expects the host app to provide, and call it like any other function. See the [guide](https://agency-lang.com/guide/expected-functions.html).

```ts
expected def displayImage(path: string): Result<null>
```

- The app provides the function from TypeScript, by name: `nodeHost({ functions: { displayImage: { run: async ({ path }) => null } } })`. Unlike `emit`, the call returns a value, and an error thrown by the app becomes a failure.
- A function with no body is required, and a run throws `MissingHostFunctionError` if the host doesn't provide it. Give it a body to make it optional: the body runs when the host has no such function.
- The app can give a function a `gate`, an effect and a message, to ask for approval before each call. The declaration has to list the effect, as in `raises <app::openUrl>`, or the call is refused.
- Code run in a child process, with `run`, `runFile`, `runFunction`, or `learn`, can call the functions of the host that started your program. Programs started with `spawn` can't.
- A child process can approve its own call when your handlers and policy have no answer. If you run code you don't trust, set `sandbox.unansweredChildInterrupts` to `"propagate"`.
- `agency run`, `debug`, `test`, and `serve` provide no functions, so they refuse a program with a required one.

## Dec 20 2026 — v0.58.0

### Breaking

- **Memory is removed.** `std::memory` (`enableMemory`, `remember`, `recall`, `forget`, and the rest), the `memory` block in `agency.json`, the `memory` option of `llm()`, `agency.memory.*` in the TypeScript helpers, the `Memory` effect set, and `memoryTools` are all gone. `std::embedding` stays.
- **The embedding slot in `agency agent` is also removed.** It was only used for memory.

### LLM calls

- When the output limit cuts a reply off partway through a tool call, the tool no longer runs with half its arguments. The model gets a message saying what happened, and if it happens thrice in a row, it ends the `llm()` call.
- "Connection error." is now retried instead of failing the call.
- `reasoningEffort` now also supports `none`, `minimal`, `xhigh`, and `max`. On a local model, `none` turns thinking off.
- `temperature` now takes effect on OpenRouter, Gemini, Ollama, and Chat Completions.
- The OpenAI client now reports costs for cache writes correctly.

This is part of a big set of fixes and features added in smoltalk version 0.24.0.

### MCP

- MCP tools can take optional parameters. Calls that left one out used to fail with "Missing required argument".
- `.partial()` on an MCP tool now hides the bound parameter from the model, instead of telling the model it is still required.

### Local models

- Mistral 5 Nano and Flash added to the local model catalog.

### Other

- smoltalk is updated to 0.24.0.

## Dec 17 2026 — v0.57.7

Allow hosts to specify whether parents pass or propagate on their child processes' interrupts by default.

## Dec 17 2026 — v0.57.6

### Breaking

- **Stdlib agents no longer offer `saveDraft` to their model.** An agent that runs out of time or money now returns a failure unless its own code saved something. Reviewers no longer return findings the model saved partway through. To let a model save drafts, pass `extraTools: [saveDraft]`.
- **`researcherAgent` and `agencyResearcherAgent` lose `offerSaveDraft`.** Update any call that passes `fileLimits` by position, since it comes right after.
- **`SAVE_DRAFT_HINT` and `draftTools` are gone from `std::agents/lib/toolkits`.**

### LLM calls

- With OpenAI models, progress notes such as "I'm checking the docs." are no longer part of the answer. `onStream` gets them as `commentary` chunks, and the model still sees its own notes and web searches on later turns.
- A model that keeps saving the same draft with `saveDraft` is now refused, as it already was for other repeated tool calls.

### Agents

- The researcher no longer returns raw JSON when the model writes a note before its answer.
- `verifierAgent` and `agencyReviewAgent` take `failOpen: false`, which returns a failure when the model's review fails or doesn't finish. By default, that still looks the same as a clean review.
- The planner, the coordinator's review and writing agents, and the toolbox no longer report an unfinished review as a clean one.

### Other

- smoltalk is updated to 0.23.2.

## Dec 16 2026 — v0.57.5

- Add more information in some callbacks, such as the provider along with the model
- add `std::store`
- Some changes to make it easier for agents to process data related to another agent they're connected to.

## Dec 15 2026 — v0.57.4

Add onUsage and onLog callbacks

## Dec 15 2026 — v0.57.3

Give the sandbox a minimum age for new package versions

## Dec 15 2026 — v0.57.2

### Breaking

- **Background jobs now run inside the shell sandbox when the host has one.** They used to run outside it. This only affects you if you pass `sandbox` to `nodeHost`.
- **`startJob` and `startShellJob` have a new `outsideSandbox` parameter before `allowedDirs`.** Update any call that passes the file limits by position instead of by name.

### Shell sandbox

- `shellSandboxFor` and `shellSandboxHere` take `hosts`, a list of sites that sandboxed commands may reach, such as `registry.npmjs.org` or `*.example.com`. With no list, commands still have no network.
- `localPorts: true` lets a sandboxed command open and reach ports on your computer. That includes every other service listening on it, such as a database.
- `certificateService: true` lets a sandboxed command use the Mac's certificate service, which pnpm 12 needs to download packages. A command can use the service to get around the `hosts` list, so it is off by default.
- When a command tries a site that isn't on the list, the model is told which site was blocked. Your program can get the site from `onSandboxBlocked` on `nodeHost`, or from `blockedSites` on a job.
- `startJob` and `startShellJob` in `std::safeBash`, and `start` in `std::jobs`, take `outsideSandbox`, the reason to run a job outside the sandbox. It raises `std::bash::outsideSandbox`, as it does for `safeBash`.

### LLM calls

- `retryRejectedCalls: true` lets the model make a rejected tool call again in the same `llm()` call, and the retry raises its interrupt again. Pass it to `llm()` or `setLlmOptions()`. It is off by default, so an identical retry is refused.

## Dec 15 2026 — v0.57.1

### Breaking

- **A custom host's `files` needs a new method, `links`.** It returns the symlinks in a directory and where each one points. This only affects you if you pass your own `host` when you run a node from TypeScript.

### safeBash and grep

- File limits now cover a glob that matches a link to a refused file. `cat *.txt` is refused if one of the matches is such a link, and `grep token *.txt` skips the link.
- `grep x < notes.md` and `cat < notes.md` raise `std::read` for the file instead of the broad `std::bash`, and are checked against the file limits.
- A path that starts with `$PWD`, such as `grep -rn token $PWD` or `cat "$PWD/notes.md"`, is treated like the path it stands for. It raises the usual `std::grep` or `std::read` and is checked against the file limits.

### LLM calls

- `onLLMError` now gets the `model` and `provider` the failed call asked for, and `onLLMCallEnd` gets `provider`. `provider` is undefined when the call didn't name one.

### Agency tools for any agent

- `agencyCoderTools(settings)` in `std::agents/brains/coordinator/code` returns the tools that check, run, test and review Agency code, so you can give them to your own agent.
- `agencyDocs` in `std::agents/lib/toolkits` lets an agent look up the Agency docs through one small tool, instead of carrying every page list with each call.
- `reviewAgencyFile` in `std::agents/brains/coordinator/review` reviews an Agency file on disk, including its local imports.
- `writeAgencyFile` in `std::agents/brains/coordinator/code` has a separate writer create a new Agency file, and saves it only if it typechecks and compiles. If the save is refused, you get the draft back.
- `std::skills` exports `readDocsPage` and `briefListing`.

### Agents

- `reviewAgent` now gives a real review of Agency code. It used to report only parse and type errors. Each review now makes model calls, up to $2 and 5 minutes.
- `agencyCli` runs the `agency` executable only for read-only subcommands, such as `doc` and `effects`. For others, such as `lint`, it tells the model to use its shell tool.
- A rejected `agencyCli` command now returns the reason to the model instead of crashing.
- The Agency coder no longer fails when you pass it a tool with the same name as one it already has.
- The Agency coder checks its work with the project's own version of Agency, when the project has one installed.

## Dec 15 2026 — v0.57.0

### Breaking

- All greps are now either auto-approved or rejected, so the user does not have to manually answer any greps raised through Safe Bash.

### safeBash and grep

- More forms of grep raise `std::grep` instead of the broad `std::bash` interrupt: an unquoted `--include=*.ts`, long flag names, several `-e` patterns, `egrep` and `fgrep`, `-R`, `-m`, `-q`, `-L`, `-x`, `-a`, `-I` and `-5`.
- `git grep` accepts context flags, `-h`, long flag names, and a pathspec with a glob, such as `'lib/*.ts'`.
- A grep that safeBash runs through bash now leaves out files that the file limits refuse, and so does `git grep`. If it can't leave them out by name, the line fails and tells the model to use a plain `grep -rn`.
- A shell line with a grep inside a `for`, `while` or `if` is refused under a policy, because safeBash can't parse those. The model is told to write the steps separately.

### LLM calls

- `maxToolRejections` sets how many rejections in a row remove a tool for the rest of an `llm()` call. Pass it to `llm()` or `setLlmOptions()`. The default is still 5, and `0` never removes a tool.

## Dec 14 2026 — v0.56.5

Smoltalk upgrade to fix chatgpt subscription.

## Dec 14 2026 — v0.56.4

### Breaking

- **The git tools no longer run a repository's hooks, its `core.sshCommand`, the `ext::` transport, or a remote that is a local path.**

### LLM providers

- Adding support for a new provider, `openai-subscription`, which allows users to use their OpenAI ChatGPT subscription. It uses an oauth token, read through `OPENAI_SUBSCRIPTION_TOKEN`.
- A new callback, `onLLMError`, fires when an LLM call errors.

### Local models

- `agency local serve` was previously artificially limiting every model to 32,000 tokens of context. We now vary it based on the model's actual context. Note that llama.cpp needs to reserve memory for the full context ahead of time, so models with large context now take up much more memory, because a lot of it is reserved for the context itself. `mlx` does not have this issue, because it can request additional memory as the context grows.
- `GET /v1/models/{model}` returns a served model's `contextWindow`.

### Agents

- The coding agent and the researcher offer `remember` and `recall` only when memory is on.

### Other

- smoltalk is updated to 0.23.0.

## Dec 13 2026 — v0.56.3

Leave a hidden tool out of a request that does not offer it

## Dec 12 2026 — v0.56.2

### Breaking

- **`agencyAgent` loses its `learn` parameter, and `AgentSettings` loses `learn`.** To give an agent `learn`, add `learnTools()` (from `std::agents/lib/learnTool`) to its tools and send `learnPrimer()` with the prompt.

### Tools

- An `llm()` call's `tools:` can be a function. It is called before the first request and after each round, so a tool added in one round is offered in the next. The function can raise an interrupt, and a failure from it ends the `llm()` call.
- `setHiddenTools(fn)` in `std::thread` declares tools that a later `llm()` call may offer. On Anthropic models that support it, adding one of these tools keeps the prompt cache. Other models ignore the list.
- `offeredToolNames()` and `hiddenToolNames()` in `std::thread` tell a tool which tool names its call offers and its thread hides.
- `learn` is now an ordinary tool instead of a handoff that made a second `llm()` call.

### Other

- smoltalk is updated to 0.22.0.

## Dec 12 2026 — v0.56.1

Searches honour file limits

## Dec 12 2026 — v0.56.0

### Connecting agents

- A call to a connected agent has no time limit. It used to fail at 30 minutes, and an agent that asked for an approval after working for 30 minutes had it rejected. A call now fails only when the other agent sends nothing for 90 seconds, with "The agent at … stopped answering." `agency listen` sends a byte every 20 seconds while it works, so that happens only when the agent has died or the network has dropped.

## Dec 10 2026 — v0.55.0

### Breaking

- **Four `gh` posting commands in `safeBash` now ask a `std::github` effect instead of `std::exec`.** `gh pr comment`, `gh issue comment`, `gh pr review` and `gh issue create` ask `issueComment`, `prReview`, `prApprove` or `issueCreate`, so a saved `std::exec` rule no longer covers them. A line the new rules can't describe still asks `std::exec`.
- **`issueComment`, `prReview`, `prApprove` and `issueCreate` gain a `bodyFile` field,** as `prCreate` already has. Code that builds these payloads by hand must add it.

### safeBash and `gh`

- Posting with `gh` asks the same effects as the `std::github` tools, so an "always approve" answer can cover posting to one repository. The `recommended` policy approves none of them.
- When a post reads its text from `--body-file`, the approval question shows the first 500 characters of that file. The file is read only after its own `std::read` was approved.
- `gh run view`, `gh run list`, and `gh api` reads of a run, its jobs or a check run's annotations ask five new read effects: `runGet`, `runLog`, `runJobs`, `runList` and `checkRunAnnotations`. They are in `GithubRead`, and `recommended` approves them.
- `gh api` accepts `--jq`, and `--paginate` on a list such as a pull request's files.
- A `--jq` expression with string interpolation, such as `"\(.filename)"`, is checked like the rest of the expression instead of always being refused.

### Logs

- When several decision-model calls are batched into one request, `agency logs export` shows that request as one span instead of one span per call. The log records each call's request id as `decisionRequest`.
- `otlpSegments` is faster on a large log, because a turn left out by `skipKeys` or `since` no longer has every line hashed.

## Dec 10 2026 — v0.54.0

### Highlights:

- A connected agent can be run like a `run()` child: your handlers answer its interrupts, your callbacks see its events, and its spend counts toward your cost and guards.
- `agency logs export` sends a statelog to any OpenTelemetry backend, such as Langfuse, LangSmith, Datadog, Phoenix or Honeycomb.

### Breaking

- **`connect` refuses to send a key over plain `http://` to another machine.** Use an https address, or pass `allowHttp: true` when the network is private, such as a Tailscale network. Loopback addresses are unchanged.
- **Interrupts get a new `from` field**, for interrupts raised by other agents that we intercepted. Policies get a `from` field too – you can now write a policy for a specific agent. A policy rule with no `from.` key does not match another agent's interrupt, not even under `"*"`. Write a rule with `from.address`, `from.group` or `from.connection` to approve what a connected agent asks.
- **The `Connection` type gains `agent`, `scopes` and `groups`.** Code that builds a `Connection` by hand must add them.
- **`ConnectionStore` gains five methods.** A host with its own store must add them.

### Connecting agents

- `connect` takes `scopes: ["parent"]` to ask to run the other agent as a child. The other agent grants it through its policy or its owner, and only to a `verified` or `sameUser` caller. Read `connection.scopes` to see what was granted.
- With the `parent` scope, an interrupt that no handler settles surfaces to your user with the agent's own effect and data, and your run pauses with its own checkpoint.
- `groups` on `connect` labels a connection for your own policy rules. It is never sent to the other agent.
- An agent can say who it is. `agency listen --avatar <file>` adds a picture, `connection.agent` holds the name and description, and `getAvatar` fetches the picture.
- An interrupt from another agent carries `from`, which handlers can read as `intr.from`. Prompts show a line such as `From "Hawk" at http://mini.tailnet.ts.net:8700`.
- "Always" answers for another agent's interrupt save a rule pinned to that agent's address. An interrupt relayed through a child process is offered only "approve once" and "reject once".

### Logs

- `agency logs export` takes the same trace options as `agency logs traces`, plus `--endpoint`, `--header`, `--header-env`, `--no-content` and `--dry-run`. Each turn becomes one OpenTelemetry trace.
- `logExport` in `std::statelog` does the same from a program. Prompts and replies are left out unless you ask for them.
- `agency-lang/logs` exports `otlpSegments`, `sendOtlp` and `splitRequest`, for a host that sends as its log grows.

### Other

- smoltalk is updated to 0.21.4.

## Dec 10 2026 — v0.53.2

Ids that survive a rotation in statelog.

## Dec 7 2026 — v0.53.1

- **Serving an agent with `agency listen` now add it to the list of agents on this machine,** so other agents can find it.
- **A `chat` node must add its system prompt on every turn, with `ensureSystemMessage`.** The saved conversation of a chat connection no longer keeps system messages. Before, a prompt that changed each turn piled up. A `chat` node that adds its prompt only when `threadIsNew()` now runs with no prompt from the second message on.
- **`listAgents` and `askAgent` moved from `std::agents/brains/talktest` to `std::connect`.** `askAgent`'s first parameter is now `agent`.
- `std::connect` gets `connectByName`, `chat`, `listAgents`, `askAgent` and `talkRules`.

## Dec 6 2026 — v0.53.0

### Highlights:

- Agents can connect to other agents.
- Streams no longer wait on each other, and every `onStream` chunk holds an id for which call and thread it came from.

### Breaking

- **Module ids no longer depend on the folder you compile from.**
- **Two modules with the same id in one program is now a compile error.** The usual fix is an `agency.json` in the script's folder.
- **`onStreamLock` is removed.** Two `llm()` calls streaming at once now deliver their chunks interleaved, and you can tell them apart by `callId`.
- **A stream with nothing listening no longer prints to stdout,** and a provider error in that case now fails the call instead of returning an empty success.
- **An exported function run from outside a node now rejects an interrupt that nobody can respond to.** This covers `agency serve http`, `agency serve mcp` and `__invokeFunction`. Before, it failed with a confusing checkpoint error.
- **A top-level `def`, global, type or import named `_invokeOffered` or `_guard` is refused** with AG4002.

### Connecting agents

Agents can now talk to other agents. You can define two custom nodes:

- `public node tools(caller)` (note the `public`) returns an array of tools that other agents may call.
- `public node chat(caller, message)` - if an agent wants to send a generic chat message, it gets answered by this node. This node is optional.
- `agency listen <file>` starts an agent in a mode open to connections from other agents. Connections are currently made over HTTP.

- Both connecting to another agent and having another agent connect to you raise interrupts. Eg `connect` raises `std::connect` and returns a `Connection`.
- `tool(connection, name)` returns a function that raises `std::agentCall` on each call. You can call this like a regular function, or pass it in to an agent to use as a tool.
- `checkConnection` reports whether a connection is `"accepted"`, `"refused"` or `"unreachable"`.
- If agent A calls a tool on agent B, and that tool raises an interrupt, agent A never sees that interrupt. Agent B must respond to that interrupt. When a called tool raises an interrupt that no handler or policy settles, the owner is asked through `onUnansweredInterrupts` and `respondToInterrupts`, or at the terminal with `agency listen --interactive`. If neither is available, the interrupt is rejected.

### Streaming

- Every `onStream` chunk carries `callId`, `threadId` and `threadIdentity`. `currentThreadIdentity()` in `std::thread` returns the value to compare against.
- `setLlmOptions({ stream: true })` streams every later call, typed calls included.
- Tool calls that a client sends only in its final `done` chunk are no longer lost when streaming is on.

### Jobs

- `agency jobs output <id>` prints a job's output.
- `agency-lang/stdlib-lib/agentDriver/jobControl.js` exposes `sessionJobOutput`, `machineJobs`, `machineJob`, `machineJobOutput`, `stopMachineJob` and `removeEndedMachineJobs`, for apps that show background jobs and want a TypeScript API to access them.

### Safe Bash

- `test` and `[ … ]` ask about the files they check, so `test -d build || mkdir build` asks one `std::ls`.
- `git checkout -q`, `git switch -q`, and `git fetch <remote> <ref>:<branch>` into a new branch are recognized. The fetch adds an `into` field to `std::git::fetch`.
- `git clone` asks a new effect, `std::git::clone`, for https and `git@host:owner/repo` URLs only. Its "always" answer pins the host and the folder.
- `gh --jq` is allowed when its expression uses only fields, keys and an allowlist of data-shaping builtins. `gh` no longer reads flags after `--`.

### Fixes

- `agency local serve` adds a reply length only to chat requests. In 0.52.1 every local image and vision request failed with "max_tokens is not a setting of this server".

## Dec 3 2026 — v0.52.1

Export some types to satisfy the typechecker.

## Dec 3 2026 — v0.52.0

### Highlights:

- The file tools take one path, and an agent can confine them with `allowedDirs`, `allowedFiles`, `disallowedDirs` and `disallowedFiles`.
- Safe Bash recognizes `git worktree add`, `git push`, `git fetch` and `gh pr create`, so a policy can answer each one once per repository.

### Breaking

- **`read`, `write`, `edit`, `readBinary` and `writeBinary` take one `file` path in place of `filename` and `dir`.** So do the `std::agency` file tools, `readCapped` and the skills tool. A path can be absolute or relative, and `..` is resolved before the policy sees it.
- **A file question's `dir` is now the file's real parent folder.** A rule that is just `dir: /p`, with no `/**`, no longer covers files in subfolders. On macOS `dir` uses the on-disk spelling, so a rule saved in another case (`~/Code` for `~/code`) stops matching.
- **Policy folder rules now reach dot folders.** `{.,./**}` covers `.worktrees/x`, and a hand-written rule such as `/Users/me/**` covers `~/.ssh`. Check any rule saved for your home folder itself. A `.` rule in a run started in the home folder, or a folder above it, still does not reach dot folders.
- **`matchDotFolders` is removed** from the policy schema. Old policy files still load.
- **A program that runs with `with-writes` and binds no file limits now reaches `.git`.** Bind `disallowedDirs: ["**/.git"]` to keep it out, as `agency agent` does.

### File limits

- The four limit lists only ever refuse, and a refusal comes before any approval question. Paths and entries are compared by their real paths, and the disallowed lists ignore case. `FileLimits` and `NO_FILE_LIMITS` are exported from `std::index`.
- `safeBash`, `startJob` and `startShellJob` take the same lists, and check a line's file accesses before asking anything.
- Every stdlib agent that hands out a file or shell tool takes `fileLimits`, as do `agencyAgent` and `agencyCodingAgent`. `AgentSettings.fileLimits` and `fileLimitsOf` are new.

### Safe Bash

- New effects `std::git::worktreeAdd`, `std::git::push`, `std::git::fetch` (in a new `GitNetwork` set) and `std::github::prCreate`. A push runs as `refs/heads/<b>:refs/heads/<b>`, so a rule that rejects a push to `main` can't be dodged with `heads/main`.
- A line made only of `gh`, a recognized push or fetch, or a worktree add now leaves the sandbox without a failed first try. It still raises the usual `std::bash::outsideSandbox` question.

### Policies

- `with-writes` approves a worktree add in its folder, and is always built on `.`. Pushes, fetches and pull requests still ask.
- Writes, edits, git writes and the three new git effects get the folder step, so a write in `.worktrees/x` can save a rule for the repo.
- "Always approve when" on a folder that a rule must not cover whole, such as the home folder, now pins that folder alone with no `/**`.
- A hand-written `std::exec` list item `*` now matches an argument that starts with a dot, such as `.env`.

### Fixes

- `llm()` with an `any` or `string` result no longer returns the model's `{"response": ...}` JSON text as the answer. It unwraps the envelope.

## Dec 2 2026 — v0.51.1

Bump smoltalk to version 0.21.3

## Dec 2 2026 — v0.51.0

### Highlights:

### Breaking

- **Safe Bash now approves its own `std::bash::outsideSandbox` question,** so by default nobody is asked before a line leaves the sandbox. The command's own interrupts still get raised, and `outsideSandbox` interrupt can still get rejected.

### Logs

- A new entry point, `agency-lang/logs`, lets a TypeScript app read statelogs.
- `logTraces`, `logOutline`, `logSearch` and `logRow` in `std::statelog` take `olderLogs` and read them with it as one stream. Existing calls are unchanged.
- A trace record now has `title` and `firstMessage`, so `agency logs traces --json` and `logTraces` show a chat's title.
- Reading logs is faster: a trace's digest is now computed only when something needs it, which was up to 40% of a read.

### Local models

- Bug fixes for serving GGUF models: `agency local serve` merges all system messages into one at the front, drops `response_format` while a tool may be called, and passes the thinking budget on to `llama-server`, so `reasoningEffort` now works.
- A request that names no reply length now gets the server's `--max-tokens`, on every backend. With no budget given, a GGUF model's thinking is held to half the reply.

### Fixes

- A tool's `timeTaken` in `onToolCallEnd` and the statelog now counts the work done before an approval as well as after it. The time spent waiting for the approval is still not counted.

## Dec 1 2026 — v0.50.0

### Highlights:

- Several apps can share one `agency local serve`: load and unload models while it runs, over HTTP.
- `agency local serve` can serve GGUF chat models through llama.cpp's `llama-server`.

### Breaking

- **`agency local serve` now takes model names or a JSON serve file (`--file serve.json`), plus `--port` and `--log-prompts`.** The other flags (`--lazy`, `--draft`, `--vlm`, `--embedding`, `--max-tokens`, `--python` and the rest) are gone; set them per model in the serve file.
- **`serve()` in `agency-lang/local` takes a config object, `serve({ models: [...] })`,** instead of an array, and the port moves into that config. `ServeHandle.load` now resolves with the served name.

### Local models

- A serve file lists models, each with its own `kind`, `backend`, `vlm`, `lazy`, `draft` and reply limits. One strict schema checks it and names the bad field, such as `models[2].backend`.
- `POST /v1/agency/load` adds a model to a running server, and `POST /v1/agency/unload` frees one. Unload answers 409 while a request is using the model, so one app never ends another app's request.
- GGUF chat models run on `llama-server`, behind the same front door as MLX models, and apps reach them through the `mlx` provider. A GGUF model from Hugging Face is served as `org/repo:QUANT`.

## Nov 30 2026 — v0.49.1

pnpm and swift build now run inside the shell sandbox.

## Nov 30 2026 — v0.49.0

### Highlights:

- A shell sandbox on macOS: Safe Bash, `exec` and the local git tools can run inside a Seatbelt profile that writes only to one folder and has no network.
- Deeply nested `match` expressions no longer take exponential time to compile.

### Breaking

- **Every Safe Bash question but `std::env`'s now has a `sandboxed` field**, false with no sandbox. A program that compares a question's whole `data` sees it.
- **A `/local` pick in `agency agent` is now remembered,** so new sessions start with it, as they do with a `/model` pick.

### Shell sandbox

- `nodeHost({ sandbox: shellSandboxFor(folder) })` runs Safe Bash's shells, the `exec` tool and the local git tools inside a Seatbelt profile that can write only in the folder and temp folders, and has no network. Safe Bash's questions for a sandboxed step carry `sandboxed: true`, and `withSandboxRule(policy)` adds the rule that approves them.
- `safeBash` takes `outsideSandbox`, the model's reason to run a line outside the sandbox. It raises `std::bash::outsideSandbox` first, which the `recommended` policy approves.

### Local models

- A GGUF download now reports its progress through `onEvent` with the same events as an MLX download, so an app can show it. `agency local download` prints one kind of progress for both backends. This needs smoltalk-llama-cpp 0.10.0.
- `/local` is now kept in the session's model choices, so `/preset save` saves it and the last settings keep it. `/model <chat model>` switches back to hosted.

### Fixes

- **Collecting a body's variables now takes one walk,** instead of one per nesting level. Before, a `match` nested `d` levels deep took about `2^d` time to compile.
- `/model router=…` (or `image=`, `embedding=`) on a local session no longer swaps the local chat model for a hosted one.

## Nov 29 2026 — v0.48.3

Agent: one chat model; drop the reasoning slot and the model pin.

## Nov 29 2026 — v0.48.2

Allow users a way to go back to no-preset.

## Nov 28 2026 — v0.48.1

Let users modify any brain's main prompt, and `learn` more tools to its main agent.

## Nov 28 2026 — v0.48.0

### Highlights:

- Named policies: keep several policies in `policies/<id>.json` in the agent home, and pick one with `--policy <id>`.
- A program that starts its own run, such as Perry, can give it trusted runtime config with the new `hostConfig` option.

### Breaking

- **A `.` in a policy's `target`, `src`, `dest` or `cwd` pattern now matches the run's folder,** as it already did in `dir`. Before, it matched nothing. This holds for approve rules too: `{ "target": "./build/**", "action": "approve" }` now approves removes under the run's `build/`.
- **`--policy X` now looks for `<agent home>/policies/X.json` before it tries `X` as a path.** This applies to `agency agent`, `agency run` and `perry -p`.
- **`agency agent -p`: a reply the end check calls "blocked" now gets one more turn** with the message "No one will reply to you. Decide yourself and continue, or say what makes the task impossible." A second blocked reply ends the run. Eval runs that hit this are not comparable with earlier ones.

### Policies

- **Named policies live in `policies/<id>.json` in the agent home,** with an optional name and description in `<id>.meta.json`. `agency agent --policy` with no value lists them, and `--policy default` means the same as no `--policy`.
- With a named policy, a saved session gets its own copy and its "always" answers go to the copy, as they do for a policy given by path.
- The built-in policies now guard `policies/**` the way they guard `policy.json` and `session-policies/**`.

### Running a program

- **A run takes `hostConfig`,** runtime config from the program that starts it, such as a provider pin read from a file on its command line. It applies the `client.*` fields that the `config` option drops, and it is trusted like `logFile`.
- **`agency-lang/config` exports `runOptionsFromFlags`,** which turns `--max-cost`, `--max-time` and a `--config` file into the options a program gives a run it starts. It refuses config fields a running program cannot take, and its budget beats an inherited `AGENCY_MAX_COST` or `AGENCY_MAX_TIME`.

### Agent

- The end check (`finishUnfinishedTask`) now takes the caller's turn as a block, so a program with its own turn and tools can use it.

### Fixes

- **A command agent's trace reaches the eval even when the program names its own log file.** A host's `log.logFile` override (from `AGENCY_CONFIG_OVERRIDES` or a parent run) now beats a run's `logFile` option.

## Nov 27 2026 — v0.47.0

### Highlights:

- Workflows can branch with `match` steps and loop with `each` steps.
- Time limits now count time spent waiting on a model, so `--max-time` and the subagents' time budgets fire as they should.

### Workflows

Added conditionals and loops to workflows through `match` and `each` steps.

### Evals

- **New `"gradeWhenAgentFails": true` in `test.json`** runs the test's graders on a run that stopped early (an error, the time limit, or the cost cap), as long as it left a trace.
- **New `eval.limits.memoryMb` config** sets the agent's memory limit, which was fixed at 512 MB. For `--agent-cmd` agents it also applies to every Node process the agent starts.
- **`runs list` and the runs explorer now score a run whose must-pass gate failed as 0,** instead of showing it as not graded or showing its raw weighted mean.

### Agent

- **New trial brain `learntest`** (`agency agent --brain learntest`) is the minimal brain plus a `learn` tool, which turns functions from an Agency file into tools when the model needs them.
- The learned-tool records moved to the new `std::agents/lib/learning` module so that stdlib brains can use them.

### Fixes

- **A `return` no longer pauses the time limit's clock.** A callback that returned just before a model request left the clock paused for the whole request. Waits for a person (`input()`, interrupts) still pause it.
- A def named `valueOf` or `toString` no longer crashes the compiler.
- `agency fmt` no longer writes `{ "$ref": "x" }` as `{ $ref: "x" }`, which does not parse.
- **A `thread` block inside a loop now starts a fresh conversation every round.** Before, every round reopened the first round's thread, so an `llm()` call in round 10 resent rounds 1 to 9. `session:` and `continue:` options are now read every round, so `thread(session: "review-${file}")` opens one session per file.

## Nov 25 2026 — v0.46.0

### Highlights:

- Statelogs are much smaller.
- Evals can be run and graded in a single command. This was added so they could be run and graded in one go inside a hosted Docker container.

### Breaking

- **A statelog no longer logs each call's whole conversation.** A thread's later calls log how many messages they kept and only the new ones, with a full copy every 50 calls. Agency's own readers (the logs viewer, eval, `std::statelog`, `agency remote logs`) rebuild the full list, but code that reads `promptCompletion.messages` straight from the file will not.
- **`handlerDecision` events no longer carry the interrupt's `data`,** only its `effect` and `message`. The `interruptResolved` event still has the data.
- **An eval's `command` graders now run one at a time, in file order,** instead of all at once, so two builds in one workdir don't collide.
- **A failing `command` grader's feedback is now the end of its output,** where a build prints its error, instead of the first 2,000 characters.

### Statelog

- A session with N model calls used to log about N²/2 messages. On one 97 MB agent log, the messages drop from 84 MB to about 4.6 MB. Each interrupt's payload is also logged once instead of once per handler.

### Evals

- **New `setup` in `test.json`:** a shell command run in the workdir after `files` is copied and before the agent starts, such as checking out a repo and installing its dependencies.
- **`agency eval run --grade` grades each test as soon as its agent finishes,** in the workdir the agent used.
- **New `eval run` flags `--batch <id>` and `--trial-number <n>`,** plus `eval ls --json` and `runs list --json` for tools that read tests and results.
- **A command grader that times out now kills everything it started,** not just its shell.
- **New package `@agency-lang/eval-daytona`** runs each eval test in its own Daytona container with `agency-eval-daytona`.

### Local models

- **New catalog entry `bonsai-2.5-27b`,** PrismML's ternary Qwen3.8 27B in a 7.7 GB file. A catalog entry can now name a single GGUF file instead of a quant tag.

## Nov 24 2026 — v0.45.4

Harbor import: agent names, Pi runs, and end times from the trace.

## Nov 24 2026 — v0.45.3

### Breaking

- **`repl()` in `std::ui/cli` no longer takes a `tokens` argument,** and `setReplJobsSource` is gone from `agency-lang/stdlib-lib/cli.js`.
- **The `agency-lang/agent-session` export is removed.**

### Agent

- **`agency agent` uses a plain REPL again,** instead of using interrupts to get user messages.
- **New `image` model slot** lets users pick the model for generating images. You can use `--model image=google/gemini-3.1-flash-image`, `/model image=...`, or `slots.image` in a preset. You can now use `image=off` and `judge=off` to clear those slots.
- The agent sets its session title as its trace's title.

### Statelog

- **New `setTraceTitle(title)` in `std::statelog`** gives the current trace a short title.

### Compiler

- **Compiled code no longer holds the absolute path of the machine that built it.** An imported name read as a value named its module by absolute path, and now uses the path relative to the folder the compiler ran in.

## Nov 24 2026 — v0.45.2

- Add `eval upload --results-only` to send a trace digest instead of the events

## Nov 24 2026 — v0.45.1

- Tools to import Harbor results as Agency eval results.
- Export the agent's compiled modules to programs outside the package

## Nov 23 2026 — v0.45.0

safeBash can use a judge model to refuse complex lines, globs ask narrow questions, and the agent gets a scratch folder.

### Breaking

- **`RunSummary.models` (from `agency-lang/eval`) is now a list of usage entries,** one per model and reasoning level, instead of a list of model names.
- **A resumed agent session that has its own policy no longer picks up the reject rules from your saved `policy.json`.** It now runs under exactly the policy it started with, as its first sitting did.
- **`modelOptions` moved from `std::agents/brains/settings` to `std::llm`.**

### safeBash

- **An optional command judge can refuse a broad line as too complex to review,** before its `std::bash` question is asked. Turn it on in `agency agent` with `--model judge=openrouter/jev-1.14`, or from code with `safeBash(cmd, commandJudge: {...})`. The judge never approves anything, and it is skipped when a policy rule already answers the line.
- **A glob in a file name asks the command's narrow question about its folder,** instead of `std::bash`. For example, `grep -rn hello lib/*.ts` asks `std::grep` for `lib`. A command with a glob runs with `--` before its paths, and a verb like `uniq` that limits its file count refuses a glob.
- **`grep -rn x lib/missing.ts` asks `std::grep` for the missing file,** the same question `grep -n` already asked, instead of `std::bash`.

### Policies

- **A reject or propagate rule now also matches a value that, read as a bash glob, could name the rule's text.** So a reject rule for `secrets.json` still catches `cat config/*.json`. Approve rules match as before.
- **New `runPolicy()` in `std::policy`** returns the run's root policy.

### Agent

- **Each agent run gets a scratch folder for temporary files** under the agent home, named in its project context. The `recommended` and `with-writes` policies approve file writes in it, so `pnpm test > <scratch>/out.log; tail <scratch>/out.log` asks only `std::exec`.
- **`agency agent -p --max-time` exits right after its reply,** instead of waiting until the time limit runs out. The same fix stops `agency serve` from keeping a timer alive after each invocation with a time limit.

### Evals

- **Eval run summaries report tokens and cost per model and reasoning level, plus the benchmark name.** Each LLM call now logs its reasoning level, and `batchUsage(runs)` sums a batch.
- **A run can end `void`,** meaning it failed for reasons outside the agent and is left out of accuracy. A run that ends some other way than `ok` now keeps its graded score instead of always counting as 0.
- **`agency eval upload` splits requests to stay under statelog's 5 MiB limit,** and refuses a run with a single oversized event before sending anything. Before, large runs failed with HTTP 413 and left a partial trace.

## Nov 22 2026 — v0.44.2

"Always approve when" for a `std::exec` question now asks how much of the command to cover and which folder.

### Breaking

- **`subcommand` is gone from the `std::exec` question.**
- **A string pattern against a list field now means "every item matches".** It used to compare the comma-joined text.

### Policies

- **A policy rule's `match` value may be a list.** `{ "command": "pnpm", "args": ["run", "agency", "**"] }` approves `pnpm run agency` followed by anything. A last `**` stands for "0 or more items".
- **"Always approve when" on a `std::exec` question asks which commands and which folder to cover,** from the exact command down to the program and its first argument. Before, it saved a rule for the program and first argument in every folder, so "always approving" `python3 -c '…'` approved any Python code anywhere in perpetuity.
- **New effect tag `@alwaysPrefix(field)`,** which pins the leading items of a list and has the prompt ask how many. `std::exec` uses it for `args`.
- A pattern longer than 65,536 characters is refused by `validatePolicy`.

### safeBash

- **A command after `cd x && a;` asks the narrow questions it would ask anywhere else,** instead of `std::bash`. If bash would skip the `cd` because an earlier command failed, safeBash stops the line before the next step instead of running it in the wrong folder.
- **The `exec` tool runs in, and reports, an absolute folder.** An empty `cwd` now becomes the run's folder before running, so `allowedPaths` is checked against it.

### Agent

- **A reply that says it stopped to call a tool but has no tool call is retried,** up to two times, with a note asking for the call again. Some local model servers, such as mlx_lm, drop a tool call they cannot parse, which used to end the task with an empty answer.

### Other

- `agency local download` prints a short message when a download fails, instead of a stack trace and a long signed URL. For a 401 or 403, it explains that rerunning resumes the download and mentions `HF_TOKEN`.

## Nov 22 2026 — v0.44.1

safeBash runs more commands itself, with no shell.

### Breaking

- **`withCancelNote` in `agency-lang/stdlib-lib/agentDriver` is replaced by `cancelNote`.**

### safeBash

- **A command safeBash can run itself (eg `echo`, `grep`, `cat`, `head`, `tail`, `cd`) now runs in process even if it's part of a pipeline.** In `pnpm build; cat notes.txt`, bash runs `pnpm` and the read tool runs `cat`. Lines like `cd lib` and `echo a && echo b` no longer raise `std::bash::readonly`.
- **A pipeline runs with no shell when every stage can,** as in `cat notes.txt | grep TODO | head -3`. `grep -rn x node_modules | head` now asks `std::grep` instead of `std::bash`. Anything else, such as `sort`, `wc`, or a program, sends the whole pipeline to bash as before.
- **`2>/dev/null` on such a command is dropped,** so `grep -rn x lib 2>/dev/null` runs in process. Other redirects still go to bash.

### Agent

- **A reopened session, and session search, show only what you typed and the agent's replies.** Before, they also showed anything we may have added to a user's message: extra context for example, or `!` output, expanded slash commands, subagent messages, or a compaction summary. A compacted session now reopens with its whole conversation.

## Nov 21 2026 — v0.44.0

Lots of safeBash updates!

### Policies

- THe `recommended` policy now approves `std::env` for ten common env vars that don't hold sensitive info, such as HOME.

### Agent

- **After a compaction, we tell the model the current folder again**, if the session has moved since it started. Before, the summary dropped it.

### TypeScript API

- **A front-end can move a running session to another folder** by answering the session core's pause with `{ kind: "folder", cwd }`. The driver reports the move as `{ type: "moved", from, to }`.

### Other

- `frontmatter()` in `std::markdown` reads only the header, so starting an agent session no longer parses every bundled doc. That step drops from about 640 ms to 8 ms, which will make the agency agent start faster.
- Two new MLX models in the local model catalog: `inkling-2-mini-mlx` and `glm-5.3-flash-mlx`.

## Nov 20 2026 — v0.43.3

### Breaking

- **`cp`, `mv`, and `ln` now ask `std::bash`,** so a saved `std::exec` rule for them stops matching.
- **Under a preset, `/model` and effort changes no longer carry over to new sessions.** Use `/preset save` to keep them. With no preset, changes still carry over.

### safeBash

- **`grep` run through bash asks `std::grep` for each path,** and reads only the files the grep tool would read.
- **Git reads such as `rev-parse`, `merge-base`, `ls-files`, `git grep`, and `worktree list` ask a narrow effect.** `--no-pager` and `-C <dir>` work with them.
- **Quiet commands such as `pwd`, `which`, and `date` ask the new `std::bash::readonly`,** which is in the `Shell` set. `timeout N cmd` asks what `cmd` asks, and output-only settings such as `NO_COLOR=1` may come before a command.
- **File commands ask narrow effects.** `mkdir` asks `std::mkdir`, `touch` and `tee` ask `std::write`, and `sed -n N,Mp`, the checksum tools, and `file` ask `std::read`.
- **A later command may name a file or folder the line itself made,** as in `pnpm test > out.txt; tail out.txt` or `mkdir -p out && ls out`.
- **`$?` parses,** so `pnpm test; echo "exit=$?"` asks only `std::exec`.
- **A `cd` on the right of `&&` moves the line into that folder,** as in `mkdir -p build && cd build && cmake ..`.
- **After a command that can replace files, such as `git checkout` or `git stash pop`, a later command that names a path asks `std::bash`.** Before, a checkout could swap a file for a link out of the repository before `cat` read it.
- **`rm` refuses a path with a `..` after a symlink,** such as `rm -rf link/../build`.

### Agent

- **Picking or saving a preset re-reads `settings.json`,** so it sees a preset another session saved. Under the `minimal` policy, a pick now asks first.

### TypeScript API

- **The session core's pause reports `presetChanges`,** one line for each field the session changed from its preset. The driver reads it as `PauseData.presetChanges`.

### Other

- Upgrade tarsec to v0.6.1.

## Nov 20 2026 — v0.43.2

Agency agent: new chats start with the last settings you chose.

## Nov 19 2026 — v0.43.1

When agency-lang scripts run `node`, they use the `node` they were started with.

## Nov 19 2026 — v0.43.0

`agency agent` now runs its sessions on the shared session core, the same one other front-ends use.

### Breaking

- **Sessions saved by earlier versions of `agency agent` can't be resumed.** The picker and `--continue` leave them out, and `--resume <id>` says why.
- **The note `/jobs stop` leaves for the model no longer carries the job's output.** The model reads it with `jobOutput`.

### Agent

- **A session is saved at every pause,** including while it waits on an approval. A session closed at an approval asks it again when resumed.
- **A session started with `--policy`, `--approve`, or `--reject` keeps that policy.** "Always" answers are saved with the session, and flags given at resume are laid on top.
- **Esc stops the background jobs the cancelled turn started.** Before, they kept running with nothing able to stop them.
- **`agency agent -p` runs through the session core** and offers no job tools.

### TypeScript API

- **New `onJobStarted` in `InvocationOptions`:** a run tells its caller of each job it starts.
- **The session driver reports `turnJobsDropped`** when a turn that started jobs is dropped, and `stopDroppedJobs` stops them.
- **`repl()` takes a `tokens` callback,** and `setReplJobsSource` points its job watch at another run's jobs.
- **Two new session core answers, `local` and `capabilities`.** A pause also reports the capability profile.
- **`cliPolicyHandler` takes `answersOnly`,** which saves only the rules that "always" answers add.

### Other

- Upgrade smoltalk to v0.21.2.

## Nov 19 2026 — v0.42.1

### Breaking

- **A job started with `startJob` keeps running after the program that started it ends.** It runs until it exits, reaches `maxMinutes` (60 by default), or is stopped with `stopJob` or `agency jobs stop`.
- **`startJob` is refused inside a `run()` subprocess,** the same way `spawn` is.
- **A job's output is saved in `~/.agency/jobs/` until you run `agency jobs clean`.** Before, it lived in memory and went away with the run.
- **`getSecret` in `std::auth/keyring` fails when the keyring can't be read.** It used to return null.

### Jobs

- **Each job runs in a process of its own,** with its output saved in `~/.agency/jobs/<id>/`. A resume in another process picks up reading the output where it left off.
- **New `agency jobs` command** lists, stops, and cleans up the jobs on the machine.
- **`std::jobs` gains `shellJob`, `start`, `status`, `output`, and `stop`.**

### Agent

- **The agent reads model API keys from the system keyring.** Save a key under the service `agency-lang`, with the variable name (such as `ANTHROPIC_API_KEY`) as the account. A key in the environment still wins.
- **New `--brain scripttest`,** a trial brain that adds tools for writing and running Agency programs to the minimal brain.
- **The agent no longer asks before scanning its own learned skills and tools.**
- **`/model` refuses a model whose provider it doesn't know.**

### TypeScript API

- **New session driver in `agency-lang/stdlib-lib/agentDriver`,** so other front-ends can start, resume, approve, save, and load an agent session the same way.
- **A session keeps the policy it was started under,** even when another front-end resumes it.
- **New `_resolveRunPolicy` in `agency-lang/stdlib-lib/runPolicy.js`** turns `--policy`, `--approve`, and `--reject` flags into a policy, the same way `agency run` does.

### Fixes

- **Security: saving a secret to the macOS keychain no longer puts it on the command line,** where other users could see it with `ps`.
- **Reading a secret from the macOS keychain returns the exact value.** Before, some values came back as hex.
- **A failed keyring read no longer replaces the OAuth encryption key.** Before, it made every saved token unreadable.
- **`run()` writes compiled programs under `~/.agency/tmp/`,** not inside the agency-lang package, so it works when the package folder is read-only.

## Nov 19 2026 — v0.42.0

Extract a common core from the agency agent for other agents to share.

## Nov 17 2026 — v0.41.3

Add highlightTokens and diffTokens to std::syntax.

## Nov 17 2026 — v0.41.2

Specify log file location when running the node thru TypeScript.

## Nov 17 2026 — v0.41.1

You can now set a cwd for a node when running it thru TS, by modifying the host.

## Nov 17 2026 — v0.41.0

Highlights:

- `spawn` starts an Agency program as a new process
- The Agency agent can now connect to MCP servers
- Add support for `cd` to safebash.

### Breaking

### Spawn and attach

- **New `spawn` in `std::agency` starts an Agency file as a separate process that outlives its caller.** It has its own policy, cost and time limits, and trace.
- The spawned process runs in detached mode by default. You can attach to it using the new `agency attach <pid>` command.
- **New `agency run` flags:** `--detach <file>` runs the program in the background and prints its pid, `--messages <file>` seeds its first thread, and `--name` sets the process title (useful for finding detached processes in `ps`).
- A run can start at most 500 programs, five levels deep.

### Agent

- **New `/mcp` menu.** It lists each MCP server with its status, and lets you log in, log out, reconnect, and see its tools.
- **Bugfix: `--model` picks the provider based on the model name.** This always worked for `agency run`, but not for `agency agent`... `agency agent --model claude-sonnet-5-5` used to send the request to OpenAI.

### Safe Bash

- **Add support for `cd`**. Many bash commands that an agent writes involve a `cd`, and they currently all get surfaced to the user for approval, leading to approvals galore. A `cd` now sets the agent cwd.

### TypeScript API

- **`promptOptions`, `resolvePromptOption`, and `promptContext` are exported from `agency-lang/runtime`,** so a TypeScript program can offer the same approval options as `agency agent` and save the same rules. Not to be confused with `respondToInterrupts`, and other built-in functions that are for responding to interrupts – These new functions are specifically useful if you are building a user-facing agent using agency, and want an easy way to display information about an interrupt for the user to respond to.
- **`respondToInterrupts`, `resumeFromCheckpoint`, and `rewindFrom` take `callbacks` at the top level,** the same way a node call does. A resume that passes no callbacks still calls none.
- **Bugfix: Generated modules import `RunNodeResult`,** so a TypeScript caller gets a typed result from a node instead of `any`.

### Local models

- **Fourteen new models in the local catalog,** including GLM-5.3 Flash, Qwen3.8-Flash-Next, DeepSeek-V4-Flash, Qwen3.8-27B, and Granite 4.2.
- **Each GGUF model downloads into a folder of its own.** A model split across several files now lists as one row, and `agency local remove` deletes all of its files. Models downloaded before this version still load.

### Fixes

- **Security: `gitDiff` can no longer print a file outside the repository.**
- **A resume in a new process sets up `static` values.** Before, the first read of a static after the resume threw an error.
- **`agency agent` finds a global install of `@agency-lang/mcp`.** Before, `/mcp` said the package was not installed.

## Nov 15 2026 — v0.40.0

Highlights: the Agency agent is now a stdlib function, `agencyAgent`. Also background jobs and a clearer approval prompt. Finally, the Agency coding agent uses fewer tokens.

### Breaking

- **`bash` and `exec` stop a command after 2 minutes by default.** Pass `timeout: 0` for no limit.
- **The stdlib coding agent has 14 tools, down from 42.** The git tools, `ls`, `glob`, `grep`, `exec`, and the Wikipedia tools are gone, because `bash` and `fetchMarkdown` cover them.
- **No stdlib agent offers the `question` tool.** `communicationTools`, `askUserHint`, and `ASK_USER_HINT` are removed.
- **`glob` and a recursive `ls` skip files that `.gitignore` ignores.** Pass `respectGitignore: false` to see them. If you specify a gitignore'd folder specifically though, it will still get searched.
- **A failed `safeBash` command returns plain text, not JSON.** The text is stdout, then stderr, then a last line such as `Command exited with code 2`.
- **`shellTools()` and `codingFileAndShellTools()` no longer include `readSpill` and `grepSpill`.** We've switched to a design where we print the path to a file for the agent to read, and we'll create the file if the agent decides to read it. This pattern is more familiar to models than `spill` tools, which they struggled with.
- **A `gh api` line that `safeBash` does not recognize asks `std::bash`,** not `std::exec`.
- **`agency agent` sessions saved before this version cannot be resumed.**

### Agent

- **New `agencyAgent` in `std::agents/agency`** lets you run the Agency agent from your own code.
- **New `--brain minimal` runs one coder with `read`, `bash`, `edit`, and `write` and a short prompt**.
- **Background jobs.** `startJob` starts a shell command and returns at once, and you can use `jobOutput`, `stopJob`, and `listJobs` in `std::jobs` to read and stop it. In the agent, `/jobs` lists jobs or stops one.
- Nicer looking approval prompt, and the chance to widen the approval when reading a specific file, to one of the parent dirs.
- **Slash commands can take arguments,** and you can hit tab to fill in the highlighted command.
- **The output token cap comes from the model,** not a flat 20,000. An unknown model gets 64,000, and Anthropic and MLX stay at 20,000.
- Much much shorter prompt for the coding agent.
- `read` stops at 2,000 lines when the model gives no limit, and `write` always overwrites.
- **A failing bash command comes back to the coder as a normal result, not a failure.** There are legitimate reasons a bash call may return a non-zero exit code, like a failed test run. These should not count as a tool failure.
- **The tool loop removes a tool only after 10 failures in a row,** up from 5 in the whole conversation. A failed `edit` no longer removes `edit`. Without this and the above change, if tests failed 5 times in a row, we'd remove the bash tool, which was ridiculous.

### LLM

- **A reasoning model gets its own reasoning back on the next request.** This made the agent faster and cheaper. Great optimization.
- **A reply that the output limit cut off before it held any text is retried.** This can happen if the reasoning uses up all the output tokens. We retry with a note asking the model to reason more briefly. After two retries the call fails.
- **A `@param` line in a docstring becomes that argument's description in the tool schema.**
- An optional parameter is marked optional in the tool schema.

### Safe Bash

- **`gh` support in safebash.** `gh` reads run with no prompt under `recommended`. `gh pr view`, `pr diff`, `pr checks`, `pr list`, `issue view`, `issue list`, `search issues`, and `gh api` reads of pull requests and issues ask the matching `std::github` effects.
- **A command has a time limit, 120 seconds by default,** and stopping it stops everything it started.
- **`rm` and `rmdir` ask `std::remove` for each path,** like the `remove` tool. They are refused for the root dir, the home folder, and the cwd.
- **Long bash output keeps its end.** We used to show the model the start, but for bash, the end is more useful. We show up to 2,000 lines or 50,000 characters, and the rest can be read as spill (see spill change above).
- **A failed `agency` command ends with its exit code line,** like any other command.

### Standard library

- **`write` and `writeBinary` create the folders their path needs,** under the same `std::write` approval.

### Fixes

- **`agency policy gen -p existing.json` loads the existing policy.** It always started from an empty one before.
- **`make` no longer runs out of memory on Node 26.** tarsec 0.6.0 parses large files with far less memory.

## Nov 10 2026 — v0.39.2

- **A decision call now sees tool results in its state,** each with the name and arguments of the call it answers. Before, tool results were left out. This means a tool result can now reach the decision provider, so run the decision call in its own `thread` if the thread holds results that should stay local.
- Fix memory use in local models hosting: free a finished request's share of the batch, so 16 requests at once to a 27B model stay under 40 GB.

## Nov 10 2026 — v0.39.1

- Fix memory leak in local models hosting: stop cache_arrays from keeping each step's arrays alive.

## Nov 10 2026 — v0.39.0

Highlights: `async` keyword, lots of bugs fixed, better support for decision models, Agency agent uses Jev to route messages quicker.

### Breaking

- **The to-do tools are gone.** `todoAdd`, `todoUpdate`, `todoWrite`, and `todoList` are removed from `std::agent`, and `whatIAmDoing` and `planningTools` from `std::agents/lib/toolkits`. This should make the agency agent faster.
- **A decision answer's `confidence`, `probabilities`, and `legend` may be `null`.**
- **`eval` and `Function` are a compile error in every program** (AG4014), not only under `--agency-only`.
- **A statement must be the last thing on its line.** Text after a complete statement, as in `const x = 1.2.3`, is now a parse error.
- **A `def`, a `node`, or an import named `raise` or `interrupt` is a parse error.** A call to such a function used to compile to an interrupt.
- **The `sync` and `await` prefixes are gone.** Write `x` where you wrote `await x`.
- **A type alias that a module uses without importing it is an error** (AG1034).
- **`agency eval run` treats an entry node that returns a failure as an error,** and graders no longer receive the failure as the agent's output.

### Language

- **`async f()` runs the call beside the statements after it,** and the block waits for it at the first use of its value or at the end of the block. An interrupt inside the call pauses and resumes like one in a `fork`.
- **`raise` can be written as a value, like `interrupt`,** as in `const msg = raise interrupt("How do you feel?")`.
- **An interrupt nested inside a larger expression now works,** as in `const labelled = label(interrupt ask("How do you feel?"))`.
- **`llm()` takes `type: "decision"` or `type: "text"` per call,** so a model the catalog does not list as a decision model can answer a typed question.
- **`try llm(...)` returns the reply in its success.** It used to return `undefined`.
- **Every statement inside a handler function now runs,** including a nested `with approve` and a second interrupt from the same statement. Before, some were skipped, which could approve a file without reading it.
- **A guard's time budget covers only its block,** which fixes a rare `Guard exceeded its time budget` error before the block started.
- **A guard that trips inside a call in a bare method call, such as `out.push(summarize(d))`, now stops the block.** It used to return the partial result as a success.
- **A handler that does slow work while a subprocess raises no longer corrupts the run's stack.**
- **The type checker catches more mistakes:** a `thread` block's value assigned to a `string`, a type alias that lists itself in its own union (AG1035), and `try f()` where `f` returns an alias of `Result`.
- **A postfix `!` on a value gets a message that shows the null check to write.**
- **Fixed several compiler errors:** a guarded `match` arm in a statement, a value-parameterized alias over a generic alias, a method named `constructor`, and an alias used in a schema without an import.

### Agent

- **A router sends a plain-text turn straight to the researcher or the coder.** With `OPENROUTER_API_KEY` set, it routes with `openrouter/jev-1.14` by default, one-shot runs included. Turn it off with `--model router=off`.
- **`/preset save [name]` saves the session's models, effort, options, and tool limits to a preset.** A preset can also set `effort`, and `--effort default` sends no level.
- **The agent compacts its conversation between turns** when the next request would fill 80% of the context window. `/compact` does it by hand, and the footer shows how full the window is.
- **`/fork` copies the running session,** and a new tool searches saved sessions.
- **New ways to give input:** Ctrl+G opens your editor, `@` and Tab complete a file path, `!command` runs a shell command, and `/image` attaches the clipboard image.
- **The agent reads `AGENTS.md` from parent folders up to the repository root,** follows the folder the agent moved to, and adds `/init`.
- **Fewer wasted rounds:** the agent has no status or to-do tools, and the text a model writes beside its tool calls prints as a progress line.
- **The code subagent sends fewer tools,** with a separate Agency coder that gets a shorter prompt and the language tutorial.

### Safe Bash

- **Git commands ask the git tools' approvals,** such as `std::git::log` for `git log`, instead of the broad `std::bash` question.
- **`cd dir && command` asks one `std::exec` in that folder.**
- **`2>/dev/null` adds no approval, and `2>file` asks `std::write` for that file.**

### Workflows

- **`draftWorkflow` gives each attempt its own thread** and avoids type names the generated program cannot see.
- **A rejected read of a tool module keeps its rejected flag.**

### Logs

- **Statelog files are much smaller.** Checkpoints are left out, a run's return value is logged once, and `log.maxValueChars` caps each value.
- **Secret query parameters are redacted from logged URLs.**
- **New `std::statelog` readers** let a program read a log of many runs. `agency logs traces` counts tool calls and says what went wrong.
- **Time spent at an approval prompt is logged,** so it no longer counts as the agent's time.

## Nov 3 2026 — v0.38.0

### Breaking

- **A policy rule that matched `std::run` on `node: "inputsSchema"` no longer matches.** The node that a workflow check runs is now called `workflowSchemas`.

### Workflows

- **New `designWorkflow` lets a model draft a workflow from a plain-language request.**
- **New `checkWorkflowWithSchemas` returns the JSON Schema of a workflow's inputs and of each LLM step's output,** along with the usual warnings.
- **`catalog` entries include a `returnSchema` and a `handoff` flag,** and `agency workflow tools` prints `(handoff)` after a handoff function's signature.
- **`checkWorkflow` refuses a `regex` type in `inputs` or in an LLM step's `output`, and names the field.** These workflows used to pass the check and then fail at run time.
- **Saved workflows leave out optional fields that were not set,** instead of writing them as `null`.

### Language

- **An `llm()` call whose type is an alias of `string` returns the model's text.** It used to return JSON text such as `{"response":"hello"}`, which also broke workflow LLM steps with `output: "string"`.
- **A parameter type such as `{ r: Result<Note> }` no longer crashes the compiler when `Note` is declared later in the file.**

### CLI

- **Under `agency run --interactive`, an approve rule no longer answers an interrupt that expects a value.** Questions and reviews, such as `std::workflow::review`, go to the prompt so you can type the answer. Runs without `--interactive` behave as before.

## Nov 3 2026 — v0.37.0

### Workflows

- **Workflows can call your own functions that import TypeScript.** Use the new `sandbox.trustedModules` field in `agency.json`.

## Nov 2 2026 — v0.36.0

### Breaking

- **Optional chaining is gone.** `a?.b` now means "unwrap the Result `a`, and return the value from the function if it is a failure, else read `.b`". This is similar to how Rust works. Old `obj?.name` code on a plain object is a compile error (AG2023).
- **`setPolicy` raises `std::write` before it saves a policy file.** Programs that call it now need a handler that approves the write, such as `with approve`.

### Language

- **New `?` operator, like Rust's.** `const parsed = readJsonFile(path)?` gives you the value of a successful Result, or returns the failure from the enclosing function right away.
- **`try f()?` now reads as `(try f())?`,** so you no longer need parentheses to unwrap a `try`.

### Standard Library

- **78 stdlib functions that raise interrupts now declare a `raises` clause,** and CI checks that every `raises` clause in the stdlib is correct.
- **Docstrings across all 96 stdlib modules were rewritten.** Tool descriptions are about a third shorter, and setup notes and examples moved to the reference docs.

### Agent

- **The agent reads your own instructions from `~/.agency-agent/AGENTS.md` in every project.** Project `AGENTS.md` and `CLAUDE.md` files still take precedence.
- **File writes show their full, syntax-highlighted contents above the approval prompt.**
- **Todo lists render correctly when the model sends `done` and `active` flags,** instead of falling back to raw JSON.
- **The agent offers only one search tool,** preferring Brave over Tavily when both API keys are set.
- **Fixed a deprecation warning at startup on Node 26.**

### CLI

- **`agency workflow` output uses color on a terminal.** `check` prints its warnings and effects under headings, and lists effects in a table.
- **`agency workflow check` only warns about a step's Result when a later step actually uses its value.**
- **`agency doc` renders doc comments on exported constants, and shows each param's `@param` description in the parameter table.**

## Nov 1 2026 — v0.35.0

This is a jam-packed release with lots and lots of improvements. The major highlights are:

- New "workflows" feature that lets you define a workflow as JSON. The JSON can then get compiled into agency code. This lets you build simple agents using a GUI instead of having to write code.
- Many, many improvements to the agency agent. The most noticeable ones will be that the agent responds way faster, and tool calls are rendered much more nicely. I have removed the review step from the researcher agent and the expert step from the coding agent, and made similar changes across all the sub-agents for the agency agent. This was done based on an eval which clearly showed that features like the reviewer only had a negative impact on the agent. It made the agent take a lot longer, two minutes versus ten minutes for example, and cost a lot more money as well. The eval didn't have any cases for checking whether the agent is returning false information, which is where the reviewer step would actually be useful, so it's possible that this will be worth adding back in the future, but for now, please enjoy the way speedier responses from the agent.
- Lots and lots of updates to Safe Bash. Safe Bash can handle a lot more cases now. We also decided that when possible, Safe Bash will use an agency function, instead of running the Bash command directly. This will make things safer and more predictable across different environments. So for example, any Bash command that Safe Bash knows about that reads a file will now go to the built-in agency `read` tool.

The full list of changes follows:

### Breaking

- **`grep` takes `path:` instead of `dir:` in Agency source.** Model tool calls and served calls still accept `dir` as an alias.
- **Shell commands now require Bash on `PATH`.** Both `bash` and `safeBash` use it, with shell startup variables and exported shell functions removed from the environment.
- **Serving an image model now requires torchvision.** Update an existing image environment with `~/.agency-agent/mlx-env/bin/pip install torchvision==0.29.2`.

### Language

- **Nodes check their `!` parameters before running their bodies.** `!` Didn't work for nodes earlier. Now, invalid arguments return a failure before the node's start callback runs.
- **A guard around a `Result<T>` now has the correct type, `Result<T>`.** The checker used to infer `Result<Result<T>>`.
- **String literal types correctly escape backslashes and line breaks in generated TypeScript.** This prevents malformed output and keeps literal text from becoming executable code.

### Runtime

- **`llm()` warns the model before its tool rounds run out.** Use `warnAtRoundsLeft` to customize the warning's timing and text. As part of this change we also refactored how messages get removed from the message thread, a feature that was used be a surprising number of things, including handoffs. We now have a nice declarative way of saying when messages expire.
- **`setLlmOptions` accepts provider base URLs,** so later calls can use a different server without repeating the address.
- **Functions keep their `withParamSchema` schemas across checkpoints,** so resumed tools still show the model the correct argument types. This was a bug that was causing certain functions to lose their schemas after an interrupt/resume cycle.
- **Subprocesses started through `std::agency` inherit the parent's model and provider settings.** Explicit settings for the child still take precedence.
- **Tool rejection messages identify when the user or an approval policy rejected the call.** Standard library helpers preserve the rejection so the model is told not to retry it.
- **Policy rules no longer match a `null` data field.** Directory patterns can also use `<home>` for the user's home directory.

### Workflows

- **`std::workflow` compiles, checks, and runs workflows written as JSON.** Steps call tools or make an LLM call, and later steps can use the results from earlier steps.
- **Workflows support cost and time limits for the whole run or individual steps.** An optional `raises` list lets `checkWorkflow` flag tools that require other permissions.
- **New `agency workflow` command with `tools`, `check`, `compile`, `list`, and `run` subcommands.**

### Standard Library

- **`systemMessage` and `userMessage` accept `expires: "llmCall"`.** The message leaves the thread when the next `llm()` call returns.
- **`@guarded` accepts `keepDraft: false` to return a failure whenever its budget runs out.** `reviewAgent` uses this behavior when `failOpen: false`, so an unfinished review cannot pass as complete.
- **`describe` in `std::agency` can resolve local imports** when given the module's directory and filename.
- **Repeated HTTP tool calls return the cached response.** GET requests with headers or a body bypass the cache, and `refresh: true` fetches again.
- **`wikipedia_article` follows Wikipedia redirects.**
- **`grepSpill` accepts `morePatterns` to search saved output for several patterns in one call.** `keepOutput` accepts a `source` argument so saved output can name the command that produced it.
- **`grep` can search a single file.** It only worked for directories earlier.
- `grep`, `ls`, and `glob` explain when a path is missing or has the wrong kind.

### Shell commands

- **`safeBash` uses file permissions for more commands.** Supported searches, reads, listings, and `find` calls ask for `std::grep`, `std::read`, `std::ls`, and `std::glob`, so existing policies can approve them.
- **Programs such as `pnpm test`, `make`, and `pytest` ask for `std::exec` through `safeBash`.** Saved command approvals can apply to these calls.
- **`safeBash` recognizes pipelines, `2>&1`, glob words, and unquoted `~` paths.** Filters that only read a pipe, such as `git log | grep fix`, need no extra file permission.
- **Supported `echo`, `grep`, `cat`, `head`, and `tail` commands run without starting a shell.** This includes multi-file `cat`, `echo -n`, and chains joined by `;`, `&&`, or `||`.
- **`safeBash` logs how it classified each command.** When a general shell approval is rejected, the failure explains why a narrower permission could not cover it.

### Agent

- **The agent reads Claude Code skills from `~/.claude/skills` and project `.claude/skills` folders.**
- **Presets can set `llmOptions.baseUrl.mlx` to use an MLX server on another machine.**
- **Prettier rendering of tool calls and results.**
- **Removed expert overview for coding agent, and review agent for research agent.** This made the agency agent much faster and cheaper.
- **Added Herdr support.** The agent now reports its status and saved session to Herdr.

### CLI

- **The linter warns when rebuilding a failure would discard its data, checkpoint, or rejection flag.** The AL0004 fix returns the original failure.
- **Tables with automatic column widths wrap to fit the terminal.**
- **Diff background highlighting also stays within the terminal width.**
- **Skill approval prompts show the complete draft**, including its description, body, and link URLs.

### Logs viewer

- **Made the logs command way more efficient for agents to use.** `agency logs traces`, `outline`, and `search` let scripts and agents inspect runs without having to grep through a large log file.
- **The trace picker shows agent names and accepts an `agent:` filter.**
- **Log readers stream large files, avoiding JavaScript's string-size limit.** This should make the viewer faster and able to read longer log files.
- Statelog omits large binary payloads and repeated runtime and tool metadata.

### Debugger

- **Debugger attach connects directly to a socket, fixing `nodemon` restarts.** Before this we were running into an issue because `nodemon` and the debugger were sending the same `SIGUSR2` signal to the running program, so if `nodemon` tried to restart a program containing Agency code, Agency thought we were trying to connect a debugger.
- **`AGENCY_NO_ATTACH=1` disables debugger attachment.**

### Local models

- **The image server supports Qwen-Image-Edit-2511 through `generateImageLocal`.** This model requires at least one picture in `images`.

### Dependencies

- Upgrade smoltalk to 0.20.2 and tarsec to 0.5.6.

## Oct 26 2026 — v0.34.0

### Breaking

- **Spilling long tool results is its own `llm()` option, `spillToolResultsOver`.** Offering `readSpill` in the tools no longer turns spilling on by itself. Without the option, a long result is cut at `maxToolResultChars`.

### Language

- **Decorators can see which function they wrap and whether they are inside a tool call.** Each function gets an id that is unique across invocations, and the decorator can see the id, so it can track behavior per-function (eg how many times this function has been called).
- **A `destructive` call inside a loop, `if`, `match`, `handle`, or `with` no longer reports `destructiveRan: true` when the callee refused cleanly.**

### Runtime

- **`maxToolResultChars` is a hard ceiling.** Tool results are truncated to `maxToolResultChars`.
- **`llm()` takes an `openRouter` option for choosing providers,** and `agency.json` takes `client.openRouter`.
- **Each call logs which provider served it and what the model reasoned.** The logs viewer shows it, eg `z-ai/glm-5.3-flash via OpenInference`.

### Standard Library

- **`runFunction` in `std::agency` calls an exported function from a module, file, or source text** in a subprocess, with no entry node needed. It keeps handlers, validators, Results, and run limits.
- **`learn` turns exported Agency functions into typed tools**. You can hand an agency file to the agency agent and ask it to "learn" it.

### Agent

- **The coordinator can learn tools mid-conversation** using the `learn` feature above.
- **Sessions and presets can carry an `llmOptions` block,** for example to avoid an OpenRouter provider.
- **Tool calls and printed more nicely to the terminal**, and there's custom rendering for some tools like web searches and todos.

## Oct 24 2026 — v0.33.0

### Breaking

- **Decorators are declared with the `decorator` keyword.** Write `decorator def logged(tag: string, call, block)`. The last two parameters are the call record and the block.
- **A decorator's block takes a record of arguments.** eg `block(call.args)` or `block({ ...call.args, name: "x" })`.
- **`@guard` renamed to `@guarded`, and now sits in `std::decorators`.**
- **The `std::spill::read` and `std::spill::write` effects are gone.** Spilled output no longer touches the disk, but sits in a global var instead.

### Language

- **Parameters can carry aliases, eg `def fetch(baseUrl | url: string)`.** Helps when models consistently get a param name mixed up.

### Runtime

- **A call's own `maxToolCallRounds` is honoured.** It used to be ignored in favour of the branch default from `setLlmOptions`, but now the smaller of the two wins.
- **If a model fetches the same URL twice in one conversation, we respond with a note.** The note tells the model when the page was fetched. It can use `refresh: true` to fetch it again.

### CLI

- **`agency skills`** can be used to list, show, and install the `debug-run` and `debug-logs` skills for any coding agent.

### Evals

- **`buildGraders`, `GraderSpec`, and `ChecklistJudge` are exported from `agency-lang/eval`,** so a `graders.ts` can mix the `graders.json` kinds with graders of its own.

## Oct 23 2026 — v0.32.0

### Language

- **Decorators.** Agency now has decorators!
- **A `destructive { }` region inside a block now marks the function it is in.** The mark used to be lost when the block returned, so a failure escaping the function said no destructive work had run, and the tool loop kept a tool it should have removed.
- **The unknown-named-argument error lists the valid names:** `Unknown named argument 'url' in call to 'fetch'. Valid names: baseUrl, allowedDomains, headers.` A model can fix its call without guessing as to what the correct arg name is.
- `x += y` and `i++` statements now have a source location, so the debugger highlights them.

### Debugger

- **Debugger updated!** Hadn't been touched in months so it was behind a ton of features we've added. It is up to speed now.
- **Debugger steps through tool calls!** Earlier, everything inside an llm call was a black box. You couldn't step through it or debug it in any way. Now you can.
- **Better status line for llm calls in the debugger** – eg `▶ running · in llm() at story.agency:11 · 4s · round 1, waiting on model`.
- **A debugger can connect to an already running Agency agent.** `agency debug --attach [pid]` attaches the debugger to a running program.**
- **The call stack is read from the checkpoint,** so it is correct after a rewind and inside a tool call.
- **Responding to a batch of interrupts.** Users can respond to more than one interrupt.
- **Edit a paused program.** At a stop you can send the model a message from the threads pane, change a local, remove a tool, change or disarm a guard's budget, or give a branch its result. `Ctrl+K` lists every edit you can make.
- **`agency debug session` lets an agent drive a debugger.**
- **`agency debug` takes the run flags** (`--policy`, `--max-cost`, `--model`, and the rest)

### Runtime

- **`input()` is answered through the invocation, not a process global.**
- **`patchCheckpoint` edits a paused program.** It applies a list of named edits (`appendMessage`, `setLocal`, `setArg`, `setGlobal`, `removeTool`, `setGuard`, `setBranchResult`) to a checkpoint and re-signs it, and every resume path takes `edits`. It is exported from every compiled module and from `agency-lang/runtime`.
- **A local override on a checkpoint taken inside a tool call lands on the tool's frame.** It used to land on the last frame of the root stack.
- **Serving takes `allowEdits`,** off by default. With it on, a `/resume` request can carry `edits`; with it off, such a request is refused with a 400.
- The runtime logs a `turnStart` event each time a person sends a message, and `turnStart` in `std::statelog` logs one from your own code. The logs viewer uses it to split a session into turns.

### Standard Library

- **`@guard` is the first stdlib decorator. It sets a budget on a whole function.** `import { guard } from "std::strategy"`, then `@guard(cost: $1.00, time: 5m)` above a `def`. If the budget runs out, whatever the body saved with `saveDraft` (or handed up through a `finalize`) is returned as the result.
- **The stdlib agents use `@guard`.** The researcher, oracle, explorer, Agency researcher, coding, data, expert, Agency expert, planner, review, verifier, TypeScript review, Agency review, Agency verifier, Agency coding, writing review, and writing rewrite agents.
- **`reviewAgent` takes `failOpen`,** like `writingReviewAgent`. The researcher's grounding check passes `failOpen: false`, so a review that ran out of budget before saving any findings rejects the answer instead of accepting it as reviewed.
- **Breaking — `std::ui` is deleted.** All the legacy curses code is gone. The terminal prompts (`select`, `autocomplete`, `prompt`, `confirm`, `chooseOption`, `pushMessage`) moved to `std::ui/cli`. In the agent, `/clear` now clears the screen.
- **`std::http` fetches time out after 30 seconds.** `fetch`, `fetchJSON`, and `fetchMarkdown` take a `timeout` in milliseconds, where `0` means no limit.
- **`exists` and `stat` report a symlink below `dir` as missing again,** instead of throwing. When `AGENTS.md` was a symlink, the throw made the agent start with no project instructions.

### CLI

- **`agency resume --edit <json>` and `--edits <file>`** apply the same edits as `patchCheckpoint` before the program resumes.

### Logs viewer

- **Comments and addresses.** `c` leaves a comment on a row, and `A` copies the row address.
- `agency logs <file> --trace-id <id>` opens the viewer on one trace.
- **`agency logs session`** lets an agent connect to the logs view, read rows and comments, and move the open viewer.
- Various other improvements to the logs viewer UI.

### Evals

- **`agency eval new <suite-dir>`** and **`agency eval edit <test-dir>`** - TUIs for creating or editing eval tests.
- **`graders.json`** - you can now specify some built-in graders using JSON instead of TS code, and we also have nice TUIs for creating those graders.
- **A must-pass grader that returns a score needs a threshold.** Without one, a must-pass judge used to pass a score of 0.

### Formatter

- **`agency fmt` keeps the parentheses in `!(value is string)`.** It used to print `!value is string`, which parses as `(!value) is string` and so changed what the code did. The same holds for the other prefix operators (`-`, `typeof`, `void`) in front of an `is` check.

## Oct 15 2026 — v0.31.0

### Logs viewer

- **Errors and run status on every screen.** The Overview now states whether a run finished, crashed, paused, or is still running. Same with the Transcript and Timeline screens.
- **Threads on every screen.**
- **Paused and resumed runs read as one story.** Earlier, we weren't saving span ids, so after resuming from an interrupt, we couldn't connect logs to earlier spans. Fixed now.
- **Decision-model calls.** A call to a decision model such as Laya now shows the questions it was asked + the answers it chose, with their probabilities, instead of looking like a chat.

### Runtime

- `agency resume` logs into the paused run's trace instead of starting a new one. A checkpoint now records the trace id it was taken under.
- The statelog records which calls went to a decision model, along with the questions sent and the answers given.

### Dependencies

- Upgrade smoltalk to 0.18.0.

## Oct 15 2026 — v0.30.0

- When a tool call fails because argument validation failed, give a more descriptive message to the LLM. Right now, we just say something generic, like "expected object." With this change, we say exactly what the schema of the object is.
- There was an issue with functions that had argument validation with custom validators. Those functions didn't resume correctly after an interrupt, because the validation would run again and grab the wrong frame off the stack. With this change, the validation no longer reruns after resuming.

## Oct 13 2026 — v0.29.0

### Language

#### Hosts and capabilities

The biggest change in this release overall is the addition of the concept of hosts and capabilities. Instead of just compiling to Agency to JS to run on Node, it can now be compiled to run on different hosts. The first two hosts to start are Node.js and the browser. Each host is supposed to implement different capabilities, such as how that host reads and writes files, makes network calls, etc. This way, Agency code can run on different platforms that have different capabilities. For example, the browser isn't able to read and write files or touch the file system in any way.

- **The `@capabilities` tag.** A function or node can say capabilities it needs in order to be able to do its work. For example, if you are writing a function that writes a file, you may want to specify the fileWrite capability. Supported capabilities are: `fileRead`, `fileWrite`, `network`, `subprocess`, `env`, `terminal`, and `llm`.

Specifying a capability for a function means that the type checker will warn you if you are using a function on a platform that doesn't support that capability. It doesn't do anything else. It doesn't enforce anything, for example. It just means that if you are using a capability on a platform that doesn't support it, you will find out at compile time instead of runtime. If you don't tag your functions with the `@capabilities` tag, the only thing that will happen is that if you try to write a file while running agency in the browser (for example), you will find out that that code cannot run at runtime, when it tries to call the file write function defined for that host.

### Runtime

- **Agency programs run in the browser.** A compiled program bundles for the browser, and `agency-lang/runtime` has a browser build.
- **Hosts.** A run now gets files, environment variables, the terminal, the network, subprocesses, and the clock through a host. When you run a node from TypeScript, you can pass your own host with the `host` option.
- The runtime no longer uses `AsyncLocalStorage`. This was needed to make Agency work in the browser.
- Compiled programs import only `agency-lang/runtime`, not the compiler.
- The interrupt prompt prints to stdout, and it no longer hangs when stdin closes before you answer.

### Standard Library

- **Breaking — `std::capabilities` is now `std::effectSets`.**
- `edit` and `applyPatch` can no longer interleave with another branch's write to the same file. Editing a file that does not exist now says "no such file".
- A `.gitignore` that is a symlink in a directory above the search root is now ignored instead of followed.

### CLI

- **`agency compile --platform browser`** (or `"platform": "browser"` in `agency.json`) fails when a node or exported function needs a capability the browser lacks, and shows the chain of calls that leads there.
- **`agency test --check-capabilities`** fails a test when the code used part of the machine that no running function declared.
- `agency doc` prints a `Needs:` line with the capabilities a function needs.

### Local models

- **`agency-lang/local`.** A TypeScript program can list local models and call `generateImage`, `detectObjects`, `tagImage`, `captionImage`, `embedImage`, and `findRegions` without an `.agency` file.
- **`serve()` from TypeScript.** Start the local server, then `load`, `unload`, `cancel`, `status`, and `close` each model on it.
- **`--lazy`.** `agency local serve a --lazy b` loads `b` on its first request. When memory is short, it stops the lazy model that has been idle longest, or answers 503 if nothing can be stopped.
- **Cancel and shut down over HTTP.** `POST /v1/agency/cancel` ends every request on one model, `POST /v1/agency/shutdown` stops the server, and `GET /v1/agency/status` lists the models. These routes answer only requests made to `127.0.0.1` or `localhost`.
- Model processes now exit when the server dies, even if it was killed with SIGKILL.

## Oct 3 2026 — v0.27.0

### Language

- **Clearer errors for bad tool arguments.** When a model calls a function with a `!` parameter and passes the wrong type, the failure names the argument, the type it takes, and what arrived, so the model can fix its next call.

### Standard Library

- **`findRegions` and `embedImage` in `std::vision`.** `findRegions` uses `owlv2-base` to do object detection locally, and `embedImage` generates embeddings for an image, with `dinov2-base`.

### Local models

- **Chat with images on a Mac.** `agency local serve --vlm <model>` now serves vision-language models with `mlx-vlm`.
- **New vision models.** The catalog adds `owlv2-base`, which does object detection, and `dinov2-base`, which makes image embeddings.
- Bug fix: the MLX server reads a tool-call parameter with a union type, such as `number | null`, correctly instead of passing it through as text.

### Docs

- Add docs for the `@agency-lang/lora` package.

## Sep 30 2026 — v0.26.1

### Local models

- Add support for inpainting.
- Bug fix: `agency local list` now shows a tick next to a downloaded ControlNet.

## Sep 29 2026 — v0.26.0

### Runtime

- **Breaking — remote logging is opt-in.** There is no default statelog host any more. Logs are sent only when `log.host`, `log.projectId`, and an API key are all set.
- **Breaking — nodes no longer wait for log uploads.** This saved 600–900 ms per node. A TypeScript program that runs a node and then calls `process.exit()` must first await `flushPendingStatelogPosts()`, exported from `agency-lang/runtime`.

### Security

- **`generateImage` raises an interrupt before uploading a local file.**

### CLI

- Bug fix: `--approve` and `--reject` can be specified more than once.

### Standard Library

- **`std::vision`.** `detectObjects`, `tagImage`, and `captionImage` run on a local WD14 tagger or Florence-2 model, served with `agency local serve`.
- add **`cropImage`, `imageSize`, and `pasteImages` in `std::image`.**

### Local models

- **Every local model has a kind.** Since we're now letting users let so many different types of local models, each model has a kind: chat, embedding, speech, image, vision, or controlnet. `serve` will automatically start the right server for each model, so `--embedding`, `--speech`, and `--image` are no longer needed. `agency local list` shows a KIND column and takes `--kind`.
- **Catalog entries carry `kind` and `tags` instead of `category`.** Old catalogs and aliases that say `category` still work, and `agency.json` aliases now have their `kind` and `tags` checked.
- **More image models.** The catalog adds `qwen-image-2512` (good at legible text) and `flux2-klein-4b` (small enough for a Mac with less memory). Thee image server can now serve SDXL fine-tunes such as NoobAI-XL.
- Support for **LoRA adapters.**
- Support for **ControlNet.**
- **Image editing.** `generateImageLocal(prompt, "flux2-klein-4b", images: [...])` edits up to four pictures by instruction.
- **Image-to-image.** `startImage` and `strength` redraw a picture in a new style while keeping its layout.
- Every input image raises `std::readImage` before it is read.
- Bug fix: the local server returns a 413 for a body that is too large instead of dropping the connection, and image requests may be as large as the image server allows.

### Change for `--draft`

`agency local serve` can serve several models at once. You can use `--draft` to specify a small model that helps a big one answer faster. This is called speculative decoding.

Before: one --draft applied to every chat model on the command line:

```
agency local serve big-a big-b --draft small
# small drafted for both big-a and big-b
```

Now: --draft applies only to the model written just before it:

```
agency local serve big-a big-b --draft small
# small drafts for big-b only; big-a gets no draft

agency local serve big-a --draft small big-b --draft small
# small drafts for both
```

This lets each chat model have its own draft model, or none. --draft-tokens, which sets how many tokens the draft guesses ahead, follows the same rule.

### Packages

- **`@agency-lang/lora`.** `trainLora` trains a LoRA adapter for an SDXL model from a folder of images, and `loraInfo` reads an adapter's trigger, rank, and base model.

## Sep 28 2026 — v0.25.0

### Language

- **Handoffs beside other tool calls.** The model can now call a handoff tool in the same response as other tools. The other tools run first and the handoff runs last, so it sees their results; two handoffs in one response are both refused and the other tools still run.
- **`endTurn()` in `std::thread`.** A tool can end the `llm()` call that dispatched it, so its return value becomes the answer with no follow-up model call. `endTurn(scope: "turn")` ends every enclosing `llm()` call up to the user's turn.
- **`handBack(message)` in `std::thread`.** A handoff can replace the default message that hands control back to the caller.

### Agents

- **Memory is off in `agency agent`.** Fact extraction and summarizing after every reply often added a minute or more per round, so I disabled this for now.

### Local models

- **Local image generation.** Run the server first: `agency local serve --image z-image-turbo`. Then use `generateImageLocal` in `std::image`. The catalog has `z-image-turbo` (about 8 seconds per 1024×1024 image on an M5 Ultra) and `chroma1-hd` (about 90 seconds).
- **The `diffusers` backend.** Image models run on diffusers in the same Python as MLX models, named with a `diffusers:` URI or a directory holding `model_index.json`.

## Sep 26 2026 — v0.24.0

### LLM

- **Decision models.** Typed `llm()` calls can use Jev or local Laya for booleans, label choices, and objects of those types. Jev works through TypeSafe or with `agency run --model openrouter/jev-1.13` and an OpenRouter key.
- **Batched decisions.** Compatible decision calls in `parallel` and `fork` share a request when they use the same conversation. Usage and cost are split between the calls, and the logs viewer shows each batch.
- **Token logprobs.** Pass `logprobs: { top: 3 }` to `llm()` to request token probabilities and alternatives from a supported text model, then read them through `lastReply()`.
- **Per-call server URLs.** `llm()` accepts `baseUrl`, including `openAiCompat` for a custom text server and `typesafe` for Laya, without changing later calls. The TypeScript `agency.llm()` helper also accepts `provider` and `baseUrl`.
- Bug fix: switching from a decision model back to a known text model selects the text model's provider instead of keeping TypeSafe. Explicit providers and repeated model selections retain their chosen route.

### Standard Library

- **`lastReply()` in `std::thread`.** Read the last reply's decision probabilities, thinking, token logprobs, usage, cost, and original provider data. It returns `null` when the current thread has no assistant reply.

### Runtime

- **Literal policy values.** `escapeGlob` is exported from `agency-lang/runtime` for constructing policy matches from literal strings. Escaping now handles quotes, and an empty pattern matches only an empty value.

### Local models

- **Sampling from model cards.** Local catalog models use their recommended sampling settings when a call supplies none, instead of one shared temperature and top-p.
- **Reply limits from code.** `setLlmOptions` and individual `llm()` calls accept `replyLimits` to adjust hedging and repetition limits on the MLX server. Omitted fields keep the existing limits.
- **Choose a chat wrapper.** Set `client.llamaCpp.chatWrapper` when llama.cpp picks the wrong template for a model, such as a fine-tune with a changed template.
- Bug fix: the MLX server separates gpt-oss thinking, final answers, and tool calls instead of returning Harmony markers as text. It also recognizes tool calls made from the analysis channel.
- Bug fix: the MLX server combines multiple system messages into one leading message for templates that require it, allowing clients such as Claude Code to send their system prompt in blocks.
- Bug fix: a Qwen tool argument that cannot be converted to its declared type is passed through as text instead of failing the whole request with a 502.
- The MLX server honours OpenAI-style `reasoning_effort` requests and accepts `default_model` as an alias when serving a single model.
- Bug fix: batched decoding no longer leaks Metal buffers on Qwen3.5-family models and other models with recurrent caches, which could kill generation and leave later requests returning 404.

### Agents

- **`agency agent --effort low|medium|high`.** Set the reasoning effort for the agent's model calls. Invalid values report an error.
- Bug fix: local providers no longer receive hosted web-search tools that they cannot support.

### Docs and benchmarks

- Added a guide to Jev, Laya, probabilities, batching, and logprobs.
- Added an SMS benchmark with accuracy and latency results and Laya fine-tuning scripts.
- The local-model guide explains model-card sampling, per-call reply limits, memory sizing, and enabling agent memory with an MLX embedding server.

### Build

- The workspace now uses pnpm 12.4.2, and smoltalk is updated to 0.15.3 for OpenRouter decision support.
- CI runs the MLX chat server's Python tests on Apple silicon.
- Kokoro tests run serially so tests that compile the same Agency file cannot overwrite each other's generated output.

## Sep 24 2026 — v0.23.0

### Local models

- **Typed replies from MLX models.** `agency local serve` now honours `response_format`, so a typed `llm()` call on an MLX model gets a reply that fits its type. Before, the schema was dropped and the model answered in prose. The server is now Agency's own script over mlx_lm, and the venv pins `mlx-lm==0.31.3` and `llguidance==1.8.0`.
- **Runaway replies are cut short.** A thinking model gets a budget of tokens to think in, half of `max_tokens` unless the call says otherwise. A reply that hedges more than twelve times ("But wait", "Hmm") or repeats a sentence three times is closed off so a typed reply still parses, and reports `finish_reason: length`. Set `--reasoning-budget`, `--hedge-limit`, and `--repeat-limit` on `agency local serve`; `0` turns one off.
- **Abandoned replies stop.** The MLX server notices when the client has closed its connection and drops the reply. Before, it generated to the cap and slowed every other call.
- **Bounded memory.** The server's prompt cache is capped at a sixteenth of RAM, the prefill step is sized from RAM (`--prefill-step` overrides), and `--max-tokens` is now a real ceiling on every request. A 235B model that used to die of GPU memory over a long run now survives it.
- **Thinking on and off.** `setLlmOptions` takes `thinking: { enabled, budgetTokens? }`, and `reasoningEffort` maps to a budget (2048, 8192, 16384) on local models. Turning thinking off is the biggest saving there is on a small task. llama.cpp needs smoltalk-llama-cpp 0.7.0 for this.
- **Sampling by default.** A local model gets temperature 0.7 and top_p 0.95 when the call names none, so it samples like a hosted model instead of running greedy and writing the same reply every time.
- **Speculative decoding.** `agency run --local <model> --draft <small model>` on a GGUF model, and `agency local serve <model> --draft <model>` on MLX (since v0.26.0, the draft goes after the model it drafts for), use a small model of the same family to draft tokens for the big one. Measure it: on llama.cpp it gave no speed-up in testing, and MLX refuses a draft for Qwen3.5 and Qwen3-Next.
- **Catalog.** Eight new MLX entries: `qwen3-0.6b-mlx`, `qwen3.5-0.8b-mlx`, `qwen3.5-2b-mlx`, `qwen3.5-9b-mlx`, `qwen3.5-27b-mlx`, `qwen3.5-35b-a3b-mlx`, `gpt-oss-20b-mlx`, and `gemma-4-26b-a4b-mlx`.
- **Docs.** The local models guide has a new section, "What is different about a local model": greedy decoding, thinking, loops, memory, speculative decoding, and a side-by-side table of the two backends.

### Runtime

- `RunNodeResult`, `RunNodeCoreResult`, and `NodeReturnValue` are exported from `agency-lang/runtime`.

### Build

- `make ci` is `make` without the doc and example regeneration, and the sibling packages now build in parallel. Only a change to the compiler recompiles the `.agency` files, so an edit to the logs viewer or the LSP no longer triggers a full rebuild.
- The designTool tests are split into seven files, which took the slowest CI shard from about 390s to the same range as the others.

### Packages

- whisper-local 0.0.4 ships the compiled Agency entry, so `import ... from "pkg::@agency-lang/whisper-local"` compiles. It needs agency-lang 0.19.3 or later.

## Sep 23 2026 — v0.22.0

### Language

- **Type casts.** `x as Person` changes the type the typechecker sees. `x as Person!` validates the value at runtime and gives a `Result<Person>`, like a declaration bang does.
- **Breaking — names starting with `__` are refused.** These names were always reserved for the compiler, and the parser now enforces it. `__dirname` is still allowed.

### Compiler

- Parse errors now start with `Line X, col Y:` and point to the statement that is wrong. They used to point to the enclosing block. The line number is also right when the file has blank lines above the mistake.
- New parse errors with examples for a JavaScript regex literal, for `let x: string` with no value, and for an `as` cast in a position Agency and TypeScript would group differently.
- Bug fix: `arr[from:to] = ...` and a parameter default that names a top-level variable (`xs: number[] = [LIMIT]`) crashed at runtime with "is not defined". Both work now.
- Bug fix: an import cycle compiled and then crashed at load. It is now refused at compile time.
- New checks: a plain value in `tools:` (AG6040), a static initializer that calls a function that raises an interrupt (AG7008), and an import that breaks the import policy in `agency tc` (AG4013).
- `agency tc` now resolves imports and lifts callback blocks, so it checks the same program `agency compile` does. Import errors now print first, and the command carries on to the next file after a parse error.
- The AG8006 message now explains that loading a file runs its imports, and suggests moving the generator into a file of its own.

### Typechecker

- Bug fix: `const s = if (r.subject != null) then r.subject else "Note"` reported that `string | null` is not assignable to `string`. A null check on a field now narrows it when the checker infers a declaration's type.
- Bug fix: an `if ... then ... else` value failed the undefined-variable check under `--agency-only`.
- Bug fix: a function type lost its `raises` when passed as an argument, and a guard on a `success(x)` match arm reported false errors.

### Runtime

- The generated `respondToInterrupts` now passes `invocation` options through, so a TypeScript host can give the resumed run its own time and cost budget or root policy.

### CLI

- **A new logs viewer.** `agency logs` has four numbered screens: an overview with time, context and cost charts per LLM call, a trace outline with a payload pane, a transcript for each conversation.
- The logs viewer now counts cached input tokens in context totals, and shows missing usage differently from zero usage.
- `agency doc` no longer copies the leading `*` of each doc comment line into the page.

### Agents

- Every subagent and the coordinator can now ask the user a question mid-task.
- The Agency writer has a tutorial of the language in its system prompt and a shorter docs listing. Its eval score went from 0.79 to about 0.82, at a lower cost per run.
- `designTool` can ask the user for missing details, no longer saves a tool the sandbox cannot compile, and gives a draft up to 6 attempts to pass the checker.

### Standard Library

- `round` in `std::math` defaults its precision to 0, so `round(x)` works.
- `speak` takes an `instructions` argument that says how the speech should sound.

## Sep 19 2026 — v0.21.0

### Agents

-Initial work on getting the tool box and tool writing functionality hooked up to the agency agent. While it works, it is fairly slow and inefficient at the moment.

- Bug fix: the code subagent's superpowers skills tool pointed at a folder that does not exist. Fixed now.

### CLI

- Support for **`agency.local.json`**, which takes precedence over `agency.json` if it exists.
- Logs for the agency agent were hard to read because the system prompts for the agents are so long. The logs viewer now folds a message of 15 or more lines behind one header row.
- `agency run` and `agency compile` warn when the `package.json` that Node will use says `"type": "commonjs"`, as the agency code won't run if Node is in CommonJS mode.

### Runtime

- **Breaking — one `usage` field on the run result.** `RunNodeResult.tokens` from `runNode`'s return value is gone. It is replaced by `usage`. Earlier, the cost information that was returned would not take the price of image generation into account. It now does.
- Cost is part of a run's state: every checkpoint saves the usage meter and every restore sets it back, so `result.usage`, `getCost()`, `getTokens()` and `getModelCosts()` all agree after a resume or rewind. A result also now carries the `traceId`.

### Standard Library

- `speakLocal` can now write mp3 and m4a files, and takes a `speed` from 0.5 to 100.
- **The toolbox raises its own effects** — `writeFile`, `createStaging`, `removeStaging`, `removeStagedFile` — instead of the nine generic file prompts.

## Sep 16 2026 — v0.20.0

### CLI

- **`agency run file.agency:node`** — start a named node instead of `main`
- **`agency local serve --speech <model>`** — serve a speech model on `/v1/audio/speech`. Needs `mlx-audio` for Python.

### Standard Library

- **`speakLocal`** in `std::speech` — speak text into a wav or pcm file with a model being served by `agency local serve --speech`.

### LLM

- **Local speech models** in the catalog: `qwen3-tts-mlx` and `qwen3-tts-design-mlx`, for which you can provide emotion info as a sentence of `instructions`, and `orpheus-3b-mlx`, which uses `<laugh>`, `<sigh>` and other tags written in the text.
- A catalog entry can now name `companions`... other repos a model loads by name at runtime. Needed because `agency local download orpheus-3b-mlx` fetches its SNAC decoder as well.
- smoltalk upgraded to 0.14.1, for the `mlx` speech provider and the `instructions` field.

## Sep 15 2026 — v0.19.3

### Compiler

- Bug fix: a `pkg::` import loaded the package's TypeScript entry instead of its `index.agency` wrapper, so the wrapper's defaults and interrupts never ran. The generated import now points at the compiled wrapper, and the compiler refuses a package whose `exports` map does not list it.

### Packages

- **`@agency-lang/kokoro`** — local text-to-speech with the Kokoro model. `speak` writes a wav, mp3, or m4a file (mp3 and m4a need `ffmpeg`) and downloads the model if needed. `download` fetches a model ahead of time, and `voices` lists the voices.
- Every package now ships and exports its compiled `index.js`, rebuilt by its `build` script. The `@agency-lang/github` wrapper had never compiled and now does.

### LLM

- **Local embedding models.** Memory and `std::embedding` can embed with a local model, either a GGUF model on llama.cpp such as `nomic-embed-text` or an MLX model served with `agency local serve <chat-model> --embedding <embedding-model>`. Set it in `agency.json`, or pass `--model embedding=llama-cpp/<name>` (or `mlx/<name>`) to `agency agent`.

## Sep 14 2026 — v0.19.2

### Runtime

- **`onCheckpoint` callback** – enables tracing, builds a checkpoint per statement, and the checkpoint is passed to the callback.
- Behavior fix: a `handoff def` no longer writes a `[dispatching name: args]` message onto the thread. Models that saw a few of those in their history started replying with the marker instead of calling the tool. The tool call is dropped and the body's system messages are tracked by a scope tag instead.

### Standard Library

- **`std::embedding`** — exposes Smoltalk's embed functionality. Has two new functions, `embed` and `embedMany`, plus `cosineSimilarity` (so I suppose three new functions).

### LLM

- smoltalk upgraded to 0.14.0, so a custom provider such as `smoltalk-llama-cpp` can serve embeddings.

## Sep 12 2026 — v0.19.1

### Runtime

- **Pause a run from TypeScript.** Pass a `pauseSignal` to a node, `respondToInterrupts`, or `resumeFromCheckpoint`. When you abort the signal, the run stops at its next statement and returns a paused checkpoint.
- Bug fix: `restore()` inside a `try` block no longer turns into a failed result.

### CLI

- **`agency resume <checkpoint-file> <file.agency>`** to resume a checkpoint.

## Sep 10 2026 — v0.19.0

### Standard Library

- **`std::ocr`** — read text out of an image, either locally through macOS Vision (`readText`, `readTextBlocks`) or by sending it to a model (`readTextWithModel`). The new `@agency-lang/tesseract-local` package adds a local alternative that works outside macOS.
- **`std::thread.viewFile`** — A new tool that models can use to view an image file/PDF.

### Agents

- **`std::github` is wired into the coding and review agents.** Both agents can now read and act on pull requests and issues directly, instead of shelling out to the `gh` CLI.

### LLM

- **`agency local` can run MLX models on Apple Silicon.** `agency local download` fetches a model from Hugging Face in parallel, resumably, and verifies it. `agency local serve` runs one `mlx_lm.server` per model behind a single front door, with a picker and a request log. The model catalog now lists MLX models alongside the existing ones.
- smoltalk upgraded to 0.13.1 and then 0.13.2, so a transient 400 error from Anthropic is retried instead of failing, and Gemini handles enums in structured response correctly.

### Language

- Typechecker bug fixes: better narrowing in handlers and dead code, a new diagnostic (AG4012) for a local that shadows a parameter name, a new diagnostic (AG7007) for a type's value argument that the generated validator can't reach, and clearer errors for a broken import.

## Sep 7 2026 — v0.18.2

### Language

- **Every failure carries a message.** Earlier, failures could be of any type. Now they always have at least a string message, and optionally additional data as an object.

### LLM

- Bug fixes: `llm()` now accepts `messages` as a named argument. It did earlier, but the typechecker didn't think so. Also, passing in `messages` meant all messages in the current thread were dropped, and the thread was entirely replaced with the new messages. Now, the new messages are appended to the current thread.
- Initial changes to support MLX models in `agency local`.
- `agency local remove` keeps model files unless `-f` is passed.
- smoltalk upgraded to 0.13.0, which adds an `mlx` provider.

## Sep 6 2026 — v0.18.1

- don't add U+0000 separator in checkpoints, otherwise they can't be stored in postgres

## Sep 5 2026 — v0.18.0

### Standard Library

- **`std::github`** — eleven read functions and eight write functions for pull requests and issues. New capability sets `GithubRead`, `GithubReview`, `GithubIssueWrite`, `GithubWrite`, and `Github`.
- **`std::skills` can write skills** — Use `writeSkill` to write a skill file. Use `designSkill` to have an LLM write a skill file, show it to you for review, and redraft on feedback. Calls `writeSkill` to save the final version.
- **`std::toolbox` splits into `designTool` and `writeTool`**.
- **`std::grep` understands grep flags**. Also has an option to skip `.gitignore`d files, which is on by default.
- **One contained file API** — every stdlib file operation on a path an Agency program chose goes through `lib/stdlib/contained.ts`, so we can stop worrying about symlinks separately everywhere.

### Agents

- The coordinator can now answer simple questions itself.
- More grounding facts for the agent.
- Add budget params to subagents, so coordinator can run the research agent for exactly 5 mins, for example.
- Tool call limits raised to 50 interactive / 100 one-shot.
- If a tool is rejected by a policy, we now print a line so the user knows a tool call was rejected.

### Language

- **`handoff def`** — tool calls get the full message thread of their parents, and for any llm calls in a tool call, add messages to the parent's thread.
- **Effect patterns in `match`** — a match arm can name an interrupt effect and destructure its payload. Example: `app::write({ data }) if data.dir == "/tmp" => return approve()`.

### CLI

- **`agency effects`** — lists the capability sets and built-in policies the approval flags accept.
- **`agency agent --approve` and `--reject`**, now also take capability set names like `FileRead`.
- `agency config` with no subcommand shows the config.

### Security

- **The root policy handler and budget install before any user code runs.** Top-level code that used `with approve` ignored anything specified with the `--reject` flag... fixed now.
- **Checkpoints carry an optional HMAC checksum.** Set `AGENCY_CHECKPOINT_KEY` to add a signature to every checkpoint. A host can then verify a checkpoint with `verifyCheckpointChecksum` to ensure it hasn't been tampered with. Note that verification is not automatic... users have to do it manually.
- **Detect when a checkpoint is for an older version of the code**, and don't resume.

### Eval framework

- `agency eval upload` prints per-run progress and links to the batch.

### LLM

- smoltalk upgraded to 0.12.1, adds new model data.

### Fixes

- The certificate checker accepts the space-padded expiry day openssl prints for single-digit dates.
- macOS screenshot names carry a narrow no-break space before AM/PM, which meant they weren't correctly being added as attachments for the agency agent. Fixed now.
- `agency test` no longer reports a spurious AG4010 for an `import test` of a non-exported symbol.

## Aug 30 2026 — v0.17.1

### Hosting

- **Host-supplied interrupt policy** — a serve host can pass `policy` in the invocation options, and it installs as the outermost handler for that invocation.

### Agents

- **Agent sessions persist** — `agency agent` saves the session after every turn. You can continue the most recent one with `--continue` or pick one with `--resume`.

### Language

- **`@always` and `@alwaysUnder` on effect declarations** let you give hints for which data fields an "approve always here" decision should pin.

### Untrusted code (`--agency-only`)

A few security fixes added:

- Compiling refuses JS capability names — free identifiers like `process` and `fetch`, `new` callees, and constructor/prototype walks.
- The program runs with code generation from strings disabled, so `eval` and the `Function` constructor throw at runtime even when reached through a runtime-computed key.

### Fixes

- A checkpoint reloaded from JSON no longer drops guards, accumulated cost, or saved drafts.
- A checkpoint reloaded from JSON keeps thread labels and sessions.

## Aug 29 2026 — v0.17.0

### Standard Library

- **`std::toolbox`** to let an agent write its own tools.

### Agents

- **Writing agents** — `writingReviewAgent` reviews prose for readability.
- **`typescriptReviewAgent`** — reviews TypeScript for readability and architecture.

### Language

- A match expression can now be the body of a match arm.
- Unary minus works on any expression, not just number literals.
- An abort that reaches a node boundary now surfaces as a value instead of crashing the program.
- Reading an environment variable raises an interrupt.
- **`--refuse-splices`** declines to run generators at typecheck or compile time.

### Eval framework

- **Six new eval suites** — the Agency writer, the Agency reviewer, the TypeScript reviewer, the writing reviewer, the writing rewriter, and the researcher.
- **`agency eval grade -n`** — grade runs in parallel.

### CLI / Hosting

- **Breaking** — remote targets come from `agency.json`, and `agency remote link` is gone.

### LLM

- The default model is gpt-5-mini through the OpenAI responses API.
- smoltalk upgraded to 0.12.0.

### Docs

- **`agency doc`** — a `@hidden` tag to leave a symbol out of the docs.
- `docs/dev` is grouped into ten topic directories.

## Aug 23 2026 — v0.16.0

### Standard Library

- **`std::agency test`** — run Agency tests from Agency code
- **`std::agency cli`** — the Agency command line as function calls

### Eval framework

- **Run directories are atomic** — every writer produces one run per directory, and one directory holds exactly one trace. `notes.md` replaces the old note annotation and `agency note`.
- **`agency eval run --trials <k>`** — repeat each test k times + compute stats
- **`agency eval upload`** — push eval runs to statelog
- **`agency eval run`/`grade` reshaped** — goal moves to `grade`, agent is positional, input optional, and `--runs-dir`/`--run-id` are replaced by `--out <dir>`.
- Subset selection and tags for picking which tests to run
- `agency label` and `agency runs list` walk a whole group of run directories

### Agents

- **`--brain`** — the agent harness is split into pluggable brains
- **`--workdir`** for `agency agent`
- The recommended policy allows reads only inside the launch directory

### Logs

- Statelog records the identity of the code that produced the logs
- Log viewer: `Y` copies every event of the focused trace to the clipboard

### Build

- Prettier for hand-written TypeScript, enforced in CI

## Aug 13 2026 — v0.15.1

### Local models

- reject aborted text() calls
- bail early on empty prompts, they cause local models to spiral
- update local model catalog
- Add `agency local list -l`
- lib/config.ts now understands the model data produced by `agency local refresh`

## Aug 12 2026 — v0.15.0

### Standard Library

- **`std::data/social/bluesky`** — search posts (`bskySearch`), read an account's posts (`bskyAuthorFeed`), and look up profiles (`bskyProfile`). No API key or account needed.
- **Breaking** — GDELT moved from `std::data/finance/gdelt` to `std::data/news/gdelt`.

### CLI

- **`agency run --local <model>`** — run a program with a local model.
- **`agency local list`** — local model catalog.
- **`agency local download`** now opens an interactive picker if no name was specified.

### Local models

- The `llama-cpp` provider is now loaded by smoltalk itself, so Agency's wrapper is now gone.

## Aug 10 2026 — v0.14.0

### Standard Library

- **`std::aws/s3`** — S3 object access (get, put, list, createBucket, binary upload/download). No AWS SDK dependency, requests are signed with SigV4.
- **Speech** — `transcribe` (speech-to-text) and `speak` (text-to-speech) routed through the LLM client + audio attachments in chat.

### CLI / Hosting

- **`agency schedule --backend remote`** — create, list, edit, and remove hosted schedules on statelog.

## Aug 6 2026 — v0.13.4

- Per-invocation config overrides
- Commander fork, fixes to command-line flags

## Aug 6 2026 — v0.13.3

### CLI

- **`agency remote spend`** — view hosted spend from the CLI, with per-model breakdown.

### Build

- Incremental per-page cache for `agency doc`, and for the stdlib too (it was previously excluded)

## Aug 4 2026 — v0.13.2

### CLI / Hosting

- **`agency remote`** gains `inspect`, `pull`, and `logs` introspection commands.
- **Serve cost seam** — every serve outcome carries a trusted per-invocation usage figure (priced cost, tokens, unknown-price count, completeness) so a project owner cannot under-report hosted spend.

### Eval framework

- **`agency eval label`** can ingest data to label from sources beyond runs (files, JSON).

## Aug 3 2026 — v0.13.0

### CLI / Hosting

- **`agency remote`** — CLI surface for a hosted agent.
- `deploy` supports multi-file agents (flat same-dir siblings).

### Eval framework

- **`agency eval label`** — a terminal checklist UI for labeling agent outputs by hand.
- **`evals/smoke`** — four cheap, deterministic harness checks.

### Language / Templates

- A template must import the types it names.
- A template can only use names it declares itself (AG8015).

### Config

- `agency.json` gains a top-level `budget` for per-run spend/time limits (`maxCost` / `maxTime`).

### Formatter

- **Trailing comments** now work.

## Aug 1 2026 — v0.12.0

### Language / Parser

- **Parser meets agents halfway** — accepts the syntax models actually write: `function` for `def`, `->` / `=>` arrows, arrow functions as block arguments, and common keyword/literal spellings (`interface`, `elif`, `undefined`, f-strings). `agency fmt` can be used to normalize the syntax.
- Clearer errors where Agency differs from other languages — errors for ternaries, `switch`, and C-style `for` now show code examples for the Agency equivalent.
- **Fix** — node parameter defaults now survive compilation
- `compileSource` takes a `sourcePath`, so relative imports in compiled source resolve.

### CLI / Observability

- **`agency logs` cross-run explorer** — point it at a directory of runs for a sortable, groupable table with one row per run, drill-down into each test, plus compare and trend views. A single statelog file still opens the log viewer.
- **`agency deploy`** — upload an agent to a hosted statelog.
- **`setAgentName`** (`std::statelog`) gives an agent a stable identity across runs, so every run groups under one name in the explorer.
- Log viewer adds timeline views (flame / by-name / occurrences / detail) and a working follow mode.

### Runtime

- `serve`'s `/list` manifest now lists each function's parameter names, excluding bound params.

## Jul 31 2026 — v0.11.0

### Eval framework

- **Graders moved out of `optimize` and into eval** — `agency eval run --graders` now scores a run instead of only reporting that the process exited.
- **Command agents** — `eval run --agent-cmd '<command with {task}>'` runs any Agency CLI command as the agent. Mostly useful for testing the Agency agent.
- **Workdirs are seeded, not cloned** — Each test specifies the file set it needs, and only those files are cloned into the workdir. This is a massive improvement, and takes the working directory's size down from an average of 1gb to less than 1mb.
- **Breaking — tests describe the task, not the agent.** Earlier, each test would describe the node to run and the args to run it with, which felt like it was describing the shape that the agent needed to be in. Tests now just describe the task and the person who wrote the agent decides what node the test should aim at.
- **Parallel runs and cost control** — `-n/--parallel` runs tests in a bounded pool with a nice progress display. Tests can now set their own `timeoutSec`, and every run has a $50 default cost cap.
- **Observability** — new `agency eval logs <runDir>`, the run directory is printed at the start of every run, run ids sort chronologically, grading output is colorized, and a sequential run prints regular progress updates of time taken.
- Killed or errored runs score 0 even when the right answer is on disk.
- Killing a run with Ctrl-C still generates a summary file.
- The pairwise optimize loop is removed, and eval output now defaults to the node's return value.

### Language / Typechecker

- **Match arms narrow** — an early return inside an arm ends its branch, `===` and `!==` narrow like `==` and `!=`, and bare-variable, property-path and literal-index scrutinees narrow inside arm bodies.
- **One rule for what may sit at the top level of a file** — an `if`, `while`, `for`, `match` or `handle` at file scope is a real diagnostic instead of a compiler crash, and a splice on its own line inside a node body can return statements.
- **Breaking — validators are predicates.** Validators can no longer return a modified value.
- `fill` checks a plain value against the hole's real type, including record types and aliases, instead of only literal `string`, `number` and `boolean`. This means more issues are caught at compile time.

### Runtime

- `serve` exports `withRuntimeConfigOverrides`, so a host serving many compiled modules can route each one's logs to its own project.
- `runCode` takes a `maxCost` cap.

### CLI

- `agency run file.agency [args...]` passes trailing arguments to the entry node's parameters. Extra arguments are a loud error instead of a silent drop.
- `fmt` only collapses a one-statement arm block when the arm grammar can re-parse it, so formatting no longer breaks a file with a raise statement in an arm.

## Jul 28 2026 — v0.10.0

### Language / Typechecker

- **Template Agency** — a `.agency` file can now have typed holes (`#topic`) that a model fills in. Every hole is checked before the generated program runs.
- **Breaking — in an object pattern, `:` tests the type and `as` renames.** `{ name: string }` now means "name is a string" (it used to bind a variable called `string`), and `{ name as n }` replaces `{ name: n }`.
- **Breaking — an array pattern without `...rest` now requires an exact length in match statements.** `["a", "b"]` no longer matches `["a", "b", "c"]`; add `...rest` to get the old prefix behavior. Destructuring is unaffected.
- **`...rest` can sit anywhere in an array pattern** — `[first, ...middle, last]`, at most one per pattern. Two rest binders is a compile error instead of a crash.
- **List comprehensions** — `[expr for x in xs if cond]`, with `fork` / `forkShared` / `race` / `raceShared` prefixes for parallel comprehensions.
- **Type patterns** — `match` can match on the type of a value (`is Type`, `pattern: Type`), plus a stdlib `Json` type.
- **Interrupt effects propagate across file boundaries**, so a `raises` clause now accounts for what imported functions raise.
- A `fork` block is typed `T[]` and `race` is `T | null`, derived from the block's returns.
- Passing a single tool to `tools:` is now a type error instead of a runtime crash, `@validate` validators run through `Record` values, and a union whose member is itself a union gets flattened.
- Parser fixes — access chains parse on bracket literals, literal items require commas (with targeted errors for half-typed comprehensions), and an index or slice cannot start on a new line.

### Standard Library

- **`std::safeBash`** — tries to parse and understand what the bash command is doing, and for a very narrow set of cases, raises a different type of interrupt instead of std::bash, to try to reduce interrupt fatigue from the agent constantly running bash commands.
- **Breaking — relative paths resolve against the working directory.** Every path-taking function (`read`, `write`, `edit`, `ls`, `grep`, `glob`, `stat`, `exists`, `readSkill`, ...) now resolves against the directory the program was run from instead of the directory of the file they were called in. Use the new `__dirname` builtin to read relative to the current Agency file. `std::system::dirname()` is removed.
- **Agents rework** — the worker agents moved onto the stdlib and were heavily refactored.
- **Supervision** — `std::supervise` - used to supervise agents that take longer to run, with periodic verifier check-ins, brainstorming before complex solves, and partial results saved.
- **`std::date`** — `now()` returns epoch milliseconds, plus `elapsedTime` and `formatDuration`.
- **`std::thread`** — `queueMessage` queues a message for the model's next turn, and `toolMessage` seeds a synthetic tool exchange.
- Guard `Result<T>` annotations flow into `saveDraft` schemas, so drafts validate against the real return type.
- An empty `table` renders as nothing instead of throwing mid-display
- AppleScript integrations pass data as argv instead of escaping it into the script source.

### Runtime

- **Resume desync fixed** — helper calls are hoisted into their own skippable steps, so an in-process resume can no longer replay a completed call and corrupt saved frames.
- **Abandoned tool calls are repaired** — reopening a thread with a dangling tool call inserts a synthetic result instead of failing the next request with a provider 400.
- Renamed tools round-trip through checkpoints, and a registry miss no longer crashes checkpoint writes.
- Handlers can raise interrupts without triggering themselves, and a guard trip inside a handler rejects instead of pausing.
- Scoped block callbacks survive cross-process pause/resume.
- top-level callbacks in imported modules now fire.
- Cache reads and writes are counted in the token/cost breakdown.

### Agent

- **Per-turn budgets** — a deadline or spend limit stated in your message ("no more than 30 seconds") becomes a real guard around the turn.
- Compaction can run after an assistant message, so a long tool-call chain cannot overflow the context.
- summarization extracts only the new messages.
- `--max-cost` / `--max-time` flags.
- no more crashing on spawn errors.
- The agent now knows the standard library and its own docs via skills
- The coding agent knows how to use the `gh` CLI
- The agent uses `whatIAmDoing` to tell the user what it is doing.

### CLI & Editor

- **`agency lint`** — new command with unused-imports (AL0001), missing-docstring (AL0002), and redundant-prelude-import (AL0003). This now powers the VS Code plugin and shows the user unused imports.
- **LSP semantic tokens** so function references get a real color, with tokens dropped when they do not match their source text.
- LSP fixes — no more false import errors on unsaved edits.
- `agency literate` weaves nested comments and takes `--base-url`.

### Testing

- The test runner gained `expectedCompileError`, which asserts that a file fails to compile.

### Docs

- Examples added to docs.

## Jul 17 2026 — v0.9.0

### Language / Typechecker

- **`guard` is now a language construct** and raises `<std::guard>`.
- functions and scopes can return a partial result using **`saveDraft` / `finalize` blocks**
- **`destructive` marker** for retry-safety, with new `destructive { }` regions.
- Stricter imports — unresolved Agency imports error and export-visibility is enforced.

### Standard Library

- **`std::notes/apple`** — Apple Notes support.
- **`std::agents` worker library** — `codingAgent`, `researchAgent`, `agencyCodingAgent`, and an `expert` agent, plus lifted `verify`.

### Runtime

- **Resumable guards** — cost and time guard trips raise resumable interrupts you can approve, reject, or `pass()`, with approval merging, and a way to pass feedback back to the LLM.
- **Per-branch time budgets** + waiting on an `input()` no longer counts against the time budget.
- **Message debug labels** for `llm()` and the message builders.
- Fixed block refs breaking across subprocess resume (#513).

### CLI

- Control max time and cost on `agency run` and `agency agent` with `--max-cost` / `--max-time`.
- Renamed `--log-file` to `--log`.
- Agent fixes — one-shot policy handler routing, and the review agent now reviews the Agency files it changed instead of parsing chat.

## Jul 12 2026 — v0.8.0

### Language / Typechecker

- **Intersection types** — `A & B` now works.
- **`keyof` and indexed access** type operators (`keyof T`, `T[K]`).
- **Built-in utility types** — `Partial`, `Required`, `Pick`, `Omit`, and `NonNullable`.
- `raises` clauses are now **enforced on function types**, so effects are checked when passing functions around.
- **Breaking — tool safety annotations reworked.** `safe` is replaced by `destructive` and `idempotent`, and tools that fail stay callable.
- Fixed several recursive type bugs.
- Fixed an early `return` skipping past a `for` loop and a `thread` with an eager iterable.

### Standard Library

- **`std::agency`** — new `writeAgency`, `review`, `getEffects`, and `runCode` functions, plus the ability to set a cost limit in `run()`. Added a `docsSkill` function to `std::skills`.
- **New `std::data` connectors** — `usaspending` and `wikidata`.
- **`std::http`** — `POST` requests now support a request body.
- **Cross-provider memory** — `enableMemory` accepts an assignable embedding slot with key validation, so memory can use a different provider for embeddings.

### Runtime

- **Failure propagation is now on by default** (Stage 2). If a `Failure` is passed to a function that doesn't expect it, the call is skipped and the failure propagates, with a `skippedFunctions` array added to the failure object.
- **Strict structured-output validation** with opt-in validation retries.
- Tool-call `Result` values are now unwrapped before being handed back to the LLM.
- If the LLM sets a tool-call argument to `null` and that argument has a default value, the **default is used** instead of `null`.
- `maxToolCallRounds` and `maxToolResultChars` are now settable.
- `spawn` now validates that its `cwd` exists before running and gives a clear error otherwise.
- Statelog gains `promptStart`/`promptCancelled` pairing and `threadEndHooks` attribution for better visibility.
- New per-run and agent debug flags.

### CLI

- **`agency run --interactive`** allows users to respond to interrupts on the command line.
- **`agency run --policy`** — drive interrupt policies from the command line.
- **`agency doc`** renders `raises` in signatures and wraps long signatures.

### Diagnostics

- **Diagnostics overhaul** — stable error codes, required severity, source spans, and a template registry.

### Agency Agent

- The agent can now **connect to MCP servers** and use their tools.
- **`--policy` flag** plus more built-in policies.
- **Per-model capability profiles** and a `/settings` command to change defaults.
- A fresh-eyes verification step in one-shot mode.
- Assorted fixes: `maxTokens` raised to 20000, one-shot mode no longer asks for human input, an `approveAllPolicy`, and system/dev messages are excluded from thread summaries.

## Jul 8 2026 — v0.7.0

### Language / Typechecker

- Lots of narrowing everywhere, like discriminated-union narrowing: `if (v.kind == "answer")` (or `!=`) now narrows `v` to the matching union member(s) in the then-branch and the complement in the else-branch. Same for `match` arms.
- Single-line `if` expressions — `if (cond) x else y`. Can be used in assignments and returns.
- `for` over a record now iterates its key and value.
- Definite-return checking.

#### Lots of `match` improvements

- `match` is now an expression, can be used in assignments and returns.
- `match` arms support blocks now instead of just single-expression bodies.
- **Breaking:** `return` inside a match arm now yields the arm's value **to the match**, not the enclosing function.
- Exhaustiveness checking for `match`.
- `interrupt`, `goto`, and `thread`/`subthread`/`seq` are now allowed inside arms
- `match` statements are allowed at the module level
- `match` expressions may appear inside a `with` handler body.

### Standard Library

- **Image generation** — new `std::image` module with `generateImage(prompt, ...opts)` function. Supports edits too.
- **`writeBinary(filename, base64, dir?, mode?, useAgentCwd?)`** — new auto-imported function that decodes base64 and writes raw bytes.
- Tools can attach images to their reply via `attachToReply`.
- **Breaking — `readImage` renamed to `readBinary`.** The function is a generic `file → base64` reader.
- Reorganized the standard library into capability-grouped modules, changed some module names, and moved some functions around.
- Added **`std::git`** — new module of typed, safe git tools. Safer than running `bash` commands, since several git commands allow flags that mutate files.
- **`std::tag`** — attach arbitrary tags to primitives / objects / arrays. Also exposes a new `redact` function that users can use to redact sensitive information before logging it using Statelog.
- New **`std::data` connectors** – `people/littlesis`, `finance` (GDELT, FRED, EDGAR, DBnomics), and `tech/{yc, hackernews}`.
- **`std::ui/layout`** — `raw` has wrapping, wrapping syntax highlighted text doesn't color the box border, and containers shrink-to-fit by default.
- **`std::http`** — `fetch*` functions now return a failure type on a non-2xx HTTP status.
- **`std::index`** — `map` / `filter` / `reduce` are now auto-imported into all agency files.

### Testing

- `fetch` mocks
- `import test { … }` lets a test import non-exported functions for testing.

### Runtime

- A default `maxCallDepth` guard to catch infinite recursion.
- Subprocesses launched via `run()` now propagate interrupts to the user. They also work with guards and callbacks.
- The `onStream` callback now fires for `llm()` calls made from Agency code (bug fix).
- Changed the shape of the `apiKey` parameter to the `llm()` function to accept an object instead of a string.
- Bumped smoltalk to v0.8.1.

### Eval / Optimize

- Users can constrain what mutations an optimizer can make by setting a type annotation on a variable marked `optimize`.

### Agency Agent

- The agent uses the typed `std::git` tools instead of `bash` for git, so read-only git operations run without a permission prompt.
- The agent can generate images, and users can attach images to send to the agent.

## Jun 24 2026 — v0.6.4

### Language / Typechecker

- Fixed value-parameterized validation types (e.g. `NumberInRange(1, 10)!` from `std::types`); `@validate` factories now resolve instead of erroring on a missing function.
- New `std::capabilities` — standard capability effect sets.

### Runtime

- Unified abort taxonomy: aborts carry a typed cause (guard trip, user cancel, race loser) with `guardId` matching, so an outer guard no longer mis-attributes an inner trip. Thread cancellation is now non-destructive (preserves earlier rounds).
- `agency serve` now works for functions, not just nodes.

### Eval / Optimize

- Default judge now grades against `input.expected` even with no custom grader.
- `gepa` and `example` optimizers now populate the champion grade breakdown and select the champion by validation, matching `greedy`.
- Optimizer per-input working dir is seeded from the forked workspace, so agents that reference project files (e.g. `exec` on a repo path) find them instead of running in an empty dir.
- Unified eval + optimize on a single per-input working directory: each input's workdir is seeded from the agent's project tree, candidate files (from the optimizer) are overlaid, and the entry agent is compiled in place — so module-dir, cwd, and workdir are the same directory for every run.

#### Breaking

- `agency eval run`: `working_dir`, when set, must now contain the agent file (was: any directory was copied as a separate fixture).
- The agent is now compiled once per input (was: once up front). Workdirs are now isolated per input.
- The optimizer no longer copies the project tree per candidate; per-candidate state lives as an overlay file map. `BaseOptimizerDeps.workspaceRoot` was removed and `Workspace` shrank to `{ key }` (cache-partition token only).

### Agency Agent

- Can set the LLM provider used by the agency agent.

### Stdlib

- Marked more stdlib functions read-safe (pre-approved).

## Jun 22 2026 — v0.6.1

### Agency Agent

- Per-model cost attribution in the agency agent; tool-call branches now propagate their cost up to the main branch.
- Unhandled interrupts from the command line print a clear error message instead of crashing silently.

### Logs Viewer

- Grouped + flattened LLM call view; `e`/`E` expands/collapses the current node, `z`/`Z` expands/collapses the whole tree.
- Statelog viewer fixes: short IDs, cross-process tail decoding, and `logs` now defaults to the `view` subcommand.

### Runtime

- Structured abort causes — aborts now carry typed cause information instead of a bare string.

### CLI

- `agency serve` prints the list of exposed endpoints on startup.

## Jun 20 2026 — v0.6

### Language / Typechecker

- New effect sets and `raises` declarations; interrupt "kind" renamed to "effect".
- Builds are cached correctly when compiling a whole dir, where files may be imported multiple times. Previously the files would get recompiled multiple times.
- Fire-and-forget statelog events.

### Execution model

- Memory functions are now branch-scoped, and the memory id is set correctly inside forks.

### Eval

- New pluggable optimizer framework: bring your own optimizer (`--optimizer ./module.ts`), custom graders, validation sets, and a HumanGrader.
- Added the GEPA optimizer.
- `withCriteria` helper for declarative eval criteria (judge anchoring).
- Renamed "tasks" to "inputs" everywhere across evals and optimizers.

### Stdlib

- `std::chart` — new charting module.
- `std::table` — new table module.
- `std::syntax` — diff and patch functions, auto language detection, and themes (plus custom themes) for highlighting; removed `std::fs::printDiff`.
- Syntax-highlight code inside diffs.
- `std::llm` — user-selectable models via `setModel` / `setLlmOptions` / `pickProvider`, plus agent CLI flags.
- `std::edit` interrupts now render as a diff (prompt + auto-approve).
- `ls` caps its result count, and tool-call responses are size-capped.
- Fixed center alignment in `std::layout`.

### Agency Agent

- Esc cancels the in-flight request.
- Oneshot mode works.
- `/paste` adds multi-line input to the line-mode REPL.
- New `doctor` command
- Updated default models, and the agent prints which model was used.
- Fix for cwd - `getAgentCwd` / `setAgentCwd`.
- Policies pre-approve read-only agency commands. Fixed an extra prompt echo after interrupts and the coding agent losing all its tools after the first round.
- Stopped telling the agent to print highlighted code (removed the highlight/print tools).
- Fix bug where history file kept getting reset (was only saving the most recent session's history, now appends to it instead).

### Runtime / codegen / CLI

- Upgraded smoltalk to v0.4.1.
- Fixed duplicate tool names.

## Jun 12 2026 — v0.5

### Language / Typechecker

- Block types take named params and the `->` arrow.
- You can pass an array where a variadic is expected.
- Strings keep their original quotes instead of getting forced to double quotes, single-quoted strings work, and escapes are supported.
- Comments work inside records.

### Execution model

- Fork/parallel/race branches each get their own isolated state now (you can still opt into sharing). This means that users can safely store state in globals without worrying about concurrent access from different threads.

### Eval

- Big one: there's a whole new `agency eval` command — `extract`, `run`, `judge`, and `optimize` (this replaces the old `agency test eval`).
- New `optimize` modifier on variables, and we now find every optimize-marked variable across the whole import tree.

### Stdlib

- `withLock` — a mutex for threads.
- `std::layout` got tables, plus you can set widths (a number, a percent, or "full") and text wraps to fit.
- `std::args` for parsing command-line args.
- `std::skills` understands the standard SKILL.md format.
- Eval helpers (`evalJudge`, `evalExtract`), a `StatelogParser`, and `runAgencyAgent()` for running the built-in agents.

### Agency Agent

- Re-architected from a handoff model to a coordinator pattern.
- If you don't have a policy yet, it asks whether you want a minimal or recommended one and writes it out for you.
- Picks up your commands from `.claude/commands/`.
- Takes command-line args, plays nicely with unix pipes, and prints tool calls more readably.
- When it hits the max tool-call rounds it now tells the LLM to wrap up instead of throwing.

### Runtime / codegen / CLI

- Parsing got a lot faster — tarsec caches its line table and we memoize, taking ui.agency from 6s down to <1s.
- Docs only list exported functions and types now.

## Jun 3 2026 — v0.4

Breaking change: - **Disable per-function checkpoint** (perf). Was creating ~3 checkpoints per keystroke in the agent. Will return as opt-in eventually.

### Language / Typechecker

- Initialize static and global variables in the right order by running a topological sort to compute dependencies.
- `static` keyword now applies to bare top-level statements too.
- All statics and globals now initialize before any user code runs
- Typechecker no longer complains when a block arg is passed as a named arg.
- Allow bare top-level `<expr> with handler`.
- Interrupts inside handler functions are now disallowed at compile time.
- Fix infinite handler loops (an interrupt inside a handler function was triggering the same handler again).
- New `memory { ... }` blocks.

### Stdlib

- `std::ui` redesigned around a declarative builder + `runLoop` API
- `std::layout` — string layout utilities (boxes, rows, columns, padding, alignment).
- `std::markdown` — new module with `walk()` (map over AST) and `renderForCli()` (CLI-friendly markdown)
- `std::skills::readSkills` — load skills from a directory.
- Brave search moved into its own stdlib module.
- `~` expansion in stdlib path resolution.
- `shell::exec` accepts a `subcommand` so users can approve just one subcommand of a CLI.
- `printDiff()` and `edit(printDiff: true)` for colored diffs.
- Threads: continue prior threads and look up information across threads; eager summarize now works.
- Wikipedia: set a user agent (fixes 429); switched to the new REST endpoint.
- Moved some policy and agent functionality from the agency agent into the stdlib.

### Agency Agent

- Re-architected into a multi-agent architecture.
- Switched to **line mode** (TUI code left in place for now)
- Precompile bundled agents for faster startup.
- Markdown rendering with syntax-highlighted code blocks.
- Free-text response to an interrupt is treated as a rejection with the text as the reason.
- Built-in [superpowers](https://github.com/obra/superpowers) skill; coding agent prompt improved + given todo tools; research agent uses Brave search instead of browseruse.
- Quadrant-art images at session start.

Lots of improvements to the TUI version too, even though it is no longer the default:

- Redesigned status line (user input above, status takes two rows).
- Keyboard shortcuts (clear line, paste), multi-line input (shift+enter and multi-line paste).
- Fast-typing fix: previously dropped keystrokes when multiple chars arrived in one data event.
- Error handling inside the REPL: logger writes through `console` (not raw stderr) so the REPL's console capture isn't bypassed; error messages truncated to 5 lines.

### Runtime / codegen / CLI

- **Disable per-function checkpoint** (perf). Was creating ~3 checkpoints per keystroke in the agent and never freeing them — 2.5GB after a few turns. Will return as opt-in.
- `agency literate weave` command.
- Bundle agency docs files so agents can read them; frontmatter added to all docs.
- Upgrade tarsec

---

## May 28 2026 — v0.3

### Language

- Generics in Agency (`def foo<T>(x: T): T`, generic types)
- Value-parameterized type aliases (`type Age(low) = number`)
- Validation annotations: `@validate(...)` and `@jsonSchema(...)` on types, fields, and params
- `Success<T>` / `Failure<E>` type aliases for `Result`, with pattern-matching support for success/failure variants
- String interpolation inside docstrings
- `return llm(...)` works in any block body (no schema required for plain string output)
- Pipe operator fixes for method calls in chains
- `callback` keyword replaced by a scoped `callback()` stdlib function; callback bodies are lifted to the top level so they survive interrupt/resume
- `class` syntax removed
- Schema parameter injection for typed structured-output flows

### Stdlib

- `std::system::dirname()` — absolute path of the directory containing the calling compiled `.js` module; relative `read`/`write`/`readImage`/`edit`/`multiedit` now resolve against this directory rather than `cwd` (BREAKING — pass `dir: cwd()` to restore the old behavior)
- `std::skills::readSkill(filepath)` — `readSkill` moved out of the codegen magic into a regular stdlib module; import it explicitly
- `std::thread` with per-branch cost/token tracking and cost guards (`guard(cost: $X) as { ... }`)
- `std::validators`, `std::schemas`, `std::types` — runtime backing for the new annotation system
- AST functions for parsing, writing, formatting Agency code, and filtering imports
- Path containment on every fs/process helper: optional `allowedPaths: string[]` on `fs.{applyPatch,mkdir,copy,move,remove}`, `shell.{exec,bash,ls,grep,glob,stat,exists}`, `system.screenshot`, `speech.{speak,record,transcribe}`, `policy.writePolicyFile`. `shell::exec` also accepts `allowedExecutables: string[]` (renamed from `allowedCommands`, BREAKING for keyword callers)
- `sleep`, `input`, `prompt`, `exec`, `bash`, `oauth`, `browserUse`, `speech`, `system`, `fetch`, `fetchJSON` are now abortable: SIGTERM / `fetch` cancellation fires on Ctrl-C, race-loser, or time-guard abort
- `webfetch` renamed to `fetchMarkdown`

### TypeScript helpers (`agency.*` namespace)

- `agency.ctx`, `agency.callsite`, `agency.global`, `agency.thread.*` — read context and push thread messages from TS
- `agency.withHandler`, `agency.withCostGuard`, `agency.withTimeGuard`, `agency.addCost` — install handlers and guards from TS
- `agency.checkpoint`, `agency.getCheckpoint`, `agency.restore`, `agency.withCallsite` — checkpoint primitives
- `agency.llm(prompt, opts)` — façade over `runPrompt` with Zod-typed structured output
- `agency.withResumableScope(opts, body)` — Temporal-style journaled steps (`s.step`, `s.getLocal`/`s.setLocal`, `s.halt`)
- `agency.interrupt()` — raise interrupts from TS callers
- Memory layer now charges its internal LLM / embedding spend against the active `withCostGuard` via `agency.addCost`
- Docs: new [ts-helpers.md](docs/site/guide/ts-helpers.md), rewritten [ts-interop.md](docs/site/guide/ts-interop.md)

### Runtime / codegen

- AsyncLocalStorage migration: `__ctx`, `__state`, `__threads` all flow through the `agencyStore` ALS frame; matching dead-local prune in codegen
- The trailing `state` positional argument is gone from `AgencyFunction.invoke`, `__call`, `__callMethod`, and every generated `def` body (BREAKING; `getRuntimeContext` is no longer part of the public `agency-lang/runtime` surface — use `agency.ctx()` / `agency.ctxMaybe()`)
- `runBatch` concurrent-interrupt primitive; `fork`, `race`, `runPrompt` migrated onto it (parallel-tool dispatch + per-branch isolation)
- Callback-interrupt propagation through every codegen-emitted hook site (`onFunctionStart`, `onEmit`, `onNodeStart`, `onNodeEnd`); batch-interrupt collection across callbacks
- Timeout guards (`withTimeGuard`) and shared cost guards with real-time mid-fork enforcement
- `BootstrapThreadStore` + real threads delivered on `onAgentEnd`; fresh `ThreadStore` per tool call
- TypeScript Builder split into focused emitters (`AssignmentEmitter`, `ClassEmitter`, `PipeChainEmitter`, `NameClassifier`, `ScopeManager`, `StepPathTracker`, `partitionProgram`/`assembleSections`); high-frequency TS IR builders (`methodCall`, `awaitCall`, `iife`)

### Breaking changes summary

- Relative `dir` in `read`/`write`/`readImage`/`edit`/`multiedit` resolves against the module dir, not `cwd`
- Trailing `state` arg removed from `invoke`/`__call`/generated `def` bodies; `getRuntimeContext` not public
- `class` keyword removed
- `callback` keyword replaced by `callback()` stdlib function
- `shell::exec` parameter `allowedCommands` renamed to `allowedExecutables`
- `webfetch` renamed to `fetchMarkdown`

See [ts-helpers.md](docs/site/guide/ts-helpers.md) for the new TS API, including the determinism contract for `withResumableScope`.

---

## May 18 2026 — v0.2

### Language

- Destructuring and pattern matching (`match` blocks, destructuring in `let`/`const`/`for`)
- Undefined function diagnostics — typechecker warns on undefined functions
- Methods on primitives (e.g. `.length` on strings)
- Const reassignment checks in typechecker
- `parseJSON` built-in function
- Fix string interpolation parser for concatenating function calls and strings

### New: Memory Layer

- Built-in memory layer: temporal knowledge graph, hybrid retrieval, conversation compaction
- Configured via `agency.json`, accessible via `std::memory` (`remember`, `recall`, `forget`, `setMemoryId`)

### CLI

- `pack` command — creates standalone JS files with all dependencies inlined
- Fix global install of agency (`agency run` now tells node where to find agency-lang)
- `logs view` command — TUI for viewing statelog files with search, follow, clipboard, formatted LLM chat history
- Troubleshooting section added to guide
- Integration tests for the CLI (run on push to main)

### Observability / Statelog

- Lots of new statelog events, plus spans for more structured tracing
- Per-branch span stacks via AsyncLocalStorage (concurrent fork/race branches get proper span attribution)
- Statelog logging throughout the runtime and memory layer
- Timeouts for statelog calls (1.5s), `agentEnd` made fire-and-forget
- Performance improvements for traces

### TUI

- TUI abstractions extracted: line, scrollList, runLoop, key management

### Debugger

- Fix ctrl-z handling, fix rewindFrom

### Other

- Upgrade smoltalk to 0.3.0 (embed() and image() functions)
- Move to MIT license
- Typechecker now runs on all typescriptGenerator tests and stdlib code
- Dead preprocessor code removed

## May 13 2026 — v0.1.3

### Language

- `with approve` works on `return` statements
- `.preapprove()` method on AgencyFunction — wraps function in implicit approve handler; works with PFAs, global functions, imports, and the interrupt/resume cycle
- Parenthesized type expressions: `(name | serving_size)[]`, `(string | number)[]`
- Access chains on parenthesized expressions: `(a + b).foo`, `(foo()).length`, `(new Foo()).method()`
- Type aliases can be declared inside node/function bodies (hoisted at codegen)
- Compound assignment (`+=`, `-=`, `*=`, `/=`) to globals now lowers correctly
- Nested `fork`/`race` blocks can see outer block args
- Reserved `Result` type — cannot be redefined
- `as` not needed in blocks if no param

### TUI

- Syntax highlighting in TUI
- Remove `chalk` dependency (folded into termcolors)
- Various TUI fixes

### New: whisper-local package

- Add `@agency-lang/whisper-local` package (vendors whisper.cpp v1.7.6, pins SHA-256 hashes for all whisper models)

### Scheduling

- `schedule` command supports GitHub Actions as a backend

### Docs

- `doc` command lists interrupts thrown by a function

### Other

- Don't format object type as `Record`
- Coverage: thresholds, file exclusions, nicer PR comment
- Fix tool-retry test (safe nested method)

## May 12 2026 — v0.1.2

### New: Serve Command

- Add `agency serve` command — HTTP server for Agency programs
- Standalone mode for serve
- Expose nodes in MCP server
- Add Streamable HTTP transport for MCP server
- More granular policy tools for MCP server
- Add MCP interrupt policies
- Harden HTTP serve and MCP stdio against security issues

### New: Subprocess Execution

- Add `run()` function to execute Agency code in a subprocess
- Per-call resource limits for `run()`
- Timeouts for agency runner
- Restrict subprocess imports to stdlib files only

### New: Standard Library

- Add `@agency-lang/github` stdlib package
- Add `std::agency` with a `compile()` function
- Add `record()` function to speech stdlib
- Re-export zod from agency

### New: Static Analysis

- Add static interrupt analysis
- Surface interrupt kinds in serve and LSP hover
- Add trace mode to agency generator

### Language

- Add `export { foo } from "bar"` syntax
- Error on importing/exporting nodes with `safe` keyword
- Fix parser for multi-line parameter lists in function definitions and calls

### CI & Testing

- Add DeterministicClient for running agency/agency-js tests without OpenAI API key
- Add sandboxed stdlib tests (CI only)
- Add bundler and CLI integration tests
- Add `--coverage` flag
- Add docs build to CI, re-enable lint, harden GitHub Actions

### Other

- Fix phase ordering bug in TypeScript preprocessor (blocks not reading local variables)
- Move stdlib backing TS into `lib/` for clean three-phase build
- Function identity tracking
- Inline termcolors and remove as dependency
- Initial work on policy command
- Docs improvements and reorganization

## May 7 2026 — v0.1.0

### New: Standard Library Modules

- Add `std::browser` — Browser Use cloud API wrapper for web automation
- Add `std::email` — Email sending via Resend, SendGrid, and Mailgun APIs
- Add `std::sms` — Twilio SMS with E.164 validation
- Add `std::imessage` — iMessage via AppleScript
- Add `std::oauth` — OAuth 2.0 Authorization Code flow with PKCE, encrypted token storage, automatic refresh
- Add `std::keyring` — System keyring access (macOS Keychain, Linux Secret Service)
- Add `std::calendar` — Google Calendar (list, create, update, delete events) with OAuth integration
- Add `std::date` — Timezone-aware date/time utilities (now, today, tomorrow, addMinutes, addHours, addDays, atTime, startOfDay/Week/Month, etc.)
- Add `std::policy` — Structured interrupt policies
- Add `exec` and `args` to `std::system`
- Add `review` agent to stdlib

### New: Schedule CLI

- Add `agency schedule add/list/remove/edit` commands for running agents on a recurring schedule
- Supports launchd (macOS), systemd (Linux), and crontab (Linux fallback)
- Presets: `minute`, `hourly`, `daily`, `weekdays`, `weekends`, `weekly`, `monthly`
- Custom cron expressions with validation
- Per-run timestamped log files with automatic rotation

### New: Packages

- Migrate to pnpm workspaces
- Move MCP to its own package (`@agency-lang/mcp`)
- Add `@agency-lang/brave-search` package
- Add `@agency-lang/web-fetch` package
- Add `@agency-lang/email` package (Nodemailer-based SMTP)

### New: Language Features

- Add partial function application (PFAs/currying) with `.partial()` and `.description()` methods
- Add time units to Agency (e.g. `5.seconds`, `2.hours`)
- Add structured interrupts and policies
- Add concurrent interrupts
- Add parallel and sequential block types
- Make `catch` work with pipe operator
- Make inline blocks work with pipes (initial value no longer needs to be a result)
- Replace `shared` keyword with `static`

### Type Checker

- Typecheck block bodies: route returns and propagate slot types
- Handle optionals, excess property checks, better typing for LLM config objects
- Pipe slot validation, named-args by name, regex types
- Typecheck shorthand bang syntax for schema validation
- Result type improvements and reserved name checking
- Pipe arity, block types, suppression directives, cross-file aliases
- Resolve stdlib auto-imports via SymbolTable
- Condition and splat checks

### LSP

- Syntax highlighting on hover
- Show errors on the correct line
- Highlight selected variable across the file, document links, folding blocks
- Signature help, find references, rename symbol
- Dot-completion, show type on hover, go to type definition
- Code actions (add missing imports)
- Snippets, workspace symbols, local go-to-definition
- Filename completions for imports

### Formatter

- Preserve blank lines
- Add line length wrapping
- Sort imports

### Debugger

- Rewrite debugger and tests using the new `@agency-lang/tui` library
- Add `@agency-lang/tui` package (testable TUI with immediate-mode rendering and flexbox layout)

### Other

- Add `agency review` command for code quality review
- Various stdlib fixes for async, interrupts, module doc comments
- Loc-line normalization and cleanup

## Apr 25 2026 — v0.0.107

- Add inline blocks syntax
- Add support for `arr[0]()` and `arr[0]?.()` call syntax
- Add LSP implementation
- Add `setLLMClient` function for supporting other LLM clients
- Add `goto` keyword for state machine transitions
- Add `emit` function to emit arbitrary events that can be listened to through the `onEmit` hook
- Add support for importing types (`import type`)
- Add runtime call dispatch (checks at runtime whether to use `.invoke` or regular call)
- Use WeakMap so parallel callbacks don't block each other
- Print when a tool call crashes
- Fix `.agency` imports to always become `.js` imports, even when building `.ts`
- Fix docs to use backticks for return types (prevents Vue parsing errors with `Result<T>`)
- Delete old unused utility functions (`not`, `eq`, `and`, etc.)
- New interrupt tests

## Apr 22 2026 — v0.0.104

- First-class functions: `AgencyFunction` runtime class, better support
- Remove `uses` statement, `tool()` function, and `import tool` syntax
- Fix stdlib imports to not use relative paths

## Apr 21 2026 — v0.0.102

- Add mcp support with auth, docs

## Apr 21 2026 — v0.0.101

- Add mcp support

## Apr 20 2026 — v0.0.100

- Fix various import-related issues

## Apr 19 2026 — v0.0.93

- Added `schema()` function and made validation work with Result types
- Added `__type: "resultType"` tag to result types to avoid misdetecting user return values
- Added watch mode (`agency watch`)
- Added `traceDir` config option and `trace log` CLI command
- Added UI library to the standard library for building basic TUIs for agents
- Added LLM abort/cancel via `AbortController` (cancel in-flight requests, `AgencyCancelledError`, cleanup on teardown)
- Added Python-style slice syntax
- Added support for user-defined callbacks in Agency code
- Added many missing binary operators (`||=`, `&&=`, etc.), postfix `++`, and `typeof`/`instanceof`/`void`/`in` keywords
- Added doc comments and ability to link to code in other doc files or source files
- Added revivers for `Date`, `Error`, `RegExp`, `URL`, `Map`, and `Set`
- Allow bare `return;` statements
- Debugger: new checkpoint viewer UI, zoomable panels, ctrl-c/ctrl-z support, stdlib UI fallback, log tool calls with args, various fixes
- Fixed parser bug where comments after a binary operation were interpreted as part of the operation
- More docs: schemas, CLI options, smoltalk, debugger, TypeScript comparison
