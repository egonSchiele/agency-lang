# A failed prompt must not approve an interrupt

**Problem.** `cliPolicyHandler` approves an interrupt when its prompt fails. Nobody answered, and the action runs.

**Fix.** Two changes, as two PRs. The handler rejects when it could not ask. And a failure used as a condition becomes an error everywhere, so the next handler written this way fails safe.

## What goes wrong today

```
handle {
  out = deploy()   // raises test::deploy("Deploy to production?")
} with cliPolicyHandler(file: policyFile)
```

The host's prompt function throws ("the terminal went away"). The node returns `RESULT: DEPLOYED`.

The steps, in `askPerson` in `stdlib/policy.agency`:

1. `askUser(intr)` returns a failure, because the prompt threw.
2. `answer.action` is then `undefined`.
3. `approves(undefined)` throws "No prompt option for the decision "undefined"", and the throw becomes a failure.
4. `if (approves(answer.action))` takes the branch, because a failure counts as true.
5. The next line is `return approve()`.

I only made the prompt fail with an `inputOverride` that throws. With stdin closed, the run printed the prompt and exited 13, and nothing was approved. I have not tried the other ways a prompt can fail.

## The cause is wider than this handler

I ran these on main (v0.61.2):

| Program | Result |
| --- | --- |
| A handler function with `if (broken()) { return approve() }`, where `broken` returns a failure | Approved. The action ran. |
| `if (broken()) { ... }` in a node | Took the branch. |
| `if (!broken()) { ... }` in a node | Skipped the branch. |
| A handler function that returns a failure | Error "Handler returned invalid result type". The action did not run. |
| A handler function that throws | Error. The action did not run. |

So a handler that breaks is already safe in two of three ways. The third is a failure read as a condition, and that one approves.

The runtime already refuses other uses of a failure. `answer.trim()` on a failure throws "called '.trim()' on a failure produced by 'input'. Check the Result before using it." A condition is the use it does not refuse.

## Outline

**PR 1. The handler rejects when it could not ask.**

- `askPerson` checks what `askUser` returned before it reads `answer.action`. A failure becomes `reject("Could not ask about this: <the error>")`. Effort: small. Impact: large.
- A test in `tests/agency-js/` with a prompt that throws. It fails on main with `DEPLOYED`. Effort: small.
- Read every other condition in `stdlib/policy.agency` and in the agent's handler code that calls a function which can fail, and fix any that approve on a failure. Effort: small to medium. I have not done this read yet.
- `approval-policies.md` gets a section: a handler that cannot ask rejects.

**PR 2. A failure used as a condition is an error.**

- The conditions of `if`, `while`, `match` guards and if-expressions, and the left side of `&&`, `||` and `!`, raise when the value is a failure: "used a failure produced by 'approves' as a condition. Check the Result before using it." Effort: medium. Impact: large.
- The type checker reports the same thing at compile time when a condition's type is a `Result`. Effort: medium.
- `??` and `catch` are untouched. They exist to handle a failure.
- Guide and `result-failures.md` say it.

## Decisions

- **Reject, not propagate, when the prompt fails.** Propagating would pause the run for a person, and the failed prompt has just shown there is nobody to ask. A rejection gives the model a reason and lets the run go on.
- **PR 1 does not wait for PR 2.** PR 1 is a few lines and closes the hole in the handler people use. PR 2 changes the language and needs your decision.
- **In PR 2 a failure is an error, not false.** Reading it as false would make `if (!check())` take the branch when `check` breaks, which is the same bug the other way round.
- **Your decision needed on PR 2.** It can break a program that tests `if (result)` today. Such a test is always true today, for a success and for a failure, so the program is already wrong. But it runs, and after PR 2 it stops with an error. If you would rather not change the language, PR 1 plus the read of the other handlers is the whole fix.

## Risks

- PR 2 breaks existing programs. Before building it I would count the conditions in the stdlib, the agents, and the published packages whose type can be a `Result`. I cannot count the ones in Perry and BMO from here.
- `value && other` is a common way to guard against null. If `value` can also be a failure, PR 2 makes that line an error.
- PR 2 adds a check to every condition. I expect the cost to be too small to measure and would measure it.
- Unknown: the other ways `askUser` can fail (the terminal lock, the REPL's modal). PR 1 covers all of them at one point, but I have only produced one.
- The repo is public, and PR 1's description and test will describe the bug. I have kept it off GitHub until now.

## Files

Largest diff first.

PR 1:

- `tests/agency-js/` (a new test folder)
- `stdlib/policy.agency`
- `docs/dev/agents/approval-policies.md`

PR 2:

- the code generator for conditions and the runtime helper it calls (`lib/backends/`, `lib/runtime/`)
- the type checker (`lib/typeChecker/`)
- tests in `tests/agency/` and unit tests
- regenerated fixtures
- `docs/dev/language/result-failures.md` and the guide
