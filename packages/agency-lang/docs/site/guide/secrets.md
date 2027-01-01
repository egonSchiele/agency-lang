---
name: Secrets
description: Declare an API key with `secret` so it is never saved in a checkpoint, and is read again each time the program resumes.
---

# Secrets

When a program pauses on an [interrupt](/guide/interrupts), everything it holds
is saved in a checkpoint: its variables, its arguments, its globals. An API key
in a variable is saved too, as plain text.

A `secret` is a global that is left out of the checkpoint:

```ts
import { env } from "std::system"
import { fetch } from "std::http"

secret TOKEN = env("PROVIDER_TOKEN") with approve

def listDroplets(): Result {
  const headers = { Authorization: TOKEN }
  return fetch("https://api.example.com", path: "/v2/droplets", headers: headers)
}
```

## How it works

A secret is declared at the top of a file, as the result of one function call.

- **On a run**, the call is made when the file's top-level code runs, like any
  global. Agency saves the call's arguments.
- **In a checkpoint**, the secret's value is left out. So is every copy of it:
  in another variable, a record field, or an argument of a paused function.
- **On a resume**, Agency makes the same call again with the saved arguments,
  and puts the new value back in every place a copy was.

```ts
let config = { name: "ACCOUNT_A_KEY" }
secret KEY = env(config.name) with approve

node main() {
  config.name = "ACCOUNT_B_KEY"
  const headers = { Authorization: KEY }
  return send(headers)          // pauses here
}
```

The checkpoint holds the name `"ACCOUNT_A_KEY"`, and nothing where `KEY` and
`headers.Authorization` were. A resume calls `env("ACCOUNT_A_KEY")` again. It
does not read `config.name` again, so the later change to it does not matter.

If the key was rotated while the program was paused, the resumed program uses
the new key.

## The call is checked like any other

A secret's function can raise interrupts, and `env` does. The declaration's own
`with approve` answers them, on the first run and on every resume. Every other
handler still gets its say: a [policy](/guide/policies) that rejects `std::env`
stops the read, whatever the declaration says.

A secret is a string, or `null` when it is not set:

- A function that returns anything else stops the run at the declaration.
- A secret that had a value when the program paused must have one on resume.
  If the read is rejected, is not answered, or finds nothing, the resume stops
  with an error. Nothing is restored, so you can fix the problem and resume the
  same checkpoint again.

## Only direct copies are left out

Agency follows a secret the way it follows a [tag](/guide/tags): through direct
copies. A value your program computes from a secret is a new value.

```ts
const headers = { Authorization: TOKEN }          // a copy: left out
const copy = headers.Authorization                // a copy: left out
send(TOKEN)                                       // a copy inside send: left out

const header = "Bearer ${TOKEN}"                  // a new string
const trimmed = TOKEN.trim()                      // a new string
const same = passThrough(TOKEN)                   // from TypeScript: a new value
```

A new value that still holds the secret's text cannot be saved. So **a program
holding one cannot pause.** Before Agency keeps a checkpoint, it searches it
for the text of every secret. If it finds one, it refuses the checkpoint, and
the interrupt that wanted to pause gets a failure that names the variable:

```text
Cannot save a checkpoint: stack.stack[0].locals.header holds the text of the
secret TOKEN. ...
```

These all put a secret's text where the search finds it:

- an interpolated string, such as `"Bearer ${TOKEN}"`
- a string method that keeps the text, such as `TOKEN.trim()`
- a value a TypeScript function returned, even when it returned the secret
  unchanged
- a prompt or message sent to a model with `llm()`
- a failure from a function that was called with the secret, since a failure
  records the arguments

So build the whole value inside the secret's function, and copy it from there:

```ts
def bearer(name: string): string | null {
  const token = env(name)
  if (token == null) {
    return null
  }
  return "Bearer ${token}"
}

secret AUTHORIZATION = bearer("PROVIDER_TOKEN") with approve

def listDroplets(): Result {
  const headers = { Authorization: AUTHORIZATION }
  return fetch("https://api.example.com", path: "/v2/droplets", headers: headers)
}
```

The search looks for the secret's exact text. It does not find a changed copy,
such as `TOKEN.toUpperCase()` or a base64 encoding. Those are saved.

## What a secret cannot do

- **It cannot go in a list.** `[TOKEN]` and `items.push(TOKEN)` are errors. A
  list's methods move values without Agency knowing, so a secret in a list could
  be saved as plain text. Put it in a record field. A record that holds a secret
  cannot be in a list either, and a program that has one cannot pause.
- **It cannot be an argument of another secret's function.** The arguments are
  saved. Read the first secret inside the function instead.
- **It cannot be bound with `.partial()`.** Pass it when the function is called.
- **It is declared at the top of a file**, not in a node or a function, and it
  cannot be exported, reassigned, or made `static`.
- **Its call takes plain arguments**: no block and no `...` spread. The
  arguments must be plain data, because they are saved: text, numbers, records
  and lists of those.

## Limits to know

- **Every secret is read at the start of every run**, and again on every
  resume, whether or not that run uses it. A program that imports ten files
  with a secret each makes ten reads.
- **Two programs in one process.** If your TypeScript app loads two unrelated
  Agency programs into one process, a run of one also reads the other's
  secrets at its start. `agency serve` loads one program per process and is not
  affected.
- **`restore()` inside a run** takes a checkpoint that holds a secret only when
  that run made it. Resume a checkpoint from a file from outside the program.
- **In the logs**, a secret's text is hidden wherever it appears, including
  inside a longer string. `print()` still prints it.
- **TypeScript code gets the real value.** A function you import from
  TypeScript can store or log it, and Agency cannot follow it there.
- **A checkpoint names what a resume reads.** The arguments of a secret's
  function are saved in the checkpoint, and a resume reads with them. Someone
  who can edit a checkpoint can change `"ACCOUNT_A_KEY"` to another name.
  [Sign checkpoints](/guide/checkpointing) that leave your app. And note that
  `with approve` on the declaration approves the read whatever the name is: a
  [policy](/guide/policies) that allows `std::env` only for the names you
  expect rejects any other.
