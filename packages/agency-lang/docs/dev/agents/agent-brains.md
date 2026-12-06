# The Agency agent: `agencyAgent` and the `agency agent` harness

The Agency agent comes in two parts.

- **`agencyAgent`** in `std::agents/agency` (`stdlib/agents/agency.agency`)
  answers one message. Any program can call it from code or give it to a
  model as a tool. It reads none of the user's files, installs no handler,
  and prints nothing.
- **The harness** is `agency agent` on the command line
  (`lib/agents/agency-agent/`). It owns everything a person at the terminal
  sees and everything that keeps the run safe: flags, the REPL, slash
  commands, saved sessions, settings, presets, the approval policy handler,
  and the reads of the user's own files. It calls `agencyAgent` once per
  turn and passes in what only it has.

This note covers the function and its parameters, how settings reach the
subagents, what the harness passes in, and where the safety boundary sits.

## The function

```
@guarded(cost: maxCost, time: maxTime)
export def agencyAgent(
  task: string,
  context: string = "",
  brain: AgencyAgentBrain = "coordinator",
  maxCost: number = $50.00,
  maxTime: number = 30m,
  model: string = "",
  provider: string = "",
  routerModel: string = "",
  routerProvider: string = "",
  judgeModel: string = "",
  judgeProvider: string = "",
  imageModel: string = "",
  imageProvider: string = "",
  extraTools: AgentExtraTools = {},
  attachments: Attachment[] = [],
): Result<string>
```

- `task` is the message. With attachments, the brain gets
  `[task, ...attachments]`.
- `context` is extra text, such as the user's instructions. Each brain adds
  it as a system message that expires with the call, and each subagent
  wrapper passes it to its stdlib agent.
- `brain` picks one of seven brains (`stdlib/agents/brains/`):
  - `coordinator`, the default: one model that answers itself or hands
    the turn to the code, Agency code, research, oracle, explorer, review,
    writing, and rewrite subagents.
  - `minimal`: one coder with four tools and a short prompt, for
    benchmarks and sandboxed runs.
  - `simple`: one LLM call with no tools of its own.
  - `spawntest`: a trial. The minimal brain, plus a tool that starts
    another agent as a process of its own. See "The spawntest brain" below.
  - `scripttest`: a trial. The minimal brain, plus tools that write and
    run a short Agency program in place of a node or shell script.
    See "The scripttest brain" below.
  - `learntest`: a trial. The minimal brain, plus a tool that learns new
    tools from Agency files on disk. See "The learntest brain" below.
  - `talktest`: a trial. The minimal brain, plus `listAgents` and
    `askAgent`, which ask other `agency agent` sessions on the machine
    that were started with `--listen`. See `agent-listening.md`.

  `agencyAgentBrains()` lists them with a one-line description each.
- `maxCost` and `maxTime` are the budget for the whole call. A negative
  value means no limit, because `guard` pushes no guard for a negative
  limit (`pushGuardImpl` in `lib/stdlib/thread.ts`). `null` is not
  accepted: `guard` throws when both limits are `null`.
- `model` and `provider` pick the chat model, which every brain and
  subagent runs on: the coordinator, the oracle and the explorer as much as
  the coder, the researchers and the reviewers. Empty means the ambient
  model. There is no second chat model: the agent has one chat slot,
  `main`, so a model pick always reaches the model that answers.
- `routerModel` and `routerProvider` pick the decision model that can send
  a plain message straight to the coder or the researcher
  (`docs/dev/agents/agent-router.md`). Empty means no routing.
- `judgeModel` and `judgeProvider` pick the decision model that may refuse
  a broad shell line ("The command judge" in `docs/dev/stdlib/safe-bash.md`).
  Empty means no judge.
- `imageModel` and `imageProvider` pick the model `generateImageFile` makes
  images with. The coordinator binds them into the tool, so the model can't
  pick one. Empty means `generateImage`'s default.
- `extraTools` is a record. `main` is added to the tools of the model that
  answers the turn, and `coder` to the tools of the two coders. Only the
  coordinator brain has coders.

