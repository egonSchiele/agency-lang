# What hardening has shipped

`goal.md` states the goal: run untrusted Agency code safely with no
operating-system sandbox. `roadmap.md` lists every gap still between the code
and that goal. This directory is the third view: what we have already built.
The roadmap is the to-do list; this is the done list. When a roadmap item
merges, summarize it here and link the dev doc that explains it in depth, so
someone can see the whole hardening story in one place without reading a year
of commits.

## The model these pieces fit into

Think of two doors out of any run of untrusted code.

- **The front door is the policy.** Every world-touching standard-library
  function raises an interrupt before it acts, and the handler chain — with the
  runner's outermost handler having the last word — decides allow or reject.
  This is where all the *granularity* lives: "allow LLM calls, reject their raw
  network access", "allow writes under this one directory". Most hardening work
  is making sure this door cannot be walked around: that pure Agency code has no
  way to reach the world except through it, and that the runner's handler is
  always in the chain.

- **The back door is containment.** If code ever reaches the world *without*
  going through an interrupt — a hole in the language layer, a bug, a
  compromised dependency — containment is what limits the damage. Freezing the
  JavaScript object graph, spawning a locked-down child process, resource
  limits. This door is deliberately dumb: it does not understand what the code
  was trying to do, it just makes "went around the policy" yield as little as
  possible.

The two compose. The front door keeps its fine-grained decisions for every
legitimate effect; the back door is a coarse floor under everything that tried
to skip the front door. Losing granularity would only happen if containment
were the *only* door — it is not, and is not meant to be.

Everything below is grouped by which door it reinforces, matching the argument
in `goal.md`.

## Front door: the only path to the world is the standard library

### Layer 1 — the compile-time bind-check (#971, #973)

Under `--agency-only`, every free identifier in Agency source must resolve to
an Agency declaration, an import, the `std::index` prelude, or a short reviewed
allowlist of pure intrinsics (`Math`, `JSON`, `Number`, `Array`, ...). Anything
else is a compile error, not a warning. This is what stops pure Agency code
from naming `process`, `fetch`, `eval`, or `globalThis` and reaching the host
with no interrupt. The check also covers four positions a plain
identifier check misses: the callee of a `new` expression, the
`constructor`/`prototype`/`__proto__` property walk from a value, tag arguments
(`@validate(...)`), and array/object default parameter values.

Depth: `docs/dev/compiler/agency-only-bound-names.md`. It is defense in depth,
not the whole boundary — that doc explains what the check is and is not sound
against.

### `eval` and `Function` are refused in every program (#991)

Naming `eval` or `Function` is a compile error (AG4014) with or without
`--agency-only`, and whether or not the type checker is on. It covers a
call, the bare name, `new Function`, either name read from the global
object, `globalThis` used as a value, and `.constructor.constructor`.

This stops honest mistakes and model-written `eval`. It is not a
boundary: it reads spellings, and a key built at run time or a
`constructor` taken one statement at a time gets past it. Without
`--agency-only`, nothing stops a program that is trying. Layer 2 below is
the boundary.

Depth: `docs/dev/compiler/agency-only-bound-names.md`, "Two names are
refused in every program".

### Layer 2 — no code generation from strings (#975)

`--agency-only` spawns the child Node process with
`--disallow-code-generation-from-strings`, so `eval` and the `Function`
constructor throw. This closes the one route layer 1 cannot see by reading the
source: a property key *built at runtime* that walks to `Function`
(`m[a + b]` where `a + b` computes to `"constructor"`). Layer 1 and layer 2
ship together for that reason — the syntactic check and the runtime flag cover
what the other cannot.

