# Shadow metadata and global secrets

> **Status, January 1, 2027.** This plan was built as PRs #1789 and #1790 and then reworked. The design of how tags are decided and how they cross a call, and of how `tag` works, is replaced by `2027-01-01-rework-tags-and-secrets.md`, beside this file. Read that plan and `docs/dev/runtime/shadow-metadata.md` for what the code does now. Neither PR is merged.

Revised December 31, 2026 · [Implementation plan](../plans/2026-12-28-shadow-metadata.md) · Awaiting review

An Agency program should be able to pause an authenticated request without saving the credential in its checkpoint. **Every secret has a module-level declaration that exists independently of the execution stack.** Agency saves the inputs to a per-run secret, calls its initializer again on restore, and puts the result back into every protected copy before execution continues.

## Why a static variable or log redaction isn't enough

`stdlib/http.agency` leaves headers out of the HTTP approval question. But by the time `fetch` asks, its `headers` argument is already in a function frame. `State.toJSON` saves arguments and locals. A hosted caller can receive the checkpoint with the question. Even a token read from a static can appear in that argument. `redact` hides log text; it does not remove the value from the checkpoint.

The design has two independent parts:

1. **Shadow metadata** is information stored alongside a variable, argument or field. It follows direct copies without changing the JavaScript value. Ordinary tags can originate anywhere. Future source tracking could use the same mechanism; this work does not implement it.
2. **A secret** is an immutable module binding whose string result receives a protected mark. The mark identifies the declaration by module and binding name. Copies carry the same mark. A **saved input** is the public JSON value of an argument the author explicitly supplied to the initializer.

## Example: a DigitalOcean provider

Today `~/perry-tools/digitalocean/providers/droplets.agency` exports functions such as `create`, `lookup` and `destroy`. They delegate to `callAdapter`. The TypeScript adapter in `providers/api.ts` handles authentication, account and ownership checks, and the API calls. A per-run global lets those functions share a credential without requiring a node entry point or a process-wide token.

Proposed Agency example, showing only the authorization and request plumbing:

```agency
import { fetch } from "std::http"

expected def getCredential(name: string): Result<string> raises <perry::credential>

def authorization(name: string): string | null {
  const token = getCredential(name)
  if (isFailure(token)) {
    return null
  }
  return "Bearer ${token.value}"
}

secret TOKEN = authorization("DIGITALOCEAN_TOKEN") with approve

export def listDroplets(): Result {
  if (TOKEN == null) {
    return failure("Missing DigitalOcean credential")
  }
  const headers = { Authorization: TOKEN }
  return fetch("https://api.digitalocean.com", path: "/v2/droplets", headers: headers)
}
```

`getCredential` illustrates a possible Perry host function, not an existing pack API. The host would declare the interrupt, enforce the pack's credential and destination permissions, and be supplied again on resume. `with approve` does not override an enclosing rejection. Existing pack protections such as refusing redirects and checking account identity still matter. This change does not migrate the pack or add a credential-specific HTTP API.

At an HTTP pause, the checkpoint contains the public name `DIGITALOCEAN_TOKEN`. The global, the header field and the argument to `fetch` refer to the same declaration. None of those slots contains the bearer string. On resume the initializer runs once for that declaration. The pending HTTP answer applies only to HTTP.

## Where secrets live

| Declaration | Lifetime | What runs on resume |
|---|---|---|
| `secret KEY = f(input)` | One binding per module per run, shared across that run's nodes | Call `f` with the saved input. Do not recompute `input`. |
| `static secret KEY = f(input)` (optional) | Shared like an ordinary static | A fresh process runs the whole initializer, **including** `input`. A warm process reuses the static. No saved static arguments. |

Ship the ordinary global form. Include the static form only if it reuses existing static initialization without substantial new machinery. Otherwise defer it and reject the syntax clearly. Never use shared statics for credentials that differ by user or run. Ordinary global visibility rules apply: module functions can use the binding; another module can receive a protected copy through a call.

