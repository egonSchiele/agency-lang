# Freeze JavaScript's built-ins for untrusted code (#971, layer 3)

## The problem

Under `--agency-only`, a program cannot name a JavaScript global and cannot
build code from a string (layers 1 and 2 shipped). But the objects it runs on
are still shared and mutable. The program can change a built-in — reach
`Array.prototype` by walking from a value it owns, assign a new `push` or
`some` — and every later call to that method, the runtime's own calls
included, runs the program's version.

I reproduced this on `main`, and the owner's review reproduced it again: a
`--agency-only --reject '*'` program replaced `Array.prototype.includes` and
the runtime then crashed in its own `CAPABILITIES.includes`. This is the open
"layer 3" of #971.

The two design documents the roadmap points at (the SES feasibility note and
the layer-3 plan) were never committed — not on `main`, not in history. This
plan starts the design again from the code as it stands.

## What the spike settled

The owner ran phase 1. On Node 26.12.1, with `--frozen-intrinsics` on every
process, both `tests/agency-js/test-cli-agency-only` and `test-cli-policy`
pass, the `Array.prototype` attack is blocked (`Cannot assign to read only
property`), and the override mistake does not bite (an `Error` subclass that
sets `this.name` still works). Startup cost is about 0.01 s. So the CLI, the
compiler, the stdlib, and the subprocess cases all survive frozen built-ins.

But the flag freezes **only** what the JavaScript language defines. I confirmed
that a userland class prototype and `Buffer.prototype` both stay writable under
it. So do `URL`, `EventEmitter`, `process`, the global bindings
(`globalThis.Array = ...`), and — the one that matters — the runtime's own
classes. The owner's second repro planted a property on
`AgencyFunction.prototype` (the stdlib's `print` then had it), swapped one
function's body into another through `_fn`, and replaced `invoke` for every
function in the process. No interrupt was raised.

This changes the shape of the work. The flag is necessary but not sufficient:
the policy check and the signature check run on `AgencyFunction`, on the `Run`,
and on the handler list, and the flag protects none of them. SES has the same
limit — `lockdown()` freezes the built-ins and leaves userland classes to a
separate `harden()` — so option B does not fix it either.

## The goal, and what is in and out of scope

Goal: a program under `--agency-only` cannot change an object the rest of the
process depends on — not a language built-in, and not a runtime class the
checks run on.

That takes two parts, and both are in scope:

1. Freeze the language built-ins — the Node flag.
2. Freeze the runtime's reachable classes — `AgencyFunction` and the others a
   program can walk to, plus each `AgencyFunction` instance after it is built.

Out of scope, left for a later issue: replacing the child's global object with
a facade that holds only the standard library (the "Compartment" step). That
defends a different problem — *reading* a capability off a runtime object that
leaked into an Agency value — and is a much larger change the roadmap already
gates separately. **This plan stops a program from changing shared objects; it
does not stop it from reading a runtime object. Say so in the docs, and do not
call #971 fully closed.**

## Two ways to freeze the built-ins, cheapest first

### Option A — Node's `--frozen-intrinsics` flag (recommended, confirmed)

Node freezes the built-ins at startup with `--frozen-intrinsics`. We already
add Node flags for an `--agency-only` child in one place
(`agencyOnlyNodeFlags`), so this is one flag plus the warning silencer. The
spike confirms it blocks the attack, handles the override mistake, and lets the
whole runtime still run. The flag is experimental, so Node prints a warning;
`--disable-warning=ExperimentalWarning` silences it. That silencer hides every
experimental warning in the child, not only this one — an accepted trade, noted
so it is a choice and not an accident.

### Option B — SES `lockdown()` (not worth it here)

The roadmap's named approach. After the spike, option B buys almost nothing the
flag does not already give: it freezes the same built-ins, it leaves the
runtime's classes writable (needs `harden()` too), and the override mistake the
flag already survives was its main advantage. Against that it costs a ~5 MB
dependency under the 7-day supply-chain cooldown. Keep it only as a fallback if
a future Node drops or changes the flag.

## Implementation plan

- **Phase 1 — finish the spike (small effort, high impact).** Mostly done. What
  is left: run one program that makes an LLM call (smoltalk's request path is
  the one part the owner did not exercise under the flag); run the two agency-js
  tests once on Node 22.13.0, the oldest `engines` allows, since the flag is
  experimental and could differ there; and write the `Run`-write test — empty
  the handler list on the `Run`, then call a function that raises an interrupt,
  to size how urgent the runtime-class hole is. **Hand the measurement runs to
  the owner.**

- **Phase 2 — wire the flag into the child (small effort, high impact).** Make
  `--frozen-intrinsics` and the warning silencer named constants beside
  `NO_CODE_FROM_STRINGS` in `agencyOnly.ts`, returned from
  `agencyOnlyNodeFlags`. Every site that already reads it then gets the freeze:
  `agency run` (`commands.ts:62`), `agency test` (`util.ts:343`), a
  `std::agency` subprocess (`ipc.ts:546`), and `spawn`, which re-runs
  `agency run --agency-only` (`spawn.ts:151`). Confirm the two routes the owner
  did not check — `agency resume` and a background job started from an
  `--agency-only` run — carry it too, or note why they do not.

- **Phase 3 — freeze the runtime's reachable classes (medium effort, high
  impact; may be its own PR after phase 2).** Freeze the prototypes of
  `AgencyFunction` and the other runtime classes a program can walk to, and
  freeze each `AgencyFunction` instance once its constructor finishes. The open
  question, and the reason this may lag the flag: the runtime may itself mutate
  an `AgencyFunction` after construction (binding parameters rebuilds one — see
  `fn:` in the `withBoundParams` path), so freezing instances has to not break
  the runtime's own legitimate writes. Measure that before committing, the same
  way phase 1 measured the flag.

