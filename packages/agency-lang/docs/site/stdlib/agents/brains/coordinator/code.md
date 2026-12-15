---
name: "code"
description: "The two coders of the Agency agent's coordinator brain. Both are"
---

# code

the stdlib coding agent (`std::agents/coding`), and both are handoffs:
  they continue the coordinator's conversation, so they see the request and
  whatever was read before it, and their edits and test output stay in its
  history.

  `codeAgent` is for every language but Agency. `agencyCodeAgent` adds the
  Agency prompt, the bundled docs tools, and the typecheck and test tools.
  The docstrings are written for routing, not for the agents' own
  behaviour. The coordinator binds `settings` with `.partial`, so the model
  never sees it.

  Relative paths resolve against the agent working directory
  (`setAgentCwd`/`getAgentCwd`).

## Constants

### agencyTutorial

The tour of the language that the stdlib Agency writer also gets. An
agent of your own that writes Agency puts it in an `<agency_tutorial>` block
below `agencyCodeRules`. It is "" when the file did not ship, and
tests/agency/agency-agent-code-prompt.agency fails in that case.

```ts
/** The tour of the language that the stdlib Agency writer also gets. An
agent of your own that writes Agency puts it in an `<agency_tutorial>` block
below `agencyCodeRules`. It is "" when the file did not ship, and
tests/agency/agency-agent-code-prompt.agency fails in that case. */
export static const agencyTutorial = agentPrompt("agency-tutorial.md") catch ""
```

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/agents/brains/coordinator/code.agency#L96))

### agencyCodeRules

The Agency coder's rules, for an agent of your own that writes Agency.
They name the tools of `agencyCoderTools`, so offer that list with them: an
agent with a list of its own can be told to use a tool it lacks. "" when the file did not ship, and the same test
fails in that case.

```ts
/** The Agency coder's rules, for an agent of your own that writes Agency.
They name the tools of `agencyCoderTools`, so offer that list with them: an
agent with a list of its own can be told to use a tool it lacks. "" when the file did not ship, and the same test
fails in that case. */
export static const agencyCodeRules = agentPrompt("agency-code.md") catch ""
```

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/agents/brains/coordinator/code.agency#L102))

### agencyCodePrompt

```ts
export static const agencyCodePrompt = """${agencyCodeRules}

<agency_tutorial>
${agencyTutorial}
</agency_tutorial>
"""
```

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/agents/brains/coordinator/code.agency#L106))

### NOT_FOR_AGENCY_CODERS

Tools an agent that writes Agency with the conversation in view does not
need from a caller: `agencyDocs`, since it has the docs tools, and
`writeAgencyFile`, whose writer sees no conversation.

```ts
/** Tools an agent that writes Agency with the conversation in view does not
need from a caller: `agencyDocs`, since it has the docs tools, and
`writeAgencyFile`, whose writer sees no conversation. */
export static const NOT_FOR_AGENCY_CODERS = ["agencyDocs", "writeAgencyFile"]
```

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/agents/brains/coordinator/code.agency#L136))

## Functions

### agencyCli

```ts
agencyCli(args: string[]): any
```

Run the `agency` CLI with the given arguments. Returns an object with
  `stdout`, `stderr`, and `exitCode` (same shape as `bash`). `test`,
  `typecheck`, `ast`, `fmt`, and `run <file>` need no installed `agency`,
  and nor do the functions behind them (testFile, typecheckFile, parseAST,
  format, runFile). Read-only subcommands such as `doc` and `effects` run
  the executable. Run any other, such as `lint`, with the shell.
  Arguments are passed directly (no shell interpretation).

Starts the `agency` program only for the read-only subcommands, the ones
the built-in policies approve. A question about any other names a program
and its arguments but no command line, so a caller that plans or judges
command lines can only refuse it or ask a person. The shell tool asks one
it can work with.

**Parameters:**

| Name | Type | Default | Description |
|---|---|---|---|
| args | `string[]` |  | CLI arguments, e.g. ["typecheck", "foo.agency"]. The first element is the subcommand. |