The function has one mode. Nothing in it asks whether a person is present.
It offers no background job tools, because a job belongs to the run and is
stopped when the run ends, and in a web server the run usually ends when the
call returns. A caller whose run stays alive passes the job tools in
`extraTools`.

`agencyAgent` is a plain `def`, not a handoff. Called from code, its brains
run on the caller's active thread, so a second call continues the first
one's conversation. Each brain adds its own prompt with
`ensureSystemMessage`, so a thread holds it once. Called as a tool, it
starts on a fresh thread, as every ordinary tool does
(`docs/dev/runtime/threads.md`).

### Progress events

The function prints nothing. Callers follow it through the runtime
callbacks (`onToolCallStart`, `onToolCallEnd`, `onLLMCallEnd`, and the
rest), and through `emit` from `std::statelog`:

- Each subagent wrapper emits
  `{ type: "agencyAgent.subagentStart", agent, message }` when it starts.
- The coordinator emits
  `{ type: "agencyAgent.routerFailed", model, provider, error }` when the
  router model fails, once per router model (`failureNotice` in
  `stdlib/agents/brains/coordinator/router.agency`).

## How settings reach the subagents

`agencyAgent` builds one `AgentSettings` record
(`stdlib/agents/brains/settings.agency`) from its parameters. The subagent
wrappers in `stdlib/agents/brains/coordinator/` take it as their first
parameter:

```
export handoff def oracleAgent(
  settings: AgentSettings,
  userMsg: string,
  maxSeconds: number | null = null,
  maxDollars: number | null = null,
): Result<string>
```

`settings` comes first because Agency refuses a parameter with no default
after a defaulted one (AG6039). `coordinatorTools(settings, turnStart)`
binds it on each wrapper with `.partial(settings: settings)`. A bound
parameter is left out of the tool's schema, so the model sees only
`userMsg` and the budget parameters. `tests/agency/agents/brainCoordinatorTools.agency`
checks this.

## A prompt in place of the brain's own

`AgentSettings.systemPrompt` (and `agencyAgent`'s `systemPrompt`) takes the
place of the prompt a brain puts on the thread. Missing or `""` means the
brain's own. Each brain calls `promptFor(settings, OWN)`; the coordinator
skips reading `coordinator.md` when one is given. A trial brain's primer is
not its prompt: `spawntest`, `scripttest`, `learntest` and `talktest` keep theirs and
replace only the minimal brain's coding rules.

`brainPrompt(brain)` returns a brain's own prompt, so a front-end can show
it and start an edit from it. The trial brains return the minimal brain's.
The coordinator's is a failure when `coordinator.md` can't be read.
Subagents keep their own prompts. Perry uses this for a chat's edited
prompt. `tests/agency/agents/brainPrompt.agency` checks it.

## What the harness passes in

Paths in this section are relative to `lib/agents/agency-agent/`.

`answerTurn` in `lib/answer.agency` builds each turn's call:

- `context` is the global instructions, `globalInstructionsText()`, and
  nothing else. `context` reaches every subagent, including the writing
  reviewer and the rewriter, which read it as part of the task their prose
  was written for.
- In the REPL, for the coordinator brain, `addReplStyle()` adds one line on
  how to format a reply for the terminal to the conversation thread, as the
  grounding is added. The minimal and simple brains get no such line. The
  coordinator, the coders, and the researcher run on that thread and see
  it. The review, writing, and rewrite subagents open their own thread and
  do not. A one-shot run prints plain text and gets no such line. The
  stdlib brains say nothing about how a reply is displayed, because a
  caller such as a web back end shows it some other way.
- The main model is left empty: `pickModelsForAgent` already set the
  ambient one. The router, judge and image models come from the resolved
  slots. `routerModelFor()` passes no router model when the harness
  rewrote the message, such as a slash command that became its skill's
  text.
- `maxCost` and `maxTime` are `-1`. A whole-agent limit comes from
  `--max-cost` and `--max-time`, which the runtime enforces as a root
  budget.
- `extraTools.main` is `cliTools()` (`lib/cliTools.agency`) for the
  coordinator brain, and nothing for the other two. It holds the tools that
  differ per user (learned tools, saved tools, Claude Code skills, MCP
  tools), then the CLI's own (`learnSkill`, `writeToolFor`, the presets
  skill and tools, `useLlmOptions`, `learnTools`, `searchSessions`), then,
  in the REPL, the job tools and the readers for saved output.