**A global secret is read when its module loads.** That is the start of every run that imports the module, and every resume, whether or not the run uses the secret. A program that imports ten providers reads ten credentials per run. A `static secret` is read once per process instead. Neither form waits for first use.

No node, `def`, loop or nested block can declare a secret. Those scopes can finish before a later checkpoint, leaving no declaration to revisit without recreating expired execution state. In particular, `goto` releases the previous node's frame. No old node handlers or local variables are needed to reconstruct a global.

**Copies can cross nodes.** Given the module declaration above, this use is legal:

```agency
node main() {
  const headers = { Authorization: TOKEN }
  goto send(headers)
}

node send(headers: Record<string, any>) {
  return fetch("https://api.digitalocean.com", path: "/v2/droplets", headers: headers)
}
```

`send` receives the mark on `headers.Authorization`. A pause there resumes in `send`. A copy in an ordinary mutable global, including one written through an alias, is also legal. Overwriting a copy does not change the declaration. No reference counts or node-exit checks are needed.

## Which parts of the call repeat?

The right side must be a direct call to a statically resolved named Agency `def`, including an imported alias. Preserve normal type, effect, capability and top-level initialization checks. The declaration may use a normal statement `with` modifier. No new initializer effect allowlist. Reject expressions such as `secret KEY = a ?? b`, dynamic callees, partials, native targets, nodes and inline blocks. Put complex computation inside a named helper.

```agency
import { env } from "std::system"

let config = { name: "ACCOUNT_A_KEY" }
secret KEY = env(config.name) with approve
config.name = "ACCOUNT_B_KEY"
```

The first run evaluates `config.name` once and saves `"ACCOUNT_A_KEY"` with the module's globals. Restoration calls `env("ACCOUNT_A_KEY")` under the declaration's modifier and the current run policy. It leaves `config.name` equal to `"ACCOUNT_B_KEY"`. If the argument were `findAccount().keys[i].name`, none of that expression would repeat. The compiler already knows the callable; the checkpoint supplies only data.

- **Snapshot explicit inputs.** Accept JSON primitives, finite numbers, dense arrays and plain records recursively. Save a detached deep copy. Give the initializer a fresh copy on every call, including the first. Caller and callee mutations cannot alter the snapshot. Shared subobjects become independent JSON values. Reject cycles, native objects, functions and lossy representations rather than silently coercing anything. Preserve named argument binding, omission and evaluation order.
- **Inputs are public.** `f(config)` saves the whole record; `f(config.name)` saves only the selected value. Never pass raw credentials as inputs. For example, `secret KEY = identity(env("TOKEN"))` would save the token. Make the read inside the outer function instead. Refuse a marked secret anywhere in a saved input, including a nested field. `secret SECOND = f(KEY)` is unsupported. Do not use a static initializer to bypass this restriction.
- **Write repeatable initializers.** Omitted defaults run normally again. A constant default is fine. Defaults reading mutable globals can change even without a call. Globals, files, host state, clocks and side effects inside the function are the author's responsibility. Aim for the same result. Agency does not compare hashes or replay earlier account checks. If a credential can change teams, enforce identity at the sensitive operation.
- **Missing values.** Accept `string` and `string | null`. Initial `null` means ordinary absence, with no protected value to rebuild. A previously present string must reconstruct to a string. A changed string replaces every protected copy. A missing or rejected credential fails restoration before any dependent operation. Never rerun a completed null check or substitute a stale credential.

## Permissions and restore order

Use normal module initialization on the first run. On restore, initialize statics normally, restore the saved global data, then repeat only the completed global secret calls with saved inputs. Reconnect all marked locations before any resumed statement, handler or callback can observe an unresolved value. Keep ordinary globals and their side effects untouched. Reuse one result across branch copies. Cloning a branch, reading a checkpoint and inspecting logs do not execute initializers.