**Returns:** `any`

**Throws:** `std::guard`, `std::read`, `std::run`, `std::exec`

**Needs:** `fileRead`, `fileWrite`, `subprocess`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/agents/brains/coordinator/code.agency#L46))

### agencyCoderTools

```ts
agencyCoderTools(settings: AgentSettings): any[]
```

Return the tools that check, run, test and review Agency code.

The Agency tools with a small definition each, for any agent that works on
Agency code: the Agency coder adds the docs tools to them. `settings` is
bound where a tool takes it, so the model never sees it.

**Parameters:**

| Name | Type | Default | Description |
|---|---|---|---|
| settings | [AgentSettings](../settings.md#agentsettings) |  | The call's settings |

**Returns:** `any[]`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/agents/brains/coordinator/code.agency#L120))

### writeAgencyFile

```ts
writeAgencyFile(
  settings: AgentSettings,
  file: string,
  task: string,
): Result<string>
```

Have a separate writer, who knows the whole language, write a new Agency file and save it. It is saved only if it typechecks and compiles. The writer does not see this conversation, so the task must say everything it needs.

`agencyCodingAgent` for an agent that wants a file: offered as it is, it
gives back the whole source, which the caller would have to type out again
to save. New files only, checked before the writer runs and again by the
write: the writer returns a whole program, so over an existing file it could
drop what was there. Asks for the folder when it is new, then for the write.
A refused write gives the draft back with the refusal.

**Parameters:**

| Name | Type | Default | Description |
|---|---|---|---|
| settings | [AgentSettings](../settings.md#agentsettings) |  |  |
| file | `string` |  | Path of the new .agency file |
| task | `string` |  | What the file should do and export |

**Returns:** `Result<string>`

**Throws:** `std::guard`, `std::write`, `std::mkdir`

**Needs:** `fileRead`, `fileWrite`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/agents/brains/coordinator/code.agency#L177))

### codeAgent

```ts
codeAgent(
  settings: AgentSettings,
  userMsg: string,
  maxSeconds: number | null = null,
  maxDollars: number | null = null,
): Result<string>
```

Hand a coding task to the coder: reading, writing, and editing code,
  running commands, builds, and tests. Use it for every language except
  Agency. It continues this conversation, so it sees everything above, and
  its edits and command output stay in your history.

**Parameters:**

| Name | Type | Default | Description |
|---|---|---|---|
| settings | [AgentSettings](../settings.md#agentsettings) |  |  |
| userMsg | `string` |  | what needs doing. |
| maxSeconds | `number \| null` | null | working-time cap in seconds, when the user gave a deadline; null for the default (15 minutes). |
| maxDollars | `number \| null` | null | spend cap in dollars, when the user gave one; null for the default ($20). |

**Returns:** `Result<string>`

**Throws:** `std::guard`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/agents/brains/coordinator/code.agency#L233))

### agencyCodeAgent

```ts
agencyCodeAgent(
  settings: AgentSettings,
  userMsg: string,
  maxSeconds: number | null = null,
  maxDollars: number | null = null,
): Result<string>
```

Hand a task about Agency code to the Agency coder: writing, editing,
  typechecking, running, and testing `.agency` files, and questions about
  Agency syntax, the standard library, or the `agency` CLI. It has the
  Agency documentation and the typechecker, which the general coder does
  not. It continues this conversation, so it sees everything above, and
  its edits and command output stay in your history.

**Parameters:**

| Name | Type | Default | Description |
|---|---|---|---|
| settings | [AgentSettings](../settings.md#agentsettings) |  |  |
| userMsg | `string` |  | what needs doing. |
| maxSeconds | `number \| null` | null | working-time cap in seconds, when the user gave a deadline; null for the default (15 minutes). |
| maxDollars | `number \| null` | null | spend cap in dollars, when the user gave one; null for the default ($20). |

**Returns:** `Result<string>`

**Throws:** `std::guard`

([source](https://github.com/egonSchiele/agency-lang/tree/main/packages/agency-lang/stdlib/agents/brains/coordinator/code.agency#L255))