- `extraTools.coder` is `sessionJobTools()`: the job tools in the REPL, and
  nothing in a one-shot run.

The grounding block goes on the conversation thread, not in `context`. It
holds the session facts, the date, the working directory, and the project
`AGENTS.md`. `agent.agency` builds it once with
`groundingText` and stores it with `setGrounding` (`lib/grounding.agency`). Each turn adds that stored
string with `ensureSystemMessage`. Two reasons:

- A system message that stays on the thread is cached by the provider. A
  message that expires is sent again, uncached, every turn.
- The text holds the date, the directory, and the models.
  `ensureSystemMessage` matches by exact text, so a block rebuilt every
  turn would be added a second time whenever one of those changed.

A moved working directory is handled by `withProjectContextIfMoved`, which
puts the new folder's block above the next message. The `--agent code`
start target keeps its own project block the same way, in
`lib/startTargets.agency`.

The `--agent` start targets (`code`, `agencyCode`, `research`, `oracle`,
`explorer`, `review`, `writing`, `rewrite`) call one stdlib wrapper
directly, through `runStartTarget`. Only the coordinator brain has them.

The harness prints the subagent start line and the router failure line from
an `onEmit` callback in `lib/trace.agency`.

## The conversation thread

No brain opens a `thread` block, so a turn runs on the run's active thread.
Before and after each turn, `runTurn` in `lib/turn.agency` records that
thread's id with `setConversationThread` (`lib/record.agency`). It records
before the turn so that a turn the user cancels still leaves the id behind. Compaction,
the context percentage, the session title, the resume transcript, and
`searchSessions` read the thread the id names
(`docs/dev/agents/agent-sessions.md`, `docs/dev/agents/agent-compaction.md`).

## The end of a one-shot turn

A `-p` run ends when the brain's turn returns, and nobody is there to say
"keep going". So `oneShot` in `agent.agency` checks the reply first
(`finishUnfinishedTask` in `lib/endCheck.agency`). The router's decision
model reads the reply on a thread of its own and picks one of three labels:

```
type ReplyState = "finished" | "unfinished" | "blocked"
```

- `"finished"` ends the run.
- `"unfinished"` runs the brain again with the message "The task is not
  finished. Continue it now, or say why you can't." The run prints the last
  reply.
- `"blocked"` runs the brain again, once, with the message "No one will
  reply to you. Decide yourself and continue, or say what makes the task
  impossible." A brain that asks for a decision can usually make it. A
  second `"blocked"` ends the run.

What each label gets is one row of `PUSHES` in `lib/endCheck.agency`: the
message, and how many times in one run. A label with no row ends the run.

The run gets at most 2 extra turns, whichever messages they carry, and the
root budget still applies.

`finishUnfinishedTask` does not know how to run a turn. Its caller passes
that as a block, so a program with its own turn and tools can use the check:

```
reply = finishUnfinishedTask(reply) as message {
  return runContinueTurn(message)
}
```

The block returns a `Result`. A failure ends the check with the earlier
reply and the failure's text.

The check runs only after a turn that succeeded, and only for the brain,
not a start target. With no router model, or when the question fails, the
reply counts as finished: a check that cannot run never keeps a run going.
Each answer, and a failed question with its error, is a `debug` event in
the run's statelog ("end check" and "end check failed"). It is not printed,
because a one-shot run's output is the reply and the session's cost.

In `agency agent`, the extra turn goes through `runContinueTurn` in
`lib/turn.agency`. Its
message is the harness's, not the user's, so it gets no slash expansion, no
project block, and no attachments, and it is marked rewritten
(`setMessageRewritten`), so the router does not route it. Routing it would
let the router send "continue" to the coder or the researcher, when the
coordinator is the one that knows what is left and can brief the coder.

## The safety boundary