The original declaration's `with`, handlers inside its function, and applicable host policy govern the read. A later `handle` surrounding the paused HTTP request cannot authorize it. Never skip an applicable enclosing handler. Root rejection wins. Top-level initialization cannot pause for a person: if a read would need an interactive answer, fail clearly without writing a partial restore. Do not change normal top-level rules or give `secret` special permissions. Retry with the original checkpoint under an answering policy.

## What follows a copy?

```agency
const a = "Paris"
const b = "Paris"
tag(a, "source", "guide")
const c = a
```

With `tag` imported from `std::tag`, `a` and `c` have the source tag. `b` does not. Tagging `c` later leaves `a` alone. For records, the variables have independent tags but aliases share the metadata of actual fields. A normal overwrite or deletion clears old metadata. Arguments and return values follow the same rules without changing function signatures.

Direct copies include record fields, destructuring, spread/rest, selected operands, successful result extraction and compiler temporaries. Computations create ordinary values. Interpolating `"Bearer ${KEY}"` **outside** an initializer can put plaintext in a checkpoint. Build the final header inside the initializer. Arbitrary native copies and mutations, model output and deliberate disclosure are outside this guarantee.

```agency
const keys = [TOKEN]       // Refused when TOKEN holds a secret
const names = ["KEY_A"]   // Ordinary JSON input: allowed
```

A secret cannot go into an array, including via methods, nested records or an alias mutated after insertion. Ordinary tags can still be used on arrays. Index assignments and literals propagate tags; arbitrary native array methods need not move tags with values. Do not silently treat an unsupported secret operation as a public copy.

| Mark | Supported logs | Checkpoint |
|---|---|---|
| Ordinary tag | Visible | Value and user tags |
| `redact` | Label or marker | Plaintext, tags and saved scrub text |
| Secret, even after removing tags | Marker | Inert declaration reference and user tags |

Protection starts when the outer call returns. Earlier initializer frames, logs and traces may contain plaintext, even during reconstruction. A live debugger can see it. Never persist the secret scrub list. Text scrubbing can hide equal public text in logs; it must never decide which checkpoint fields to replace. Checkpoint signing and verification protect against tampering where enabled. Unsigned checkpoints require trusted input.

## Alternatives and risks

Explicit partials add ceremony and retain mutable objects by reference. Arbitrary initializer expressions require deciding which subexpressions repeat. Node declarations would require lifetime rules and possibly historical handler reconstruction. Defer those until a concrete use case warrants them. Wrappers would require secret-aware consumers. Global declarations and saved inputs avoid all four costs.

Before building, verify bootstrap ordering for late imports, branch copies, in-process restores and handler scope. A missing mark can expose a credential; a wrong mark can replace public data. Measure the cost of ordinary unmarked calls and assignments. Explain the changed equal-value tag behavior and checkpoint compatibility before release.

## What was built, and where it differs from the text above

Added January 1, 2027, after the investigation (`docs/superpowers/plans/2026-12-28-shadow-metadata-investigation.md`) and the build. The developer doc `docs/dev/runtime/global-secrets.md` describes the shipped design. Where it and this spec disagree, the developer doc is right.

- **The repeat call runs before the checkpoint is restored**, on the copy of the globals that static initializers already use. Its results stay in memory and are handed to the restore. Nothing is "resolved" into the saved state first.
- **`restore(cp)` inside a run** accepts a checkpoint that holds a secret only when the run's own list holds it with the same contents, or it has a valid signature and this run's `traceId`.
- **A secret's function that returns anything but a string or null** stops the run at the declaration.
- **A secret's function that reads a secret not read yet** stops the resume with an error. The pass runs in declaration order.
- **`static secret` is not built.** It is a parse error.
- **A list cannot hold a secret**, and neither can `.partial()`.
- **Two unrelated programs in one process** read each other's secrets at the start of a run. This is not fixed, by the owner's decision. The guide states the limit.

> **Replaced, January 1, 2027.** A secret is no longer followed by a mark, and a list or `.partial()` can hold one. A checkpoint now saves a reference wherever a value is equal to a secret. `docs/dev/runtime/global-secrets.md` describes what the code does.
