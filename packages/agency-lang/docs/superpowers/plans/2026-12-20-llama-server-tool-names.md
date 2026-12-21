# Stop llama-server from changing a model's tool calls

**Problem:** `llama-server` limits what a model may write in a tool call, and
the limit turns some calls into different or broken ones. **Solution:** adjust
the request in `agency local serve`, before it reaches `llama-server`, so the
call the model meant to make gets through.

## What goes wrong

**1. A call to a tool that was taken away becomes another tool.** Agency's
coordinator and its coding subagent share one conversation, but only the
subagent has `bash`. After control returns to the coordinator, a model often
tries `bash` again. `llama-server` only lets it write names from the current
tool list. We took `bash` away from Mistral 5 Nano and asked it to run
`make test`:

```
agencyAgent {"filename": "make test"}
```

The model never hears that `bash` is gone, so it tries again. In our evals this
made Nano repeat one `grep` 40 times and give up.

**2. Arguments out of order break the call.** `llama-server` accepts a tool's
arguments only in the order the tool lists them. `grep` lists `maxResults`
before `filesOnly`. When a model writes `filesOnly` first, it can no longer
finish the name `maxResults`, and the text runs on into the next call:

```
grep {"pattern": "x", "filesOnly": true, "maxResults\": 20}[TOOL_CALLS]bash[ARGS]{": {}}
```

All 10 broken calls of this kind in our Nano logs have an argument out of order.

**3. The model is not told what to do instead.** Once step 1 lets a call to
`bash` through, Agency answers it with:

```
Error: No handler found for tool call bash
```

Qwen 3.8 Flash Next read that as its shell having broken. It never handed
the work to the coding subagent, which still had `bash`, kept writing code
it could not test, and ended with a build that failed. Every model, hosted
or local, gets the same message.

## Steps

Steps 1 and 4 ship in the same PR. Step 1 alone would hand the model the
"No handler found" message from problem 3.

1. **Add back the names of missing tools.** (Small effort, high impact.) A new
   function in `llamaServerRules.ts` finds each tool the conversation called
   earlier that the request no longer offers. It adds the name back, with no
   arguments and the description "Not available right now. Do not call it." A
   call to it then reaches Agency, which already refuses calls to a tool it
   does not have. A request with no tools is left alone.
2. **Close the argument list.** (Small effort, medium impact.) smoltalk sends
   every tool with `additionalProperties: true`. A second function replaces
   that `true` with `false` on each tool that names at least one argument.
   The model then cannot start a name it is not allowed to finish. A tool
   with no named arguments keeps its `true`, because it may take an object
   of any shape.
3. **Test.** (Small effort, high impact.) Unit tests for both functions. Two
   live tests in `llamaServer.live.test.ts` run both examples above through
   `agency local serve`. The `grep` test has an argument listed after the
   misplaced one. If step 2 does not fix the second example, leave it out
   and say so in the PR.
4. **Say what to do instead.** (Small effort, high impact.) When a model
   calls a tool it was not offered, the refusal names the tools it has now:
   "bash is not one of your tools right now, so this call was not run. Your
   tools are: codeAgent, grep. If one of them can do this work, call it.
   Otherwise continue without bash." This one is in the tool loop
   (`toolLoopGuards.ts`), so it helps every provider, not only
   `llama-server`.
5. **Write it down.** (Small effort, low impact.) Add both to the docs, with
   what has to change in `llama-server` before we can remove them.
6. **Report both to llama.cpp.** (Small effort, medium impact.) The facts go
   in `packages/examples/benchmark/upstream-bug-reports.md`, and you decide
   whether to post them.

## Key decisions

- **Fix it in `agency local serve`, not in the agent.** Only `llama-server` has
  this limit. `LLAMA_SERVER_RULES` already holds the other changes we make to
  its requests, so this adds two functions to a list.
- **Say the tool is not available, instead of hiding it.** Adding the name
  back with no explanation would invite the model to call it.
- **List the model's tools, and do not name the one to use.** The tool loop
  knows the names it offers. It does not know that `codeAgent` is the tool
  with `bash`. Naming it would need a record of which handoff offered each
  tool, which is new state in the loop. The list is enough for the model to
  find `codeAgent`.
- **Do not repair broken calls afterwards.** That means guessing what the model
  meant, and then possibly running the guess as a shell command.
- **Do not change the shared conversation.** Giving the coordinator and the
  subagent separate conversations would also avoid the first problem. It is a
  much bigger change, and hosted models do not need it.

## Risks

- **It only covers `agency local serve`.** Someone who points Agency at their
  own `llama-server` still has both problems.
- **In-process models may have the same limit.** `agency run --local` uses
  node-llama-cpp, which I have not checked. If it does, that is a separate fix.
- **The added names cost tokens.** Each is a short line, and only for tools the
  conversation used.
- **Step 2 can put a wrong argument in a call.** After a misplaced argument,
  the model may write only an argument the tool lists later, or end the
  call. When the tool lists none later, the call ends and loses the late
  argument. When it lists one, a model that goes on is made to write that
  one in place of the argument it wanted.
- **Step 2 stops names the tool does not list.** That includes a parameter
  alias, such as `dir` for `grep`'s `path`, which the tool loop would have
  corrected. It also includes a misspelled name, which the tool loop would
  have answered with the valid names. A model that starts such a name is
  made to finish a listed one.
- **Step 2 is untested on a model.** I read the rule in llama.cpp's source
  (`common/json-schema.cpp`, commit 8142a9c76). There, a missing
  `additionalProperties` already means `false`, and `true` is what lets the
  model start a name it cannot finish. The live tests have not run. My
  benchmark proxy does step 1 only, and step 1 works there.

## Files

Largest change first:

- `lib/cli/llamaServerRules.ts`
- `lib/cli/llamaServerRules.test.ts`
- `lib/cli/llamaServer.live.test.ts`
- `lib/runtime/toolLoopGuards.ts` and its test
- `lib/runtime/prompt.ts`
- `docs/dev/agents/tool-loop-guards.md`
- `docs/dev/llm/mlx-local-models.md`
- `docs/dev/llm/upstream-workarounds.md`
- `packages/examples/benchmark/upstream-bug-reports.md`