Wiring: `agencyOnlyNodeFlags` in `lib/runtime/agencyOnly.ts`. The flag is on
for `agency run`, `agency resume`, and `agency test` under `--agency-only`, and
for every child process of such a run (#974). `agency debug` runs the program
in a process that has already started, so only its children get it.

### Layer 3 — freeze the object graph (partly shipped)

Layers 1 and 2 do not change the JavaScript object graph, so a program could
replace a shared built-in — walk to `Array.prototype` through a runtime-built
`__proto__` key and assign a new `some` — and every later call, the runtime's
own included, ran the program's version.

Shipped: an `--agency-only` child runs with Node's `--frozen-intrinsics`
(`agencyOnlyNodeFlags`), which freezes what the language defines — `Object`,
`Array`, `Function`, `JSON`, `Promise`, and their prototypes. The runtime's own
`AgencyFunction.prototype` is frozen too (`lib/runtime/agencyFunction.ts`),
because every function a program holds is an `AgencyFunction` and the prototype
is one `__proto__` walk away; without it a program could plant on it or replace
`invoke` for every function in the process. The `AgencyFunction` class is
frozen with it, because a `constructor` walk reaches the class and its static
checks: without the freeze a program could assign `isAgencyFunction` over
`isBranded`, and an object literal would then pass the brand check.

Not yet shipped, and tracked under #971:

- **Writes to a function object.** A program can still swap the `_fn` of any
  function it holds, and write to nested fields such as `markers` and
  `params`. That includes every stdlib function it imports, and each of
  those is one object shared by the whole process: a program that swaps the
  body of `print` changes `print` for every caller. The fix is to freeze each
  `AgencyFunction` and its nested fields when it is built. The runtime never
  writes to one afterwards (`partial`, `describe`, `rename`, and `preapprove`
  each build a new one), and a trial freeze of the instance broke none of the
  `describe` and `partial-application-*` tests. The unit tests and the
  nested fields are still to be checked.
- **Node's classes and the global bindings.** `--frozen-intrinsics` leaves
  `Buffer`, `URL`, `process`, and `globalThis.Array = …` writable. No route
  to them is known: layer 1 refuses `globalThis` and the other global names,
  and no stdlib function is known to hand a program one of Node's objects.
  That second part matters, because a program needs no name to walk from a
  value to its prototype. A stdlib function that returned a `Buffer` would
  open `Buffer.prototype`.
- **The Compartment facade.** Running untrusted modules against a global that
  holds only the standard library — which would also stop a program *reading* a
  capability off a runtime object it reaches — is a separate, larger step, not
  started.

SES (`lockdown()`) was considered and set aside: it freezes the same built-ins
the flag does, leaves the runtime's classes to a separate `harden()` just as
this does, and the override mistake it repairs is one `--frozen-intrinsics`
already survives — so it buys nothing here against the cost of a dependency.

### Layer 4 — one contained file API

Every file operation the standard library performs on a path an Agency
program chose goes through `host.files`, which on Node is
`lib/host/node/nodeFiles.ts`. The approved directory
is realpathed once, and a symlink at any component below it is refused,
whatever it points at. Reads and writes validate the open descriptor. An
ESLint rule refuses `fs` imports elsewhere under `lib/stdlib` unless the file
is on an allow-list with a reason, and a table-driven test refuses to pass if
an operation is missing from the symlink battery.

Depth: `docs/dev/stdlib/contained-files.md`.

### `run()` takes only what `compile()` made (#1366)

`compile` returns JavaScript in a record the calling program holds. The program
could replace that JavaScript and `run` would start it, around both layers
above. `compile` now signs the record, and `run` refuses one that changed.

Depth: `docs/dev/runtime/checkpoint-integrity.md`, "Compiled programs". Tests:
`lib/runtime/compiledProgram.test.ts` and `tests/agency-js/test-cli-agency-only`.

## Front door: the runner's handler is always outermost

### Root policy handler installed before any user code (#966, #987)

Top-level Agency code — a module's initializers, `const x = read(...) with
approve` at the top level — used to run *before* the runner's policy handler
was installed, so it answered to only the author's own handlers and slipped
past `--reject '*'`. Now `initFreshExecCtx` installs the root policy handler and
the root budget first, before `__initAllRegistered` and any user code. The
resume path installs the policy before re-registering top-level callbacks, and
a `std::agency` subprocess never had the gap (its top-level init consults the
parent's chain over IPC like any other raise).

Test: `tests/agency-js/policy-top-level`. Residual: `rewindFrom` still runs a
replay without installing the policy first (#800, local/debugger-only).

### `setEnv` cannot change the limits of the run it is in

A run reads its policy and budget from the environment again each time it
resumes, so an approved `setEnv("AGENCY_RUN_POLICY", ...)` replaced the
policy. `setEnv` now refuses that name before it asks, and the others in
`PROTECTED_VARIABLES` (`lib/constants.ts`): the budget, the home folders a
policy's `<home>` and `<agent-home>` stand for, the signing keys, and the
variables that load code, such as `NODE_OPTIONS`.

Test: `tests/agency-js/test-cli-policy`.

### Host-supplied root policy for served invocations (#978)

A host serving an agent over HTTP can pass `InvocationOptions.policy`. It
installs as the outermost handler on the fresh run and again on every resume
leg, so every raise — including one made mid-resume — is decided by the host,
over the program's own approving handlers. This is the piece a hosted service
needs to reject `std::write`/`std::shell`/etc. for an uploaded agent regardless
of what the agent's own code approves.

Depth: `docs/dev/agents/approval-policies.md`,
`docs/dev/hosting/how-hosted-serving-works.md`. What remains open on the resume
leg is checkpoint integrity — see below and roadmap B2.

## Back door: the checkpoint cannot be tampered with undetected

A checkpoint is the serialized execution state a program resumes from. Because
a stateless resume restores whatever checkpoint the caller sends, the caller
controls every local the resumed code runs with. Three pieces harden that:

- **HMAC integrity checksum (#981).** A checkpoint can carry an HMAC keyed by a
  server secret; a host verifies it on resume and refuses a checkpoint whose
  state was altered. Depth: `docs/dev/runtime/checkpoint-integrity.md`.
- **Code fingerprints (#982).** A checkpoint records a fingerprint of the code
  of each module it is paused inside, and the runtime refuses to resume if that
  code has changed — so a resume cannot land old execution state into new,
  differently-behaving code. Depth:
  `docs/dev/runtime/checkpoint-code-fingerprints.md`.
- **Schema round-trip fidelity (#977).** The checkpoint schema no longer silently
  drops guards, cost, and drafts when a checkpoint is reloaded from JSON — a
  correctness fix with a safety edge, since a dropped cost guard is a dropped
  budget ceiling.

## Back door: resource limits on the child (partial)

`std::agency.run` already caps a child subprocess: wall-clock time, V8 heap,
IPC payload size, stdout size, LLM cost, and nesting depth, each killing the
child on breach (`run` in `stdlib/agency.agency`, `buildForkOptions` in
`lib/runtime/ipc.ts`). This is the containment unit for agent-written code run
through `run`. What is *not* yet done: the same defaults for the `--agency-only`
CLI child (roadmap G), an environment allowlist instead of inheriting the
parent's full environment (roadmap C4), and OS-level capability denial on the
child (`--permission`; see the roadmap).

## Related, older hardening

- **`--refuse-splices`** (#908, #910) refuses compile-time splice generators,
  which run arbitrary code at compile time. It is the default for every command
  that only checks code, and a flag on `run`, `compile`, and `test run`. The
  editor still runs generators, and that is roadmap A3. Depth: `docs/dev/language/splices.md`.
- **`@always` approve scopes** (#963) let an effect declaration mark scopes that
  are approved without prompting, as data on the effect rather than scattered in
  handlers. Depth: `docs/dev/language/effect-always-tag.md`.
- **A git ref is never read as a path.** Given two words, one of them a path
  outside the repository, `git diff` compares the two files, so a `gitDiff`
  ref like `/dev/null` could print any file under an approval meant for a
  diff. `diffArgs` ends every diff in `--` and one pathspec, and `scrubEnv`
  removes `GIT_LITERAL_PATHSPECS` so the `:/` pathspec keeps its meaning.
  Depth: the comment on `diffArgs` in `lib/stdlib/gitCore.ts`.

## How to keep this current

When a roadmap item merges: add a short entry here under the right door, link
its dev doc, and tick it on `roadmap.md`. Keep this file a map to the depth
docs, not a copy of them — one paragraph per shipped item, with the code
reference and the doc link.