The rule, in one sentence: **every turn runs inside the one
`cliPolicyHandler` that `agent.agency` installs, and that handler decides
every interrupt the turn raises.** The interactive REPL and the one-shot
`-p` both run their turns in its `handle` block. A rule decides what it
covers. What no rule decides is asked about at the terminal, or rejected
with a reason for `-p`, where no one is there to ask. For a line the REPL
submits, the asking goes by way of a saved checkpoint
(`docs/dev/agents/agent-sessions.md`, "When a session is saved"), and the
same handler does it.

`agencyAgent` installs no handler of its own. The only reads it approves are
of the files packaged with Agency, through `agentPrompt` and `agentSkill`,
which is what every stdlib agent does. So the harness policy decides every
interrupt a turn raises. `tests/turn.agency`
(`sessionPolicyDecidesTheAgentsInterrupts`) runs a turn whose model writes a
file under the CLI policy, and the write is rejected.
`tests/agency-js/agent-oneshot` checks the same for `-p`.

Handlers in Agency are not try/catch. When a function raises an interrupt,
every handler up the chain is consulted, and if any one of them rejects,
the interrupt is rejected. So code inside a turn that wraps its own work in
`with approve` still cannot get past the policy handler.

The `interactive` flag is threaded into the shell's policy handler
(`cliPolicyHandler(interactive: ...)`). In a one-shot run there is no user
at a terminal, so `askAbout` rejects an interrupt the policy does not
decide with a reason the model reads, instead of a prompt nobody can
answer.

## Statics read the user's files only in the harness

A `static const` runs once per process, when its module loads, and every
module in the import closure runs its statics at startup
(`docs/dev/compiler/init-topsort.md`). A static in a stdlib module that read
the user's files would read them in every program that imports the module.
So the reads of the user's own files stay in the harness's modules:

- the global `AGENTS.md` (`lib/globalInstructions.agency`),
- the Claude Code skills and `.claude/commands` (`lib/claudeSkills.agency`,
  `lib/commandPalette.agency`),
- the bundled presets skill (`lib/cliTools.agency`).

The stdlib modules' statics read only the packaged prompts and skills.
`lib/stdlib/agentBrainStatics.test.ts` fails on a static in
`stdlib/agents/brains/` or `stdlib/agents/agency.agency` that calls any
function not on the test's list. A function goes on the list only after
someone has read it and everything it calls. A tool list that includes
`searchTools` is built inside a function, never in a static, because
`searchTools` reads the search API keys from the environment.

`projectContextText` reads the instruction files `with approve`, so
building the grounding, or a block for a moved folder, never prompts. A
`reject` rule in the run's policy still wins, since every handler is
consulted.

## The spawntest brain

A trial of starting agents from the agent. `spawntestBrain` in
`stdlib/agents/brains/spawntest.agency` is the minimal brain with one more
tool, `startAgent(task, name)`. The tool calls `spawn`
(`docs/dev/runtime/spawn.md`) on `stdlib/agents/programs/task.agency`,
which runs `agencyAgent` with the minimal brain on the one task, prints
the reply, and exits.

- **Approving a start.** `startAgent` raises `std::spawn` and installs no
  handler, so the session's policy decides, or the user is asked. The
  prompt shows `maxCost` and `maxTime` as `null`, yet the agent does stop:
  `task.agency` passes no budget, so `agencyAgent`'s defaults of $50 and
  30 minutes apply. `std::spawn` pins `dir` and `filename` in an "always
  approve when" rule, and both are the same for every start, so that one
  answer approves every later start, whatever its task.
- **The started agent's rules.** `startAgent` passes no policy, and the
  model cannot give one. Every question the started agent raises, a file
  read included, waits for a person to answer with `agency attach`.
- **The model.** A started program cannot see the ambient model of the
  program that started it. `startAgent` passes `settings.model` and
  `settings.provider` as flags, and `agency agent` fills those two in for
  this brain only (`namedMainModel` in
  `lib/agents/agency-agent/lib/answer.agency`). A caller that sets
  neither gets the started program's own configured model.
