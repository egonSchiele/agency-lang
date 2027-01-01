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

## Only direct copies are protected

Agency follows a secret the way it follows a [tag](/guide/tags): through direct
copies. A value your program computes from a secret is a new value, and it is
saved as plain text.

```ts
const headers = { Authorization: TOKEN }          // protected
const copy = headers.Authorization                // protected
send(TOKEN)                                       // protected inside send

const header = "Bearer ${TOKEN}"                  // NOT protected: a new string
const upper = TOKEN.toUpperCase()                 // NOT protected
```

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
