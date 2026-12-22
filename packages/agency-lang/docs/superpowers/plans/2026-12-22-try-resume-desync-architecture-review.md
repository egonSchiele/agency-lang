# Architecture review: a call in the argument of a tried call runs again on resume

Reviewed: `2026-12-22-try-resume-desync.md`, with the architecture-review checklist.

## What the plan touches

This is a fix to code generation and resume, the most sensitive part of the codebase. It changes `lib/backends/typescriptBuilder.ts` (13 lines in `processTryExpression`), the hoist pass, and `__tryCall` in the runtime. It does not touch `lib/runtime/prompt.ts`, interrupt code, or the checkpoint format. Programs without the shape `try f(g(x))` compile to the same bytes, which is the right way to size a change here.

The design is sound and I would keep it: one step per argument call, each still inside the error boundary, the runtime deciding whether a later call runs, and no new runtime import. The plan was right to reject my first proposal, which would have unwrapped a `Result` that `g` returned.

## Findings, most important first

### 1. The same bug is left open under `with approve` (fixing a symptom)

`const r = try write(path, render(x)) with approve` still runs `render` twice on resume. A tried stdlib call with a computed argument and `with approve` is a natural line to write, even though no file in the repo has it today. The plan says the existing rewrite for the `?` operator, which turns the `with` statement into a `handle` block with the same builtin handler, covers it in about ten lines. Include it. Handlers are safety infrastructure, so the plan must show the generated code and add tests that an interrupt raised by the lifted argument and one raised by the tried call are both answered by the handler, for approve, reject and propagate.

### 2. `try async f(g(x))` is untested

The plan lists it as an open question. `async` lowers to a parallel block, so a lifted argument could land outside or inside the wrong region. Test it. If the result is not clearly right, `walkTry` leaves an `async` operand whole, as it does for a nested interrupt, and the doc lists it as a residual.

### 3. The thrown record is recognised by its shape

A temp holds either the argument's value or `{ __thrownTryArgument: true, failure }`. A value that `g` returns with that shape, for example parsed model output, would be read as a throw: `f` would not run and the `try` would return whatever sits in `failure`. The plan must say what such a value can do that a failure-shaped value cannot already do today (a returned failure already skips `f` through failure propagation), with a test of the look-alike. If it gives anything new, such as reaching a parameter typed `Result` or carrying a forged `checkpoint`, change the representation so the runtime always wraps the value and user data cannot stand in for the record.

### 4. Who else reads a `tryExpression` after the hoist pass

A `try` marked `isArgument` does not produce a `Result`. It produces the raw value. Any code that runs after the hoist pass and assumes a `tryExpression` yields a `Result` would be wrong for it. The plan must list every consumer after the pass (the builder's assignment guards, destructive tracking, effect analysis, the `agency interrupts` command, narrowing) and show each is right for a marked node.

### 5. What the fingerprint change means for real users

Eight shipped modules change their fingerprint, among them `stdlib/safeBash.agency` and three agent files. The plan must say what that means for a saved `agency agent` session and for a served agent with an approval pending across a deploy, and the PR description must say it in plain words.

## Decisions on the plan's open questions

- **`destructiveRan` when an argument throws:** keep today's value, as planned. This PR changes resume and nothing else.
- **Task 8, the one-line form in `repl.agency`:** keep it. The comment there describes a bug that will no longer exist.
- **`f(try g(x))`, short-circuit right sides, operands with a nested interrupt or cast:** stay out, documented as residuals. The tripwire still reports them.
- **Evaluation order in the two unusual shapes:** accepted. Today's order is already not source order.

## Tests

The amount of testing is right for this area. Every end-to-end test is red on main for a stated reason. Two notes: the nine `result.test.ts` cases are described and not yet written, so the builder must see each fail for the right reason; and test 1a (the issue's full program) overlaps 1b (the smallest program), which is acceptable because 1a also covers the loop, the earlier pause and the JSON round trip. Cost is five small programs and about twenty unit cases, well under 1% of CI.

## Docs

One dev doc, `hoist-calls.md`, with the mechanism and the rule. That is the right size.