- **The context.** `settings.context` goes to the started agent as the
  first message of its conversation, through `spawn`'s `messages`. It is
  kept out of the arguments, which the process list shows to every user of
  the machine. The task is in the arguments.
- **Nothing comes back.** The tool returns the process id, the name, and
  the output file, and the reply goes to that file.
- **The install folder must be writable.** `agency run` compiles
  `task.agency` next to its source and keeps its build manifest in the
  package folder. In an install the user cannot write to, such as one made
  with `sudo npm install -g`, the manifest is never saved, so every start
  tries to compile again and fails. The `task.js` the package ships is not
  used.

## The scripttest brain

A trial of having the agent write its quick checks in Agency. In one
session, the coordinator ran five `node -e` scripts to read a JSON file
and call a function. Each script asked one question for the whole script,
so the user had to read the script to answer it. An Agency program asks
about each file it reads or writes and each command it runs, through the
same handlers as the agent's other tools, so the user answers questions
about what the program does instead of reading it.

`scripttestBrain` in `stdlib/agents/brains/scripttest.agency` is the
minimal brain with two more tools and a short primer on Agency in its
system message:

- `runAgency(source)` type-checks a program the model wrote and runs it.
- `agencyScript(task)` hands a task to the stdlib Agency writer, which
  writes and checks the program, then runs it.

The primer tells the model to write a quick check in Agency instead of
`node -e`, `python -c`, or a shell script, and to use those only when the
question is about Node or Python themselves. It holds one example program
and a list of the mistakes models make most often in Agency, such as
`if (count)` on a number or `readFile`. It is about 2 KB.

It is built on the minimal brain so that it can be benchmarked against
it: the two differ only in the two tools and the primer.

- **Why a primer and not the tutorial.** The full tutorial is about 34 KB,
  and on the main thread it is sent with every model call, whether or not
  the call writes Agency. Without any Agency in the main context, the model
  writes Python every time it is free to choose. The primer is the
  smallest text that still moves that choice. The tutorial stays in the
  writer's own system prompt, where `agencyScript` uses it.
- **runAgency checks first.** It runs `typecheck(strict: true)`, which also
  reports the imports and JavaScript names the separate process refuses.
  When the program has errors, they come back as one line each and nothing
  runs. The strict check does not catch every undefined name: it accepts
  `keys(x)` with no import of `keys`, which then fails at run time.
- **agencyScript is a subagent, not a handoff.** The writer,
  `agencyCodingAgent`, works on a thread of its own with `strict: true`
  and a budget of $1 and 5 minutes. It does not see the conversation, so
  the task has to name every file and say what to return. The tool returns
  the result and the program's source, so the model can save the program
  to a file. If the writer gives up, its failure comes back and nothing
  runs.
- **The run.** Both tools call `runCode` with the agent working directory
  as `cwd` and as `dir`. So a relative path names a file there, and a
  program can import an Agency file there, such as
  `import { solve } from "./solve.agency"`. `runCode` raises `std::run` to
  start the process. Every effect the program raises goes to the session's
  handlers (`docs/dev/runtime/subprocess-ipc.md`). The tool returns what
  `main` returns. Printed output does not come back to the model.
- **A handler inside the program approves nothing on its own.** Models
  write `ls(dir) with approve` into these programs. The program's own
  approval still sends the interrupt on to the session's handlers
  (`docs/dev/runtime/subprocess-ipc.md`, "The distributed handler chain"),
  and the agent's policy handler always answers: with a saved rule, with a
  rejection in a one-shot run, or by asking the user
  (`cliPolicyHandler` in `stdlib/policy.agency`). It never returns "no
  answer", which is the one case where the program's approval would stand.
- **A question inside the program.** The agent's handler asks the user
  inside the handler, so the program waits for the answer and does not
  pause. A host whose handlers leave an interrupt undecided gets the usual
  subprocess pause: the child saves a checkpoint and exits, and resuming
  runs it again from that point in a new process.
- **Nothing forces the tool.** The model can still run `node -e`, because
  some checks are about Node itself, such as how Node resolves a package.
  Whether the model follows the message is the question the trial answers.
