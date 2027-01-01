---
name: Secrets
description: Declare an API key with `secret` so it is never saved in a checkpoint, and is read again each time the program resumes.
---

# Secrets

When a program pauses on an [interrupt](/guide/interrupts), everything it holds
is saved in a checkpoint: its variables, its arguments, its globals. An API key
in a variable is saved too, as plain text.

A `secret` is a global whose value is kept out of the checkpoint:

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
- **In a checkpoint**, every value that is exactly equal to the secret is
  saved as a reference to the secret, and not as its text. That covers the
  secret itself and every copy: another variable, a record field, a list item,
  an argument of a paused function.
- **On a resume**, Agency makes the same call again with the saved arguments,
  and puts the new value where each reference is.

```ts
let config = { name: "ACCOUNT_A_KEY" }
secret KEY = env(config.name) with approve

node main() {
  config.name = "ACCOUNT_B_KEY"
  const headers = { Authorization: KEY }
  return send(headers)          // pauses here
}
```

The checkpoint holds the name `"ACCOUNT_A_KEY"`, and a reference to `KEY` where
`KEY` and `headers.Authorization` were. A resume calls `env("ACCOUNT_A_KEY")` again. It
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

## Only a whole value is matched

Agency compares each saved string with the secret's value. It never looks
inside a string.

```ts
const headers = { Authorization: TOKEN }     // equal to the secret: a reference
const copy = headers.Authorization           // equal to the secret: a reference
const same = passThrough(TOKEN)              // still equal: a reference

const header = "Bearer ${TOKEN}"             // a longer string: saved as text
const shouted = TOKEN.toUpperCase()          // a different string: saved as text
```

**A string that contains the secret is saved as plain text, with no error.**
These all do that:

- an interpolated string, such as `"Bearer ${TOKEN}"`
- a changed copy, such as `TOKEN.toUpperCase()` or a base64 encoding
- a prompt sent to a model with `llm()` that has the secret in it
- a record a tool returned to a model, which is saved as JSON text in the
  conversation
- a failure from a function that was called with the secret inside a longer
  argument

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

Matching by value has one more effect. **Any string equal to the secret is
treated as the secret**, even one your program got somewhere else. If the key
changes while the program is paused, that string has the new key after the
resume. A real key is long and random, so this does not happen by accident. A
short secret such as `"test"` would match every `"test"` in the program.

## What a secret cannot do

- **It cannot be an argument of another secret's function.** The arguments are
  saved as plain text. Read the first secret inside the function instead. The
  type checker reports this ([AG2028](/diagnostics/checking#ag2028)), and the
  run stops at the declaration if you compile without it.
- **It is declared at the top of a file**, not in a node or a function, and it
  cannot be exported, reassigned, or made `static`.
- **Its value is a call to a function**, not a literal or a method call
  ([AG2027](/diagnostics/checking#ag2027)).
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
- **The data of an interrupt is shown to whoever answers it.**
  `interrupt app::send("Send?", { key: TOKEN })` puts the key in the question.
- **In the logs**, a secret's text is hidden wherever it appears, including
  inside a longer string. `print()` still prints it.
- **TypeScript code gets the real value.** A function you import from
  TypeScript can store or log it, and Agency cannot follow it there.
- **A checkpoint names what a resume reads.** The arguments of a secret's
  function are saved in the checkpoint, and a resume reads with them. Someone
  who can edit a checkpoint can change `"ACCOUNT_A_KEY"` to another name, or
  add a reference to the secret somewhere new.
  [Sign checkpoints](/guide/checkpointing) that leave your app. And note that
  `with approve` on the declaration approves the read whatever the name is: a
  [policy](/guide/policies) that allows `std::env` only for the names you
  expect rejects any other.
- **A secret has nothing to do with [tags](/guide/tags).** `redact(TOKEN)` is
  not needed, and `removeAllTags(TOKEN)` changes nothing about the secret.
