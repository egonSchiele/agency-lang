# Architecture review: a call in the argument of a call under `with` runs once across a pause

Reviewed: `2026-12-22-with-resume-desync.md`, with the architecture-review checklist.

## What the plan touches

The hoist pass, which decides what code generation sees. It does not touch `lib/backends/typescriptBuilder.ts`, `lib/runtime/`, interrupt code or the checkpoint format. A `handle` block and a `with` statement already compile to the same `runner.handle` call, so no new generated shape is introduced.

## Decision: the wide rule

The plan asks the owner to choose between the wide rule (lower the statement inside every `with`, and wrap in a `handle` block when there is more than one statement) and the narrow one from the issue (rewrite only when lowering produces a temp). Take the wide rule.

- It is one general rule in place of three special cases. `rewritesWithStatement` and `containsUnwrap` lose their only callers and are deleted, and the position model needs no rule of its own for `with`.
- It fixes a shape the narrow rule leaves broken: a call inside a block body under `with`. The plan ran it.
- The code gets smaller: 15 lines added and 33 removed.
- A `with` statement whose inner statement lowers to itself compiles to the same bytes. 194 of 205 shipped modules are identical, and the 11 that change are the ones that hold the bug.

## Findings

### 1. The upgrade note has one unverified sentence

The plan says a saved agent session can be waiting on an approval inside `projectContext` or `sessionChanges`, and that it did not check which built-in policies leave those reads undecided. Find out. If the agent's default policy approves those reads, say so, because then no ordinary session is ever paused there. The PR description should state what is true, not what is possible.

### 2. Two programs the compiler refused are now accepted

A checked cast under `with` (was AG1017) and a nested interrupt under `with` (was a build failure in esbuild). Both follow from the general rule and both are lifted by the code that lifts them outside `with`. Keep them, list them in the PR description, and make sure each has a test that the handler covers the lifted statement: the nested interrupt in particular is raised inside the handler region, and that deserves a test for approve and reject.

### 3. The handler gap found on main is out of scope here and needs its own issue

`let n = async plain(gatedArg(1)) with reject`: `asyncDesugar` moves the argument to a statement before the block, so the `with` handler does not cover it. The interrupt is never approved by mistake, but `with reject` does not reject it. This is a handler not covering code its author put under it. The repo rule is to flag that at once. It is not caused or changed by this plan, so it stays out of this PR. The owner is being told, and the builder should give the smallest program and its output on main for an issue.

## Tests, docs, size

- Two new test files plus rows in three existing unit test files, and one line in an existing fixture. That is in proportion. Every resume row is red on main; the handler rows pass on main and exist to pin the region, which is what they should do.
- Four docs state the old rule, so about 20 lines of doc changes is right.
- The plan is 281 lines, inside the budget.