- **The harness treats it as the minimal brain.** `agency agent` gives it
  no CLI tools, no REPL style line, no session facts rule, and no
  `--agent` start targets, as for `minimal`.

## The learntest brain

A trial of an agent that starts with few tools and learns the rest. Every
tool an agent is given is sent with every request, so a large tool list
costs context on every call. This brain is given five tools and is told
where more are.

`learntestBrain` in `stdlib/agents/brains/learntest.agency` is the minimal
brain with `AgentSettings.learn` on. Any brain offers the same tool when
`learn` is on (see "`learn` on any brain" below); this brain keeps the
trial's name. With it on, a brain has one more tool and four sentences on
its next model call:

- `learn(file, names)` takes the path of an Agency file and the names of
  functions in it. Those functions become tools for the rest of the
  conversation.
- The sentences give the path of the stdlib's Agency files and the path
  of `stdlib/agents/prompts/learnable-tools.md`, which lists the modules
  worth learning, one per line.

The model finds a tool with its own `read` and `bash` tools, then calls
`learn`:

```
read   <stdlib>/agents/prompts/learnable-tools.md
bash   grep -n "export def" <stdlib>/data/tech/hackernews.agency
learn  file: "data/tech/hackernews.agency", names: ["hnStories"]
hnStories ...
```

It is built on the minimal brain so that it can be benchmarked against
it: the two differ only in the tool and the sentences.

- **`learn` is a handoff.** The tool list of a running `llm` call is
  fixed, so a tool learned during a call cannot join it. `learnFromFile`
  (`stdlib/agents/lib/learnTool.agency`) learns, makes its own `llm` call
  on the caller's thread with the longer tool list, and calls `endTurn()`.
  That call uses the options builder the brain bound when it offered the
  tool, so the model keeps every tool it had.
- **The path rules** are in `_learnSource` (`lib/stdlib/learnSource.ts`).
  A leading `~` is expanded. A relative path is looked up in the agent's
  working directory, then in the stdlib folder, so the model can pass a
  line of the list as it is written. A file inside the stdlib folder is
  learned as its `std::` module, so the approval prompt and a policy rule
  see `module: "std::data/tech/hackernews"`. The module name must be one
  in `STDLIB_MODULES`, spelled the same way, so a file in that folder that
  is not a stdlib module is refused. Any other file is learned as a file,
  which is how a folder of the user's own Agency files is used.
- **Only a `.agency` file is accepted.** `learn` reads and parses the file
  in the agent's own process before it raises its first interrupt. The
  rule limits that read to Agency source files.
- **A name already in the model's tools is refused.** `wikipedia` and
  `web/search` both export `search`, so a model that learned one cannot
  learn the other. The check is by name alone, so it cannot tell the same
  function from another one with that name. The message for a learned
  name says both: call the tool if it is the one you want, and a second
  function with that name cannot be learned.
- **An empty `names` list is refused.** The library's `learn` takes it to
  mean every public function, which would add a whole module to the
  context.
- **The brain installs no handler.** Reading the list and the stdlib
  folder raises the ordinary read effects, and the folder is outside the
  working directory. `learn` raises `std::run` once to inspect the file,
  with `function: "<inspect>"`. Each call of a learned tool raises
  `std::run` again, then the function's own effects from inside the child
  process (`docs/dev/stdlib/agency-function-tools.md`).
- **Learned tools belong to the run.** The records are in a global in
  `std::agents/lib/learning`. Two `agencyAgent` calls in one run share
  them, even on separate threads.
- **The list is written by hand.** `lib/stdlib/learnableIndex.test.ts`
  fails when a line names a file that is gone or a module with no public
  function.
- **The harness treats it as the minimal brain.** `agency agent` gives it
  no CLI tools, no REPL style line, and no `--agent` start targets.

## `learn` on any brain, and the run's learned tools

