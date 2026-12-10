---
name: Policies
description: Explains how to define structured policies — rules matching on interrupt effect and data — to auto-approve or reject interrupts inside handler blocks.
---

# Policies

Claude Code has an interesting feature. When it asks you for approval for a tool, you can also say "don't ask me about this tool again". You auto-approve that tool for the future. How do you add a feature like that to your agent? By using policies.

## Basic policies

Here is an example of a policy:

```ts
  const policy = {
    "std::read": [{ action: "approve" }],
    "std::write": [{ action: "reject" }],
    "std::shell": [{ action: "reject" }]
  }
```

This policy approves all reads and rejects all writes and shell commands.

To use the policy, you need to check it in a handler block.

```ts
import { checkPolicy } from "std::policy"

handle {
  someFunc()
} with (interrupt) {
  return checkPolicy(policy, interrupt)
}
```

Policies are a structured way to respond to interrupts based on their effect.

The rules of handlers still apply, so if a policy approves an interrupt, but a different handler rejects it, that interrupt will still get rejected.

Here I've defined the policy as a variable, but its just an object. It could just as easily come from a JSON file, or a database.

## Matching on interrupt data

In this example, I am matching on the interrupt effect, but I can additionally match on the interrupt data too. For example, here is a policy that approves all reads from the `/tmp` directory, and rejects all other reads.

```json
{
    "std::read": [
      { "match": { "dir": "/tmp" }, "action": "approve" },
      { "action": "reject" }
    ]
}
```

The key is the interrupt's [effect](/guide/effects), and the value is an array of rules. For the rules, *first match wins*.

### Globs
You can also use *globs*. For example, here is a policy that allows users to read all Markdown files:

```json
{
    "std::read": [
      { "match": { "filename": "*.md" }, "action": "approve" },
      { "action": "reject" }
    ]
}
```

A folder rule covers everything under the folder, including folders whose names start with a dot: `{/proj,/proj/**}` also covers `/proj/.github`.

### `rejectMessage`

You can provide a custom rejection message for a rule using the `rejectMessage` field.

```json
{
    "std::write": [
      { "action": "reject", "rejectMessage": "Writes are not allowed by this policy." }
    ]
}
```

This is the equivalent of:

```ts
return reject("Writes are not allowed by this policy.")
```

If the interrupt was raised by a tool call and get rejected, the reject message will be sent to the LLM. This is a good place to tell the LLM what to do instead.

## Rules for other agents

Your program can call another agent it [connected to](/guide/connecting-agents), and that agent's interrupts can come back to your program to be answered. Your policy sees those too. So a policy needs to tell them from your own program's interrupts, and from each other.

The rule is simple: **a rule is for your own program's code, unless it says which agent it is for.** Every rule you have seen so far never matches an interrupt another agent raised. That holds for a rule under `"*"` too, so a policy that approves everything approves nothing another agent does.

A rule for another agent says which one, with one of three keys in its `match`:

| Key | Matches | Good for |
| --- | --- | --- |
| `from.address` | The address your program connected to, as a glob | An agent at a fixed place |
| `from.group` | Any one of the groups your program gave the connection, as a glob | Agents started on the fly |
| `from.connection` | The connection's id, as a glob | `"*"` for any connected agent |

```json
{
  "std::bash": [
    { "match": { "from.group": "daytona" }, "action": "approve" },
    { "match": { "from.address": "http://fridge.tailnet.ts.net:8700" }, "action": "reject" },
    { "match": { "from.connection": "*", "command": "git status*" }, "action": "approve" },
    { "match": { "command": "git status*" }, "action": "approve" }
  ]
}
```

- The first rule approves every shell command from an agent in the group `daytona`.
- The second rejects every shell command from the agent at one address.
- The third approves `git status` from any other agent.
- The last approves `git status` for your own program's code, and for no agent.

Notes:

- A rule with one of these keys never matches your own program's interrupts.
- You can put one of these keys beside any other key, as the third rule does. All of them must match.
- `from.group` matches when *any one* of the connection's groups matches. (A list in an interrupt's data is the other way round: every item must match.)
- There is no key for the agent's name. The name is what the agent says about itself, so an agent could claim any name. The address, the groups and the connection are things your own program knows for itself.
- In an address, `*` does not cross a `/`. Use `from.connection: "*"` to say "any agent".
- When you answer "always" at a prompt for another agent's interrupt, the saved rule gets that agent's `from.address`. It covers that agent only, and never your own program's code.
- An interrupt can also reach your program through a subprocess (one started with `run()`) that called an agent. Your program did not make that connection, so no rule matches such an interrupt. It goes to a handler or to you, and the prompt offers no "always" answer for it.

The built-in prompts say where an interrupt came from, so you can see which agent is asking:

```
std::bash
────────────────────────────────────
From "Hawk" at http://mini.tailnet.ts.net:8700

Run this command?
```

## Running with a policy from the command line

You can also apply policies on the command line, when running an Agency program using `agency run`.

```bash
# A named built-in policy
agency run --policy recommended agent.agency

# A policy JSON file
agency run --policy ./my-policy.json agent.agency

# Inline effect lists
agency run --approve std::read,std::ls --reject std::write agent.agency
```

Notes:

- The built-in names are `recommended`, `minimal`, `with-writes`, and `approve-all`.
- `--approve` and `--reject` take comma-separated [effect](/guide/effects) names. You can also give either flag more than once. Reject takes precedence, so if you have an effect in both approve and reject, it gets rejected.
- The [rules of handlers](/guide/handlers.md#the-rules-of-handlers) still apply. Think of this as just another handler.
- An interrupt that asks for a value, such as `question()` or a draft waiting for review, goes to the prompt under `--interactive` even when an approve rule matches it, so you give the answer its content. Without `--interactive`, an approve rule answers it with no value: the program reads a null answer, which for a draft review means accept and for `question()` means no answer. A reject rule rejects it either way.

### The `--interactive` flag

By default, any interrupts that aren't addressed by your policy, and aren't handled by your agent, will cause a crash. Run with the `--interactive` flag if you want to be prompted to approve or reject those interrupts instead.

### The `--wait-for-response` flag

`--interactive` needs a terminal. A program started in the background, or by a scheduler, has none. Run it with `--wait-for-response` and it keeps running and holds those interrupts until you answer them from another terminal with `agency attach`:

```bash
agency run --wait-for-response --policy recommended agent.agency
```

The policy still answers everything it has a rule for. The program never approves or rejects the rest by itself. See [waiting for an answer](/cli/run#waiting-for-an-answer) and [`agency attach`](/cli/attach).


## Literal values from TypeScript

```typescript
import { escapeGlob } from "agency-lang/runtime";

const match = { listId: escapeGlob("groceries[1]") };
```

`escapeGlob` escapes pattern characters, including quotes, so they are treated
as part of the value. An empty pattern matches only an empty value.

Policy path normalization still applies: a leading `./` is ignored. In `dir`
rules, `.` also matches the launch directory, and `<agency>` and `<agent-home>`
expand to their configured directories. Escaping does not disable these aliases.