- **Phase 4 — tests and docs (small effort, high impact).** See below.

## Tests (phase 4)

Add two fixtures to the existing `test-cli-agency-only` suite (it already holds
~20 fixtures sharing one `test.js`, so the CI cost is negligible):

- The built-in attack: a program replaces an array method through a
  runtime-built key. With the flag the write throws `Cannot assign to read only
  property` and the node crashes, but the process still exits 0 (as
  `codegen-walk.agency` does today). So the fixture asserts on the **output**,
  not the exit code: the error line, and a later `includes` call that returns
  the real answer. Add a comment like `codegenWalk`'s in `test.js` saying this
  is the check that fails if the flag falls off the spawn arguments.
- A positive control: `arr.push`, `JSON.parse`, and a custom `Error` subclass
  still run.

Write both so a *failing* test means only "the freeze did not take" inside a
throwaway child — never anything that touches real state.

Docs, stating what actually shipped:

- `docs/dev/security/hardening/README.md` and `docs/dev/security/roadmap.md`
  (A1): the language built-ins are frozen; the runtime's classes are frozen by
  phase 3; Node's own classes (`Buffer`, `URL`, …) and the global bindings are
  **not**, and reaching them needs a name layer 1 already refuses, so there is
  no route today. Do **not** mark roadmap A1 layer 3 "done" while the
  Compartment facade is still open — reword, don't tick.
- Remove the two references to the documents that were never committed
  (`roadmap.md` ~48–49, `hardening/README.md` ~96–97), and fix the roadmap F3
  sentence that claims "the SES investigation verified" the runtime.
- One line in `agency-only-bound-names.md` pointing at the new backstop.

## Key decisions

- **The flag, not SES.** Confirmed to work and free of a dependency; SES buys
  nothing extra after the spike. SES stays a fallback only against a future
  Node change.
- **Freezing the runtime's classes is in scope, not polish.** The plan's own
  goal is that the checks run on objects the program cannot touch, and those
  checks run on `AgencyFunction` and the `Run`. The flag alone does not meet
  that, so phase 3 is part of the job — though it may ship as a second PR once
  the flag is in.
- **Follow the file's existing shape.** The new flags become named constants
  beside `NO_CODE_FROM_STRINGS`, not bare strings at the spawn site.
- **`agency debug --agency-only` stays unfrozen, as it already is unflagged.**
  Debug runs the program in the CLI's own process, which has already started,
  so it cannot get `--disallow-code-generation-from-strings` today and cannot
  get frozen intrinsics either. Same documented limit as layer 2, not a new gap.

## Risks and unknowns

- **The runtime may mutate an `AgencyFunction` after it is built (phase 3's main
  unknown).** Freezing instances could break a legitimate runtime write, such as
  parameter binding. Measure before committing; this is why phase 3 can lag the
  flag.
- **smoltalk's LLM request path is still untested under the flag.** The one part
  of the runtime the spike did not exercise. Phase 1 closes it.
- **The experimental flag could differ on older Node, or change in a future
  one.** Phase 1 runs it on 22.13.0; option B is the hedge against removal.
- **Freezing stops change, not reading.** A program can still read a runtime
  object it reaches (the `Run`, a function's fields). Reading a capability off a
  leaked object is the Compartment-facade problem, out of scope here and named
  in the docs so nobody reads "frozen" as "contained".

## Files I expect to touch

Roughly largest diff first:

- `tests/agency-js/test-cli-agency-only/` — the two new fixtures and their
  expected output (the largest change).
- Phase 3's freezes in the runtime — `agencyFunction.ts` and wherever the other
  reachable classes are defined.
- `lib/runtime/agencyOnly.ts` — the flag constants.
- `docs/dev/security/hardening/README.md`, `docs/dev/security/roadmap.md`,
  `docs/dev/compiler/agency-only-bound-names.md` — what shipped, and the dead-
  reference cleanup.