- **`AgentSettings.learn`** (and `agencyAgent`'s `learn`) turns `learn` on
  for the brain's main agent. Each brain adds `learnToolFor(optionsFor,
  settings, extraTools)` to its own tool list, binding its own options
  builder as `optionsFor`: `minimalOptions`, `simpleOptions`, or
  `coordinatorOptions` with `turnStart` bound, so the call after a learn
  keeps the coordinator's clock. There is no table of brains; a new brain
  binds its own builder.
- **The primer expires with the next call** (`addLearnPrimer`, a system
  message with `expires: "llmCall"`). Turning `learn` off between turns
  takes it away. It is still there for the handoff's own call, which runs
  inside the call that offered `learn`.
- **The agent's own `learnTools` handoff** (`cliTools.agency`, a tool with
  a namespace) builds its continued call from `coordinatorOptions`, with
  the CLI tools as the caller's, so a model that uses it keeps `learn` and
  every other tool for the rest of the turn.
- **Every brain offers the run's learned tools,** after its own and the
  caller's, whether `learn` is on or not. A caller can learn tools itself
  with `learnSessionTools` and they reach the main agent. Subagents don't
  get them.
- **The records name their source.** `learnedTools()` lists each learned
  tool's name, its source (the `std::` module or the file's path) and its
  function, for a front-end to show. A record saved by an older version
  has no source, and is listed with `""`. `forgetLearnedTools(names)`
  drops records; the prepared programs stay, since other records may share
  them.
- **`_learnableModules()`** (`lib/stdlib/learnableModules.ts`) returns
  `learnable-tools.md` as module ids and notes, so a front-end can offer
  the same list the primer points the model at.

`tests/agency/agents/brainLearn.agency` and
`tests/agency-js/coordinator-learn` check these.

## Adding a brain

1. Create `stdlib/agents/brains/<name>.agency` exporting
   `def <name>Brain(prompt, settings: AgentSettings, extraTools: any[]): Result<string>`.
   Read no user file in a static. `stdlib/agents/brains/simple.agency` is
   the smallest example.
2. Add it to `AgencyAgentBrain`, to the `match` in `agencyAgent`, and to
   `agencyAgentBrains()` in `stdlib/agents/agency.agency`.
3. Add a test under `tests/agency/agents/`, as `brainSimple.agency` does.

## The agent's modules, from outside the package

The package exports every compiled module of the agent, by its real path:

    import { askedEffort } from "pkg::agency-lang/dist/lib/agents/agency-agent/lib/session"

A program outside the package can import them to build a session program
of its own, as Perry does. The path must be the real folder, because a
`pkg::` import resolves the part after the package name to a file in the
package.

- **They are the agent's own modules**, with the same standing as the
  files under `agency-lang/stdlib-lib/`. They have no generated docs, and
  any release can rename or remove a function in them. The importing
  program learns of it at its next compile. Moving the agent's folder, in
  the source or in `dist/`, breaks every such import.
- **Some functions have no caller in this package**, such as `moveRecord`
  in `lib/record.agency`. They are kept for those programs.
  `tests/agency-js/agent-modules-import` imports and calls them this way.
- **Import only the modules the program needs.** Loading a module runs
  its top-level code, and `lib/trace.agency` registers callbacks that
  print every tool call to the terminal, for every run in the process.
- **A process that holds many sessions** calls two setters once, before
  any session runs (`agency-lang/stdlib-lib/agentProcess.js`).
  `_setManySessions(true)` stops the scans of a folder's commands and
  skills being kept for the process, where one session could read
  another's. `_setLocalModelsAllowed(false)` refuses every local model
  request with "Local models are not available here." Both default to
  the terminal's answer, and forgetting one gives no error.

## Known limits

- There is no `/brain` slash command to switch mid-session. Pick a brain
  per run.
- Attachments are detected only for the main target. Named targets get bare
  text.
- A library user who has memory on gets the coordinator's memory calls: it
  sets the memory id to `"main"` and passes `memory: true`, and the
  research wrapper offers the memory tools. Memory is off in `agency agent`.

## A compiler bug met while building this

A `match` *expression* inside a block body keeps its value on the enclosing
function's stack, so a local assigned from it (or an outer `let`) reads
back `null` inside the block. `oneShotAgent` in `agent.agency` uses
`if (result is success(r))` instead.
