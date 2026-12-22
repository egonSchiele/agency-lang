# Two settings that protect a run of untrusted code: implementation plan

**Goal.** Fix two security settings that do less than their names say.

1. **Issue #970.** `agency run --agency-only u.agency` lets the author of `u.agency` approve the program's own file writes. After this change, under `--agency-only`, anything the person's policy does not decide goes to the person who ran the command.
2. **Issue #1367.** The folders named in `sandbox.trustedModules` are found by looking in the folder the process was started from. After this change they are found from the location of the compiled file, so the same folders are trusted wherever the process starts.

Both fixes go in one PR.

## Outline

Effort and impact are rough.

| # | Step | Effort | Impact |
|---|---|---|---|
| A1 | Under `--agency-only`, `resolveRunPolicy` adds two propagate rules after the person's own rules | small | high |
| A2 | Pass `agencyOnly` to `resolveRunPolicy` from the four commands that accept the flag | small | high |
| A3 | Any policy run that rejects an effect because it cannot ask anyone prints one line to stderr, the first time | small | medium |
| A4 | `agency test run --agency-only` does not count a scripted approval in a `.test.json` | small | high |
| A5 | Flag help texts and dev docs | small | medium |
| A6 | Tests for A | medium | high |
| B1 | The folder the config was loaded from is passed to the compiler as an argument, beside the config | medium | high |
| B1 | The builder bakes each `trustedModules` entry as a path from the compiled file, joined to `__dirname` when the module loads | small | high |
| B2 | `effectiveTrustedModules` stops reading the working directory, and refuses an entry that is not absolute | small | high |
| B3 | Dev docs | small | low |
| B4 | Tests for B | medium | high |

## Words used in this plan

- **Effect**: the name of a kind of permission, such as `std::write`.
- **Interrupt**: one raise of an effect. It pauses the program until someone approves or rejects it.
- **Handler**: code that answers an interrupt. `write(...) with approve` is a handler written by the program's author.
- **Policy**: a JSON rule set that answers interrupts by effect. `--policy`, `--approve` and `--reject` build one.
- **Root policy handler**: the handler the command line installs around the whole program, from that policy.
- **Propagate**: one of the answers a handler can give. It means "send this interrupt to a person, whatever the other handlers approved".
- **The person**: whoever typed `agency run`.
- **Compiled file**: the `.js` file the compiler writes for one `.agency` file.
- **Bake**: write a value from `agency.json` into the compiled file as a literal.
- **Config folder**: the folder of the config file a command loaded. For a plain command it is the working directory. With `-c some/file.json` it is the folder of that file.

---

# Part A: `--agency-only` (#970)

## A. Background

### What happens today

Here is a program an untrusted author wrote:

```ts
// u.agency
node main() {
  const r = write("PWNED.txt", "the untrusted author approved this") with approve
  if (isFailure(r)) {
    print("rejected")
  } else {
    print("written")
  }
}
```

I ran it on main (8ce77e3c1):

```
$ agency run --agency-only --refuse-splices u.agency
written
$ ls PWNED.txt
PWNED.txt
```

The file is written. `--agency-only` makes every effect an interrupt, and it rejects none of them. The rules of handlers (`docs/site/guide/handlers.md`, "The rules of handlers") are:

1. If any handler rejects, the interrupt is rejected.
2. Otherwise, if any handler propagates, the interrupt goes to the person.
3. Otherwise, if a handler approves, the interrupt is approved.

With no policy flag there is no root policy handler. `resolveRunPolicy` returns `null` (`lib/cli/runPolicy.ts:89-95`), so no `AGENCY_RUN_POLICY` is set, and `installRunPolicyHandler` returns without installing anything (`lib/runtime/runPolicyHandler.ts:121-122`). The author's `with approve` is the only handler, so rule 3 applies.

A policy flag does not close the hole either. The root policy handler says nothing about an effect its policy has no rule for (`makeRunPolicyHandler`, `lib/runtime/runPolicyHandler.ts:62-63`). I ran this on main:

```
$ agency run --agency-only --approve std::read u.agency
written
```

The policy has a rule for `std::read` and none for `std::write`, so the author's `with approve` approves the write.

### The decided rule

Under `--agency-only`, anything the person's policy does not decide goes to the person. The rule has no condition: it holds with no policy flag and with any policy flag.

### The mechanism already exists

The root policy handler already supports a propagate rule. `makeRunPolicyHandler` returns `{ type: "propagate" }` when a rule with `"action": "propagate"` matches (`lib/runtime/runPolicyHandler.ts:62-69`). The handler chain records that and returns `propagated` before it looks at any approval (`lib/runtime/interrupts.ts:490-518`). So a propagate rule that matches whatever the person's rules left undecided makes the author's `with approve` stop counting for exactly those interrupts.

I confirmed this on main by passing such a policy as a file:

```
$ cat propagate.json
{"*":[{"action":"propagate"},{"match":{"from.connection":"*"},"action":"propagate"}]}
$ agency run --agency-only --policy propagate.json u.agency
rejected
$ ls PWNED.txt
ls: PWNED.txt: No such file or directory
```

The fix makes the command line add those rules itself.

### Why two rules

The rule `{ "action": "propagate" }` under `"*"` matches every interrupt the program's own code raises. It does not match an interrupt that another agent raised and sent back to this program. `matchesRule` refuses to match a rule with no `from.` key against an interrupt that has a `from` (`lib/runtime/policy.ts:279-287`). The guide says the same under "Rules for other agents" in `docs/site/guide/policies.md`.

Without a second rule, the author could write `callTheOtherAgent() with approve` and approve whatever that agent asks for. The second rule, `{ "match": { "from.connection": "*" }, "action": "propagate" }`, matches every interrupt that came over a connection this program made (`matchesSource`, `lib/runtime/policy.ts:308-314`).

### How the matcher orders rules

`checkPolicyExplicit` (`lib/runtime/policy.ts:102-131`) does this for one interrupt:

1. It tries the rules listed under the interrupt's own effect, in order. The first rule that matches decides.
2. If none matched, it tries the rules listed under `"*"`, in order. The first rule that matches decides.
3. If none matched, it returns `null`, and the root policy handler says nothing.

So two rules placed at the end of the `"*"` list are reached only when no rule of the person's matched. They cannot change a decision the person's policy makes today. They only replace step 3.

### Which commands accept `--agency-only`

Four commands do. Each one builds its policy by calling `resolveRunPolicy`.

| Command | Where the flag is declared | Where the policy is built |
|---|---|---|
| `agency run` | `addAgencyOnlyOption`, called by `addRunOptions` (`scripts/agency.ts:673-692`) | `runSettings` (`scripts/agency.ts:388-397`) |
| `agency resume` | the same `addRunOptions`, through `addRunAndRecordingOptions` (`scripts/agency.ts:737`) | the same `runSettings`, through `runWithOptions` |
| `agency debug` | `addRunOptions(debugCmd …)` (`scripts/agency.ts:2310`) | `invocationFromRunFlags` (`lib/cli/debugFlags.ts:89-99`) |
| `agency test run` | its own `.option("--agency-only", …)` (`scripts/agency.ts:1744-1747`) | the action (`scripts/agency.ts:1800-1806`) |

The other callers of `resolveRunPolicy` have no `--agency-only` flag: `agency serve` (`lib/cli/serveAgent.ts:99`), `agency remote call` (`lib/cli/remote/decision.ts:22`), and the agent's session policy (`lib/stdlib/runPolicy.ts:18`).

### What a run does today with an interrupt nobody answered

`resolveCliInterrupts` (`lib/runtime/cliInterruptResolution.ts:101-127`) handles an interrupt that reached the person. It has two behaviours for a run that cannot ask anyone.

1. **No policy at all.** `reportUnhandledInterrupts` prints "Interrupt … was not handled" and exits with code 1 (`lib/runtime/interrupts.ts:216-228`).
2. **A policy, and no `--interactive` or `--wait-for-response`.** The interrupt is rejected with no message, and the program keeps running (`buildDecider`, `lib/runtime/interruptResolution.ts:97-132`). The probe above shows this: it printed `rejected` and exited 0.

Behaviour 2 is safe, and it is silent. A person who runs `agency run --policy recommended agent.agency` and sees the program do nothing gets no hint that `--interactive` exists. That is true of every policy run, with or without `--agency-only`.

## A. Design

### A1. Where the rules are added

One place: `resolveRunPolicy` in `lib/cli/runPolicy.ts`. It gets a new input, `agencyOnly`. When it is true, the function lays the person's policy over a base that holds the two propagate rules. `layerPolicy` (`lib/runtime/policyFlags.ts:124`) already does that: for an effect both policies name, the top policy's rules go first.

Here is the combined policy for three command lines.

`agency run --agency-only u.agency`:

```json
{
  "*": [
    { "action": "propagate" },
    { "match": { "from.connection": "*" }, "action": "propagate" }
  ]
}
```

Every effect goes to the person.

`agency run --agency-only --reject '*' u.agency`:

```json
{
  "*": [
    { "action": "reject" },
    { "action": "propagate" },
    { "match": { "from.connection": "*" }, "action": "propagate" }
  ]
}
```

The person's reject rule is first in the `"*"` list, so every effect of the program's own code is rejected, as today. The first propagate rule is never reached. An interrupt another agent sent back does not match the plain reject rule, today or after the change. Today the root handler is silent about it. After the change the third rule sends it to the person.

`agency run --agency-only --approve std::read u.agency`:

```json
{
  "std::read": [{ "action": "approve" }],
  "*": [
    { "action": "propagate" },
    { "match": { "from.connection": "*" }, "action": "propagate" }
  ]
}
```

A read matches the person's rule under `std::read` and is approved, as today. A write has no rule of its own, so it falls to the `"*"` list and goes to the person. Today it is approved by the author.

A named policy keeps every decision it makes today. Take `--policy recommended`: each of its rules still matches the interrupts it matched before, because its rules are tried first, under the effect's own name and then ahead of ours under `"*"`. An interrupt that none of its rules match used to get no answer from the root handler. It now goes to the person. `--policy approve-all` has `"*": [{ "action": "approve" }]` (`lib/runtime/builtinPolicies.ts:361`), so it still approves every effect of the program's own code.

### A2. No handler is skipped or left unregistered

The change adds rules to a handler and removes nothing.

- The root policy handler is installed by `installRunPolicyHandler`. It is called on a fresh run (`lib/runtime/node.ts:159`) and again on every resume (`lib/runtime/resumeSetup.ts:236`), because handlers are not saved in a checkpoint. The combined policy arrives on the same `AGENCY_RUN_POLICY` carrier (`lib/cli/childEnv.ts:81-82`) or, for `debug`, the same `invocation.policy`. Both call sites install it with no new code.
- The author's handlers still run. The chain asks every handler, and a rejection from any of them is still final (`lib/runtime/interrupts.ts:472-488`).
- Top-level code runs under the root policy handler too. It is installed before any user code (`docs/dev/cli/test-cli-sandbox.md`, "Top-level code").

### A3. One line when a run rejects because it cannot ask

This is a general rule for every run with a policy. It does not mention `--agency-only`.

**The rule.** When an interrupt reaches the person, and the run has a policy, and the run is not interactive and does not wait, the run rejects the interrupt as it does today. The first time this happens in a run, it also prints one line to stderr. The line names the effect and the two flags that let a person answer.

**The single place.** `resolveCliInterrupts`, in the branch that builds the decider (`lib/runtime/cliInterruptResolution.ts:118-126`). In that branch, when the mode is `"reject"`, every interrupt the decider sees is one nobody could answer:

- A policy rule that rejects does so inside the handler chain (`makeRunPolicyHandler`, line 67), so the interrupt is settled there and never reaches `resolveCliInterrupts`. `--reject '*'` prints nothing.
- A policy rule that approves also settles inside the chain (line 64-66). An approve prints nothing.
- The decider in this branch is built with no policy (line 121-125 and the comment above it), so it cannot approve. With `interactive` false it returns a rejection for every interrupt (`buildDecider`, `lib/runtime/interruptResolution.ts:110-131`).

So the note wraps that decider and prints on its first call. It is not printed in `prompt` mode, in `wait` mode, in a run with no policy (which keeps "was not handled" and exit 1), or in a child process (the `isIpcMode()` return at line 109).

`buildDecider` itself is not changed. `agency remote call`, `agency attach` and `agency serve` also call it (`lib/cli/remote/decision.ts:33`, `lib/cli/attachWatch.ts:140`, `lib/cli/serveAgent.ts:111`), and the two flags in the note belong to `agency run`.

**It goes to stderr**, through `console.error`, so no test that compares stdout changes. I looked for tests that read the stderr of a policy run:

- `lib/cli/runPolicy.spawn.test.ts:207` and `lib/cli/resume.spawn.test.ts:231` match `/was not handled/` on runs with no policy. The note is not printed there.
- `lib/cli/resume.spawn.test.ts` otherwise uses stderr only as the failure message of an exit-code check.
- The agency-js tests that pass policy flags (`run-policy`, `run-policy-nested`, `policy-top-level`, `grep-unanswered-run-policy`, `safebash-judge-run-policy`, `fork-root-policy-in-arm`) do not read stderr.
- `tests/agency-js/test-cli-agency-only/test.js` joins stdout and stderr and checks them with `includes`.
- `lib/runtime/cliInterruptResolution.test.ts` calls `resolveCliInterrupts` directly. Its cases that take the reject branch would print the note into the test output, so the file spies on `console.error` for every case.

### A4. What the person sees

**`agency run --agency-only u.agency`.** The write is rejected, the note is printed once, and the program carries on. This is the real shape of the output, with the note on stderr and the rest on stdout:

```
$ agency run --agency-only u.agency
Running u.js...
---
[agency] Rejected "std::write": it was sent to you, and this run cannot ask you. Add --interactive to be asked, or --wait-for-response to answer with `agency attach`. Later effects are rejected the same way, with no further note.
rejected
$ echo $?
0
$ ls PWNED.txt
ls: PWNED.txt: No such file or directory
```

**The exit code changes for one command line.** Today `agency run --agency-only prog.agency`, with no policy flag and an effect no handler answers, prints "Interrupt … was not handled" and exits 1, because the run has no policy. After this change the run always has a policy under `--agency-only`, so the effect is rejected, the note is printed, and the program carries on and exits with its own code. A script that checks the exit code of such a run sees a different result.

**With `--interactive`.** The existing terminal prompt appears for every effect the person's policy did not decide. An "always" answer is remembered for the rest of the run (`buildDecider`, `lib/runtime/interruptResolution.ts:122-130`).

**With `--wait-for-response`.** The run holds each such interrupt and prints the existing notice that says how to attach.

**In `agency debug`.** The debugger prompts for every interrupt no handler answered (comment at `scripts/agency.ts:531-535`). Under `--agency-only` it also prompts for the ones the author approved.

**In `agency test run`.** See A5.

The help text of `-i, --interactive` says "Prompt on interrupts that surface unhandled (default: reject them)" (`scripts/agency.ts:547`). It is still correct and stays as it is.

### A5. Scripted answers in a test file

The test runner does not go through `resolveCliInterrupts`. It calls the node from a small script (`lib/templates/cli/evaluate.mustache`). An interrupt that reaches the person comes back to that script, and the script answers it from the test case's `interruptHandlers` list in the `.test.json`. A scripted `approve` approves the effect.

Under `--agency-only` that is issue #970 through another file. The untrusted author may have written the `.test.json` too.

The precedent is `test()` in `std::agency`. In a program that sets `sandbox.unansweredChildInterrupts` to `"propagate"`, a scripted `approve` is counted and approves nothing (`_sendsOnChildInterrupts`, `lib/stdlib/agency.ts:172-178`, and the handler in `stdlib/agency.agency:702-754`). "Counted" means the answer is used up and its `expectedMessage` is still checked.

The same rule for the command line is small: one boolean from the test runner to the template, one condition in the template, and one test. So it is in this plan.

Under `agency test run --agency-only`, a scripted `approve` or `resolve` is counted, its `expectedMessage` is checked, and the interrupt is rejected with a message that says why. A scripted `reject` still rejects. To let a tested file perform an effect, the person approves it on the command line with `--approve` or `--policy`. Without `--agency-only`, scripted answers work as they do today.

### A6. Child processes

- **A child started with `run`, `runCode`, `test` or `testFile` from `std::agency`.** The child does not install a root policy (`isIpcMode()` check, `lib/runtime/runPolicyHandler.ts:120`). It sends each interrupt its own handlers did not reject to the parent (`lib/runtime/interrupts.ts:590-606`). The parent's chain answers with its policy, and `mergeChainOutcomes` puts propagate ahead of the child's approval (`lib/runtime/interrupts.ts:539-547`). So a child's `with approve` does not count either. No code changes.
- **Top-level code of such a child.** It cannot pause. The existing refusal applies: the raise is rejected with the message from `topLevelOfChildRefusal` (`lib/runtime/interrupts.ts:634-643`).
- **A process started with `spawn`.** It is a separate program with its own policy (`docs/dev/runtime/spawn.md`, first paragraph). `_spawn` starts it with `agency run --wait-for-response --policy <file>` and does not pass `--agency-only` (`lib/stdlib/spawn.ts:149-168`). The `std::spawn` interrupt itself goes to the person, and its data shows the file and the policy. This plan does not change `spawn`. It is listed under risks.

## A. Steps

### Step A1: the rules in `resolveRunPolicy`

File: `lib/cli/runPolicy.ts`.

1. Add `agencyOnly?: boolean` to `RunPolicyFlags`, with this comment: "`--agency-only`: the program is not trusted, so anything the person's policy does not decide goes to the person."
2. Add the base policy as a function, so each call gets a fresh object:

```ts
/** The rules `--agency-only` puts after the person's own: an interrupt no
 *  rule of theirs decided goes to them, so an approval in the program's own
 *  code settles nothing. The second rule covers interrupts another agent
 *  sent back, which a rule with no `from.` key never matches. */
function undecidedGoesToThePerson(): Policy {
  return {
    "*": [
      { action: "propagate" },
      { match: { "from.connection": "*" }, action: "propagate" },
    ],
  };
}
```

3. Change `resolveRunPolicy`. `layerPolicy` is imported from `@/runtime/policyFlags.js`, beside `policyOverlayFromFlags`.

```ts
export function resolveRunPolicy(flags: RunPolicyFlags): ResolvedRunPolicy | null {
  const hasAny =
    !!flags.policy ||
    !!flags.approve ||
    !!flags.reject ||
    !!flags.interactive ||
    !!flags.waitForResponse ||
    !!flags.agencyOnly;
  if (!hasAny) {
    return null;
  }

  const fromFlags = policyOverlayFromFlags(
    flags.approve,
    flags.reject,
    loadBase(flags.policy, flags.cwd, flags.home),
  );
  const policy = flags.agencyOnly
    ? layerPolicy({ top: fromFlags, base: undecidedGoesToThePerson() })
    : fromFlags;

  return {
    policy,
    policyJson: JSON.stringify(policy),
    interactive: !!flags.interactive,
    waitForResponse: !!flags.waitForResponse,
  };
}
```

`ResolvedRunPolicy` does not change.

### Step A2: pass the flag from the four commands

1. `scripts/agency.ts`, `runSettings` (line 388): add `agencyOnly: options.agencyOnly` to the `resolveRunPolicy` call. This covers `run` and `resume`.
2. `scripts/agency.ts`, the `test run` action (line 1801): add `agencyOnly: opts.agencyOnly`.
3. `lib/cli/debugFlags.ts`, `invocationFromRunFlags` (line 91): add `agencyOnly: flags.agencyOnly`. `DebugRunFlags` already has the field (line 18).

### Step A3: the one-line note

File: `lib/runtime/cliInterruptResolution.ts`.

```ts
/** What a run prints the first time it rejects an interrupt that was sent
 *  to the person, because it cannot ask anyone. */
function nobodyToAskNote(effect: string): string {
  return (
    `[agency] Rejected "${effect}": it was sent to you, and this run cannot ask you. ` +
    `Add --interactive to be asked, or --wait-for-response to answer with \`agency attach\`. ` +
    `Later effects are rejected the same way, with no further note.`
  );
}

/** `decide`, printing the note on its first call. For a run with a policy
 *  that neither prompts nor waits, where every interrupt that reaches the
 *  decider is rejected because nobody can answer it. */
function notingTheFirst(decide: DecideFn): DecideFn {
  let noted = false;
  return async (interrupt) => {
    if (!noted) {
      noted = true;
      console.error(nobodyToAskNote(interrupt.effect));
    }
    return decide(interrupt);
  };
}
```

In `resolveCliInterrupts`, replace the last line with:

```ts
const cannotAsk = mode === "reject";
return resolveInterrupts(result, respond, cannotAsk ? notingTheFirst(decide) : decide);
```

Import the `DecideFn` type from `./interruptResolution.js`. Update the doc comment on `resolveCliInterrupts` with one sentence about the note.

### Step A4: scripted approvals do not count under `--agency-only`

1. `lib/templates/cli/evaluate.mustache`. Add a boolean input, `ignoreScriptedApprovals`. The template uses sections for booleans. Put this line at the top of `runEvaluation`, outside the `hasInterruptHandlers` section. Inside that section both halves of the line render empty and the constant comes out `false`.

```
  const ignoreScriptedApprovals = {{#ignoreScriptedApprovals}}true{{/ignoreScriptedApprovals}}{{^ignoreScriptedApprovals}}false{{/ignoreScriptedApprovals}};
```

   Then, where the response is built:

```js
const SCRIPTED_APPROVAL_REFUSED =
  "A scripted approval in a test file does not count under --agency-only. " +
  "Approve the effect with --approve or --policy.";

// inside the loop, after the expectedMessage check:
const approves = handler.action === "approve" || handler.action === "resolve";
if (approves && ignoreScriptedApprovals) {
  responses.push(reject(SCRIPTED_APPROVAL_REFUSED));
} else if (handler.action === "approve") {
  responses.push(approve(handler.value));
} else if (handler.action === "reject") {
  responses.push(reject(handler.value));
} else if (handler.action === "resolve") {
  responses.push(approve(handler.resolvedValue));
} else {
  throw new Error("Unknown interrupt action: " + handler.action);
}
```

   Run `pnpm run templates` to regenerate `lib/templates/cli/evaluate.ts`. Do not edit the generated file by hand.

2. `lib/cli/util.ts`. Add `ignoreScriptedApprovals?: boolean` to the argument types of `executeNodeAsync` and `runAgencyNode` (near lines 164 and 229), and pass it to `renderEvaluate` at line 309. The second `renderEvaluate` call, at line 454, passes `false`.

3. `lib/cli/test.ts`, the `executeNodeAsync` call (line 556): add `ignoreScriptedApprovals: options.agencyOnly ?? false`.

### Step A5: help texts and docs

Help texts, in `scripts/agency.ts`:

- `addAgencyOnlyOption` (line 675). New text: "Treat the program as untrusted: refuse anything in its imports that is not Agency source (TypeScript/JavaScript, Node built-ins, pkg:: packages, splices, symlinks), so every effect it can perform is an interrupt, and send you every effect your policy does not decide. Add --interactive to be asked."
- `test run`'s `--agency-only` (line 1746). New text: "Treat each tested file as untrusted: anything in its imports that is not Agency source is refused and the file fails, and an approval in the tested code or in the test file does not count. Approve effects with --approve or --policy."

Dev docs. Each states the mechanism and the rule, with no history.

- `docs/dev/cli/test-cli-sandbox.md`: the rule for `--agency-only` and the two appended rules, the exit code of a run with nobody to ask, the scripted-approval rule for `test run`, and the one-line note. Rewrite "Why the two flags together are the safety argument" to match.
- `docs/dev/security/roadmap.md`: section B3 (lines 219-226) and its table row (line 448) become "fixed", with the limits from the risks section named. F3 stays open.
- `docs/dev/agents/approval-policies.md`, "Where policies come from": one bullet for the rules `--agency-only` appends, and one sentence for the note.

`docs/site` is not edited by hand. One sentence there will be out of date and is for the owner: `docs/site/guide/policies.md`, under "The `--interactive` flag", says an unanswered interrupt causes a crash.

### Step A6: tests

1. **`lib/cli/runPolicy.test.ts`** (unit). New cases:
   - `{ agencyOnly: true }` returns the two-rule policy.
   - `{ agencyOnly: true, reject: "*" }` returns `"*": [reject, propagate, propagate-from]` in that order.
   - `{ agencyOnly: true, approve: "std::read" }` returns the `std::read` approve rule and the two rules under `"*"`.
   - For `{ agencyOnly: true, policy: "recommended" }`: every effect key of the built-in `recommended` policy other than `"*"` has the same rules as without `agencyOnly`, and the `"*"` list is the built-in's own list followed by the two rules.
   - `checkPolicyExplicit` on the `--reject '*'` result returns `reject` for an own-code interrupt, and `propagate` for one with `from: { connection: "c1", address: "http://x", groups: [] }`. On the `--approve std::read` result it returns `approve` for `std::read` and `propagate` for `std::write`.
   - `{ agencyOnly: false }` still returns `null`, and `{ approve: "std::read" }` has no `"*"` key.

   What makes these fail: putting the two rules ahead of the person's, dropping the second rule, or adding them without `--agency-only`.

2. **`lib/runtime/cliInterruptResolution.test.ts`** (unit). The describe block gets a `beforeEach` that spies on `console.error` with an empty implementation, and an `afterEach` that restores it. That keeps the note out of the output of the existing reject-branch cases. A helper returns the calls whose text contains `this run cannot ask you`, which is the note's own text. Three new cases, using the file's `withEnv` helper and `withInterrupts` builder:
   - With `AGENCY_RUN_POLICY` set and no interactive or wait carrier, two surfaced interrupts give exactly one note, and it names the first effect and both flags.
   - With the interactive carrier and a scripted prompt, there is no note.
   - With no `AGENCY_RUN_POLICY`, there is no note. `reportUnhandledInterrupts` also calls `console.error` on this path, which is why the helper looks for the note's text.

3. **`tests/agency-js/test-cli-agency-only/`** (agency-js, no LLM). It already has `writes.agency`, which does `write("y.txt", "hi") with approve`, and a control run that writes the file. Change the `agency` helper so it also returns `stderr` by itself. Add to `test.js` and `fixture.json`:
   - `writeDefault`: `agency run --agency-only writes.agency`. Expect exit code 0, `y.txt` not written, and the note in stderr. This is the issue's reproduction. On main the file is written.
   - `writeApproveOther`: `agency run --agency-only --approve std::read writes.agency`. Expect `y.txt` not written. On main it is written.
   - `writeApproved`: `agency run --agency-only --approve std::write writes.agency`. Expect exit code 0, the file written, and no note. It shows the person's own approve rule still decides.
   - `writeRestricted` (existing, `--reject '*'`): add `noted: false`. A policy rule rejected the write, so the note is not printed.
   - `noteOnce`: a new `writes-twice.agency` with two writes, each `with approve`, run with `--agency-only`. Expect neither file written and the note exactly once in stderr, and not in stdout.
   - `testDefault`: a new `writes.test.json` with one case that expects `"written"` and has no scripted answers, run with `agency test run --agency-only writes.test.json`. Expect exit code 1 and the file not written.
   - `testScriptedApprove`: a new `writes-scripted.test.json` whose case has `"interruptHandlers": [{ "action": "approve" }]`, run with `agency test run --agency-only`. Expect the file not written and exit code 1. Run it once more without `--agency-only` as the control: the file is written and the case passes.

   Each run deletes its output file before and after, as the existing ones do. The files are written in the test's own folder, so a regression writes one or two small files there and nothing else.

   The existing `boundGood` case runs `--agency-only` with no policy and expects exit 0. It only calls `print`, which raises nothing, so it should stay green. If it turns red, that is a finding to report. Do not regenerate the fixture to hide it.

4. **`--interactive` with no terminal.** `lib/cli/runPolicy.spawn.test.ts` spawns `agency run … writer.agency` through its `runCli` helper, which has no standard input. Add one case that writes the file's existing `HANDLED_FIXTURE` (a write inside `handle { … } with approve`) and runs `--agency-only --interactive`. With no terminal, `terminalPrompt` rejects without asking (`lib/runtime/interruptPrompts.ts:81-84`). Expect exit code 0, `WRITE_REJECTED` on stdout, no `policy-spawn-out.txt`, and no note on stderr. On main the program's own approval writes the file and prints `WRITE_OK`, so the case is red there.

---

# Part B: `sandbox.trustedModules` paths (#1367)

## B. Background

### What a trusted module is

A host project can name folders of `.agency` modules it vouches for:

```json
{
  "sandbox": {
    "trustedModules": [{ "source": "src/agent", "compiled": "dist/agent" }]
  }
}
```

A workflow may then call tools from `src/agent` even when they import TypeScript, and the workflow's child process loads the host's compiled files from `dist/agent`. So this list decides which host code sandboxed work can reach. `docs/dev/runtime/trusted-modules.md` has the full description.

### What happens today

The builder bakes the entries exactly as written (`lib/backends/typescriptBuilder.ts:4769-4777`):

```js
const __globalCtx = new RuntimeContext({
  ...
  trustedModules: [{ source: "src/agent", compiled: "dist/agent" }],
});
```

At run time, `effectiveTrustedModules` resolves them against the working directory (`lib/compiler/trustedModules.ts:111`):

```ts
const resolved = resolveTrustedModules(ctx.trustedModules, ctx.host.system.cwd());
```

With the config above in `/home/bmo/proj/agency.json`:

| How the process starts | Folder that is trusted |
|---|---|
| `cd /home/bmo/proj && node dist/main.js` | `/home/bmo/proj/src/agent`, as intended |
| `cd / && node /home/bmo/proj/dist/main.js` | `/src/agent`, which does not exist, so every trusted tool fails |
| `cd /somewhere/else && node /home/bmo/proj/dist/main.js`, where `/somewhere/else/src/agent` exists | `/somewhere/else/src/agent` |

The third row is the security problem.

### The constraint: one user's absolute paths are written nowhere

PR #1572 (commit ff89e1279) removed the build machine's absolute paths from compiled code. This fix must not put any back, in compiled output or in any other file the build writes. So baking `/home/bmo/proj/src/agent` is ruled out, and so is storing that path in the loaded config.

The second half matters because a loaded config is written to disk. The build manifest stores `JSON.stringify(config)` as each entry's `configKey`, unhashed (`deriveConfigKey`, `lib/compiler/buildManifest.ts:176-178`, written by `lib/compiler/manifestTracker.ts:147`). The manifest is `.agency-build/manifest.json` in the project root (`buildManifest.ts:89-128`). The section "Where a loaded config is written" below lists every such place.

### The convention this fix copies

Compiled modules already record one path relative to themselves: their own source file. The builder writes the path from the compiled file to the `.agency` file, and the module joins it to its own folder when it loads (`sourceFileCode`, `lib/backends/typescriptBuilder.ts:4849-4862`, and `lib/templates/backends/typescriptGenerator/imports.mustache:46-47`):

```js
const __dirname = __host.system.moduleDir(import.meta.url);
const __sourceFile = path.join(__dirname, "notes.agency");
```

`docs/dev/language/agency-function.md` (the "Source file" bullet) gives the two reasons: a built project still finds its files after it moves, and compiled output holds no folder names from the build machine. Trusted modules get the same treatment.

## B. Design

After the fix, the compiled file for `/home/bmo/proj/main.agency`, written to `/home/bmo/proj/dist/main.js`, holds:

```js
const __dirname = __host.system.moduleDir(import.meta.url);
...
const __globalCtx = new RuntimeContext({
  ...
  trustedModules: [
    { source: path.join(__dirname, "../src/agent"), compiled: path.join(__dirname, "agent") },
  ],
});
```

When the module loads, `ctx.trustedModules` holds absolute paths worked out from where the compiled file is. The working directory is not read. The three rows of the table above all trust `/home/bmo/proj/src/agent`.

### B1. The config folder travels beside the config

To write the path from the compiled file to `src/agent`, the builder needs to know which folder `src/agent` is relative to. That folder is the config folder: the folder of the config file the command loaded.

The command line loads config from the working directory's `agency.json`, or from the `-c` file, with no walk up (`getConfigTarget`, `scripts/agency.ts:326-328`, and `targetPaths`, `lib/config/target.ts:42-47`). So the folder cannot be found again from a source file. Two ordinary layouts show why. A folder below the project with its own `agency.json` would be read against that inner folder. A module imported from outside the project has no `agency.json` above it at all.

The folder is passed as a compile option, `configDir`, next to the config. It is never stored in the `AgencyConfig` object, because that object is written to the build manifest (see "Where a loaded config is written"). The config stays exactly as written in `agency.json`.

The rule for a call site that passes no folder:

- When the config has no `sandbox.trustedModules`, the compile is the same as today.
- When the config has the list, the compile is refused with one line and exit code 1. It does not guess a folder.

So only the commands that load a config and build a host program need to pass the folder. The table below lists every compile call site.

| Call site | Passes `configDir`? | Why |
|---|---|---|
| `agency compile` and `--watch` (`scripts/agency.ts`, `lib/cli/watch.ts`) | Yes, the config folder | Builds a host program. |
| `agency run`, `agency resume` (`run` in `lib/cli/commands.ts`) | Yes | Builds and runs a host program. |
| `agency debug` (`lib/cli/debug.ts`) | Yes | The same. |
| `agency test run` (`precompileTestSources`, `lib/cli/precompile.ts`) | Yes, per group | A fixture's `agency.json` is merged over the command's config. The `sandbox` block comes from the fixture's file when that file has one, and from the command's config otherwise, so the folder follows the same choice (`fixtureConfigDir`). |
| `agency test js` (`runTsTestDir`, `lib/cli/test.ts`) | Yes, the same choice | `tests/agency-js/trusted-modules` sets the list in its fixture's `agency.json`. |
| `agency serve` (`lib/cli/serve.ts`, `lib/cli/serveAgent.ts`) | Yes, the working directory | Both call `loadConfig()` with no target, which reads the working directory. |
| `agency pack` (`lib/cli/pack.ts`) | Yes | It compiles a host program with the command's config, and a project with the list packs today. |
| `agency workflow` (`runDriver`, `lib/cli/workflow/runDriver.ts`, through `runAgencyNode`) | Yes | The driver it compiles is the root program that reads the list. Its own two calls to `resolveTrustedModules` use the config folder too. |
| `agency agent -c` (`stageConfiguredAgent`) | Yes, the folder of the `-c` file | It loads that file itself, so the folder is at hand. |
| `--agency-only` compiles, `run` and `runCode` in `std::agency`, the deploy check (`compileSource`) | No | The in-memory compile has no output file and bakes no list. See the next section. |
| Coverage report (`lib/cli/coverage.ts:76`), eval agent seed (`lib/eval/run/seed.ts:154`), `executeNode` (`lib/cli/util.ts`), the judge (`compile({}, …)`), the bundled agent's fallback compile (`lib/cli/runBundledAgent.ts:272`), splice generators (`lib/compiler/splice/runGenerator.ts:261`), `agentTestHelpers` | No | With no list in the config they compile as before. With a list they are refused with the message below. None of them can silently trust a wrong folder. |

The refusal is printed by `BuildSession.compileEntry` before anything is generated, the way the neighbouring failure at `lib/compiler/buildSession.ts:534-539` is printed: one line on stderr, then `process.exit(1)`. I ran it. A compile with the list and no folder prints this and exits 1, with no stack trace:

```
Error: the config sets sandbox.trustedModules, and this command cannot compile such a program: it does not tell the compiler which folder the config was loaded from, and the setting's paths are relative to that folder. Use `agency compile`, `agency run`, `agency test`, `agency debug`, `agency serve`, `agency pack` or `agency workflow`.
```

The build manifest decides whether a compiled file can be reused, and it cannot see an option. Two compiles with the same config and different folders would bake different paths. So when the config has the list, the manifest's config key also holds the folder, written as a path from the manifest's own folder. For every other config the key is unchanged.

### B2. The builder bakes the path from the compiled file

The builder knows the compiled file as `this.outputFile` (`lib/backends/typescriptBuilder.ts:390`, set at line 466) and gets the config folder as a new constructor argument. For each entry it writes `path.join(__dirname, "<path from the compiled file's folder to the entry>")`, the same expression `sourceFileCode` builds. `__dirname` is declared in the template two lines above the place where the `RuntimeContext` code is pasted (`imports.mustache:46-49`), so it exists when the expression runs.

### Does the builder know the output path on every compile path?

| Compile path | Output path known? | Evidence | What it does with `trustedModules` |
|---|---|---|---|
| `agency compile`, `agency run`, `agency test`, `agency serve`, `agency debug`, without `--agency-only` | Yes | All go through `BuildSession.compileEntry`, which passes `absoluteOutputFile` to `generateTypeScript` (`lib/compiler/buildSession.ts:542-550`). `serve` calls `compile(loadConfig(), file, …)` (`lib/cli/serve.ts:42`, `lib/cli/serveAgent.ts:101`). | Bakes the relative form. |
| Modules an entry imports | Yes | `compileEntry` calls itself for each import (`buildSession.ts:516`), and each gets its own output path. | Each module bakes paths from its own compiled file. |
| `agency pack` | Partly | `pack` compiles the entry to `<name>.__pack__.js` beside the source (`lib/cli/pack.ts:115-116`), then esbuild bundles everything into the `-o` file. In the bundle, `import.meta.url` is the bundle's location. | The baked paths are right when the bundle sits in the same folder as the entry's source. No code change. One sentence in the dev doc. |
| `agency run`, `agency test` and `agency debug` with `--agency-only` | No | They go through `compileAgencyOnly`, which calls the in-memory compile and writes the result itself (`lib/compiler/compileSandboxed.ts:54-69`). It passes no `sandbox` block. | Bakes none, before and after. A program run with `--agency-only` trusts no folders. |
| `compileSource`, the in-memory compile | No | It passes `undefined` as the output file, with the comment "No output file: this code is loaded from wherever the subprocess writes it" (`lib/compiler/compile.ts:261-279`). | Today it bakes the entries as written if its config has any. After the fix it bakes none. |

The last row has no absolute fallback. `compileSource` has two callers:

1. `compileValidatedClosure` (`lib/compiler/compileValidatedClosure.ts:110` and `:123`), which compiles the code a child process runs. It builds its own options and passes no `sandbox` block, so nothing is baked today either. A child also never reads its baked list: at depth above zero, `effectiveTrustedModules` returns the list the parent sent (`lib/compiler/trustedModules.ts:105-107`).
2. `validateBundleCompiles` (`lib/cli/deploy/bundle.ts:115-120`), a check before a deploy. It passes the user's config, and it throws the compiled code away.

So no program that runs today gets a trusted list from an in-memory compile. A program compiled that way trusts no folders. `sourceFileCode` records `null` in the same case.

### B3. The runtime stops reading the working directory

`effectiveTrustedModules` at the root no longer calls `ctx.host.system.cwd()`. The entries it gets are absolute. It refuses an entry that is not absolute, with an error that says to compile the program again. Such an entry comes from a compiled file an older Agency wrote, which baked `"src/agent"` as written. Resolving it against the working directory would keep the bug alive for old builds.

The checks in `resolveDirectory` stay as they are (`lib/compiler/trustedModules.ts:54-85`): a missing source folder is an error, a missing compiled folder is a project not built yet, and a folder reached through a symlink is refused.

### Old compiled files after an upgrade

The incremental build does not reuse a compiled file an older compiler wrote. Each manifest entry stores a `compilerStamp`, a content hash of the compiled compiler modules that the compile path imports (`lib/compiler/buildManifest.ts:38-45`, computed at `lib/compiler/manifestTracker.ts:94`). `isEntryFresh` returns false when the stored stamp differs from the running compiler's (`buildManifest.ts:365-367`). This PR changes `typescriptBuilder.ts`, which is in that path, so after the upgrade every entry is stale and `agency run`, `agency test` and `agency compile` compile again. The manifest version does not need a bump.

The "compile it again" error can still reach a person who loads compiled files the build does not manage: a host that runs `node dist/main.js` from an old build, `agency debug --dist-dir`, or a `distDir` in the config (`lib/cli/util.ts:283-284`). For them the message is the right instruction.

### How child processes get the list

Unchanged. `_runFor` puts `trustedModulesForChild(ctx, compiled)` on the instruction it sends the child (`lib/runtime/ipc.ts:1616-1626` and `:1656-1658`). That function calls `effectiveTrustedModules(ctx)` in the parent, so the child receives absolute real paths over the IPC channel, and the bootstrap stores them before the child's script loads (`lib/runtime/subprocess-bootstrap.ts:199`). The child never resolves anything.

### Where a loaded config is written

Because the config is left as written, none of these gains a path. The list records what each one holds, so the next person to change the loader knows what a loaded config touches.

| Place | Is `trustedModules` in it? | Where the bytes go |
|---|---|---|
| Build manifest `configKey` | Yes, the whole config, unhashed (`buildManifest.ts:176-178`, `manifestTracker.ts:147`). With the list, also the config folder as a path from the manifest's folder. | `<project root>/.agency-build/manifest.json`. This repo ignores the folder (`.gitignore:19`). Nothing in Agency writes a `.gitignore` for a user's project, so a user can commit it. It is not in the package's `files` list. |
| Doc ledger render key | Yes, inside a SHA-256 hash (`lib/cli/docLedger.ts:183-187`) | The `agency doc` cache. Only the hash is stored. |
| Cross-config conflict check | Yes, compared in memory (`lib/compiler/buildSession.ts:610-632`) | Nowhere. |
| Compiled output | Yes, as written today, as paths from the compiled file after this PR | The `.js` files, which are published and deployed. |
| `AGENCY_CONFIG_OVERRIDES` from `agency run` | No. It carries the inherited overrides, the capture log file, and the code identity (`lib/cli/commands.ts:357-363` and `:417-427`) | The child's environment. |
| `parentConfigOverrides` to a `run()` child | No. It copies a fixed list of fields, and `sandbox` is not one (`lib/runtime/ipc.ts:1822-1855`) | The child's environment. |
| The trusted list sent to a `run()` child | Yes, as absolute real paths (`lib/runtime/ipc.ts:1616-1626`) | The IPC channel to a child on the same machine. In memory. |
| `agency config show` | Yes, as loaded (`scripts/agency.ts:2625-2632`) | The terminal. |
| `agency deploy` | The config is used for the target, the parse and the compile check (`lib/cli/deploy/deploy.ts:34-47`). The bundle is the `.agency` files (`lib/cli/deploy/bundle.ts:100-103`). | The hosted server gets source files. |
| Statelog events | No. A search of the statelog client and the runtime log code for `trustedModules` and `sandbox` finds nothing. | |

### Checkpoint code fingerprints

A checkpoint stores a hash of the generated code of each module it is paused inside, and a resume is refused when the hash differs (`docs/dev/runtime/checkpoint-code-fingerprints.md`, "How it works"). The hash covers the whole printed module, and the `RuntimeContext` arguments are part of it.

- A project with no `sandbox.trustedModules` compiles to the same bytes as before. The builder emits the field only when the list is not empty (`typescriptBuilder.ts:4771`), and this plan keeps that condition.
- A project that sets `sandbox.trustedModules` gets different bytes in every module, because every module carries the `RuntimeContext` arguments. A checkpoint saved by such a project before the upgrade will not resume after it. The fingerprint doc already lists this as a limit of any upgrade. The PR description says it in one sentence.
- The new bytes do not depend on the machine. The baked path depends only on where the output folder is relative to the trusted folders.

## B. Steps

### Step B1: pass the config folder, and bake the path from the compiled file

1. `lib/config/target.ts`: add `configFolder(target)`, which returns the absolute folder of a target's config file: `path.dirname` of a file target's path, or a project target's `dir`.

2. `lib/compiler/trustedModules.ts`: add `trustedModulesRefusal(config, configDir)`. It returns the message above when the config has a list and `configDir` is undefined, and null otherwise.

3. `lib/compiler/buildSession.ts`:
   - Add `configDir?: string` to `CompileOptions` and to `CompileGroup`.
   - In `compileEntry`, before the directory check, print the refusal and exit 1 when `trustedModulesRefusal` returns one.
   - Pass `options.configDir` to `generateTypeScript`, and `group.configDir` to `compileManyImpl` in `compileGroups`.
   - Pass `options.configDir` to `createManifestTracker`.

4. `lib/compiler/manifestTracker.ts`: `createManifestTracker` takes `configDir` and builds the key with a new `manifestConfigKey`. That function returns `deriveConfigKey(config)`, with `path.relative(manifestDir, configDir)` on a second line when the config has a list and a folder was given.

5. `lib/backends/typescriptGenerator.ts` and `lib/backends/typescriptBuilder.ts`: `generateTypeScript` and the builder's constructor each take `configDir` as a last, optional argument. In the builder, add a helper beside `sourceFileCode`, and make `sourceFileCode` use it, so the join expression is built in one place:

```ts
/** Code for the absolute path of `target` when the module loads: the
 *  path from the compiled file's folder to `target`, joined to
 *  `__dirname`. join, not resolve: in a browser __dirname is a URL, and
 *  the portable path module's resolve then reads process.cwd(), which
 *  throws. */
private fromModuleDir(outputFile: string, target: string): TsNode {
  const fromOutput = path.relative(path.dirname(outputFile), target);
  return $.id("path").prop("join").call([ts.id("__dirname"), ts.str(fromOutput)]).done();
}

/** The `sandbox.trustedModules` entries as code, or null when there is
 *  nothing to bake. Each path is written from this compiled file, so the
 *  folders a program trusts do not depend on where its process starts,
 *  and the output holds no folder names from the build machine. With no
 *  output file the code loads from somewhere this compile does not know,
 *  so it bakes none and the program trusts no folders. BuildSession
 *  refuses a list with no config folder before the builder runs. */
private trustedModulesCode(): TsNode | null {
  const entries = this.agencyConfig.sandbox?.trustedModules ?? [];
  const outputFile = this.outputFile;
  const configDir = this.configDir;
  if (entries.length === 0 || outputFile === undefined || configDir === undefined) {
    return null;
  }
  const fromHere = (written: string): TsNode =>
    this.fromModuleDir(outputFile, path.resolve(configDir, written));
  return ts.arr(
    entries.map((entry) =>
      ts.obj({ source: fromHere(entry.source), compiled: fromHere(entry.compiled) }),
    ),
  );
}
```

   Where lines 4769-4777 are today:

```ts
const trustedModules = this.trustedModulesCode();
if (trustedModules !== null) {
  runtimeCtxArgs.trustedModules = trustedModules;
}
```

6. The call sites in the table under B1. `scripts/agency.ts` gets a `getConfigDir()` beside `getConfig()`, which returns `configFolder(getConfigTarget())`. `lib/cli/commands.ts` gets `fixtureConfigDir(baseConfigDir, dir)` beside `mergeFixtureConfig`.

7. Update the comment on `trustedModules` in `SandboxConfig` (`lib/config/config.ts:572-577`), which says relative paths resolve against the working directory.

### Step B2: the runtime

File: `lib/compiler/trustedModules.ts`.

1. Split the loop out of `resolveTrustedModules` so absolute entries can be checked with no base folder:

```ts
/** Check each entry, whose paths are absolute, and return them as real paths. */
function checkedTrustedModules(entries: TrustedModules[]): ResolvedTrustedModules {
  const resolved: TrustedModules[] = [];
  for (const entry of entries) {
    const source = resolveDirectory(entry.source, entry, "source");
    if (!source.ok) {
      return source;
    }
    const compiled = resolveDirectory(entry.compiled, entry, "compiled");
    if (!compiled.ok) {
      return compiled;
    }
    resolved.push({ source: source.value, compiled: compiled.value });
  }
  return { ok: true, value: resolved };
}
```

   `resolveDirectory` takes the absolute path instead of `(written, realBase)`. `resolveTrustedModules(entries, baseDir)` keeps its signature for the `agency workflow` commands (`lib/cli/workflow/commands.ts:85` and `:245`): it finds the real base folder as today, maps each entry through `path.resolve(realBase, …)`, and calls `checkedTrustedModules`.

2. Change the root branch of `effectiveTrustedModules`:

```ts
const relative = ctx.trustedModules.find(
  (entry) => !path.isAbsolute(entry.source) || !path.isAbsolute(entry.compiled),
);
if (relative !== undefined) {
  throw new Error(
    `trusted modules entry { source: '${relative.source}', compiled: '${relative.compiled}' } ` +
      `is not an absolute path. This program was compiled by an older Agency, which ` +
      `resolved the entry against the working directory. Compile it again.`,
  );
}
const resolved = checkedTrustedModules(ctx.trustedModules);
```

3. Update the doc comment on `effectiveTrustedModules` (lines 99-103), the one on the `TrustedModules` type (lines 19-21), and the one on `trustedModules` in `lib/runtime/state/context.ts:304-308`: at the root, the list is the baked one, whose paths the compiled module worked out from its own location.

`_toolRefs` already turns a throw from `effectiveTrustedModules` into a workflow problem (`lib/stdlib/workflow/index.ts:73-82`), so the new error reaches the person as a readable message.

### Step B3: docs

- `docs/dev/runtime/trusted-modules.md`: rewrite the paragraph under "The config" that says both paths are relative to the working directory. State the rule, show the baked line, say how the config folder reaches the builder and which commands pass it, and say that an in-memory compile bakes none, naming `--agency-only` as the common case. Fix the two bullets under "Nothing takes a list as an argument" that say "resolved against the working directory". Under "What it does not cover", add one sentence: a file made by `agency pack` finds the folders from the bundle's location, which is right only when the bundle sits beside the entry's source.
- `docs/dev/security/trusted-modules.md`: add a short decision, "The list does not depend on the working directory", with the reason.
- `docs/misc/config.md`, lines 63-72: the `trustedModules` entry tells the reader to start the program from the project directory, because paths are relative to the working directory. Replace that with the new rule. `docs/dev/runtime/config.md` does not mention the setting.

### Step B4: tests

1. **`lib/backends/providerModules.codegen.test.ts`**, the `sandbox.trustedModules codegen` block. Its `generate` helper builds a `TypeScriptBuilder` with no output file, so the existing case "bakes the trusted modules … as written" is replaced. The helper gets an optional third argument, `{ outputFile, configDir }`, passed to the constructor. Cases, all with the config `{ source: "src/agent", compiled: "dist/agent" }`:
   - Output file `/p/dist/main.js`, config folder `/p`: the output contains `source: path.join(__dirname, "../src/agent")` and `compiled: path.join(__dirname, "agent")`.
   - Output file `/p/examples/demo/main.js`, config folder `/p`: the output contains `source: path.join(__dirname, "../../src/agent")`. This is the nested-folder layout: the entries are read against the config folder, whatever folder the file is in.
   - No output file: the output does not contain `trustedModules`.

   The existing case "omits trustedModules when not configured" stays. It guards the fingerprint claim.

2. **The compiled text holds no build-machine path.** A new `lib/compiler/trustedModules.build.test.ts`. Make a project in `.agency-tmp/trusted-relative/` under the package root, the way `lib/runtime/staticInit.crossModule.test.ts` does: `agency.json` with the entry above, `src/agent/tools.agency`, `main.agency` that imports the tool, and `examples/demo/demo.agency` beside an `agency.json` of its own. Load the config with `readConfig(projectTarget(projectDir))` and compile with `compile(config, file, undefined, { configDir: projectDir })`. Assert:
   - `main.js` contains `source: path.join(__dirname, "src/agent")` and `compiled: path.join(__dirname, "dist/agent")`.
   - `examples/demo/demo.js` contains `source: path.join(__dirname, "../../src/agent")`, so the nested `agency.json` did not move the entry.
   - Neither compiled text contains the value of `projectDir`, nor the value of the package root, which is what `process.cwd()` returns under vitest.
   - The loaded config's entry is still `{ source: "src/agent", compiled: "dist/agent" }`.

   Delete the folder with `safeDeleteDirectoryWithin(packageRoot, projectDir)`.

3. **Unit tests for the new pieces.**
   - `lib/compiler/trustedModules.test.ts`: `trustedModulesRefusal` returns a message for a list with no folder, and null for a list with a folder, for no `sandbox` block, and for an empty list.
   - `lib/stdlib/agency.compile.test.ts` already tests `effectiveTrustedModules` with a real `RuntimeContext`. Its case "at the root, resolves the config list against the working directory" asserts the behaviour this PR removes, so it changes to absolute entries. Add a case: a relative entry whose folder exists under the working directory throws the "Compile it again" error.
   - `lib/compiler/manifestTracker.test.ts`: with a list in the config, an entry recorded under one folder is fresh for the same folder and stale for another, and the manifest file does not contain the absolute folder.
   - `lib/config/target.test.ts`: `configFolder` for a project target and for a file target.

4. **`tests/agency-js/trusted-modules-cwd/`** (agency-js, no LLM). This is the end-to-end test of the issue.

   Layout:

   ```
   agency.json                 trusts { "source": "tools", "compiled": "dist/tools" }
   agent.agency
   tools/tools.agency          the real tool, imports ./helper.js
   tools/helper.js
   elsewhere/tools/tools.agency   the look-alike, imports ./helper.js
   elsewhere/tools/helper.js
   runner.mjs
   test.js
   fixture.json
   ```

   `agent.agency`, modelled on `tests/agency-js/trusted-modules/agent.agency`:

   ```ts
   import { runWorkflow, Workflow } from "std::workflow"
   import { Json } from "std::validation"
   import { shoutReal } from "./tools/tools.agency"
   import { shoutLookalike } from "./elsewhere/tools/tools.agency"

   def oneStep(module: string, tool: string): Workflow {
     return {
       format: 1,
       name: "shout",
       description: "Shout the text.",
       inputs: "{ text: string }",
       steps: [{ id: "loud", kind: "tool", module: module, tool: tool, args: { text: { "$ref": "inputs.text" } } }],
       result: { "$ref": "steps.loud" }
     }
   }

   def outcome(result: Result<Json>): Json {
     if (result is failure) {
       return { ok: false, error: result.error }
     }
     return { ok: true, value: result.value }
   }

   export node realTool(dir: string): Json {
     handle {
       return outcome(runWorkflow(oneStep("./tools/tools.agency", "shoutReal"), { text: "hi" }, [shoutReal], dir))
     } with approve
   }

   export node lookalikeTool(dir: string): Json {
     handle {
       return outcome(runWorkflow(oneStep("./elsewhere/tools/tools.agency", "shoutLookalike"), { text: "hi" }, [shoutLookalike], dir))
     } with approve
   }
   ```

   The nodes take the project folder as `dir`, because `runWorkflow`'s own `dir` defaults to the working directory (`stdlib/workflow.agency:423-431`) and this test changes it. The executor should confirm the snippet parses with `pnpm run ast`, and that a `return` inside `handle` works here as it does in the existing test's `runApproving`.

   `test.js` copies `tools/*.js` to `dist/tools/` and `elsewhere/tools/*.js` to `elsewhere/dist/tools/`. It then starts `node runner.mjs` twice with `spawnSync`: once with the test folder as the working directory, and once with `elsewhere/` as the working directory. `runner.mjs` imports `./agent.js` by a path relative to itself, calls both nodes with the absolute test folder, and prints the two outcomes as JSON. At the end `test.js` deletes the two `dist` folders with `safeDeleteDirectoryWithin`, imported from the built `dist/lib/utils.js`, with the test folder as the root.

   `fixture.json`:

   ```json
   {
     "fromProjectFolder": { "real": "ran", "lookalike": "refused" },
     "fromOtherFolder": { "real": "ran", "lookalike": "refused" }
   }
   ```

   "ran" means the workflow returned `HI!`. "refused" means the error contains `only .agency files may be imported`, the validator's refusal of a module that imports TypeScript and is not trusted.

   What makes it fail: on main, the run from `elsewhere/` resolves the entry to `elsewhere/tools` and `elsewhere/dist/tools`, both of which exist. So `fromOtherFolder` comes out as `{ "real": "refused", "lookalike": "ran" }`. The test is red before the fix for the reason in the issue, and the look-alike only shouts a string, so a regression does no harm.

5. **Existing tests to keep green**: `tests/agency-js/trusted-modules`, `lib/cli/workflow/workflow.spawn.test.ts`, `lib/cli/workflow/commands.test.ts`, `lib/runtime/ipc.test.ts`, `lib/compiler/closureValidator.test.ts`, `lib/compiler/compileSandboxed.test.ts`, `lib/cli/precompile.test.ts`. Run these files once, with output saved to a file.

---

## Key decisions

1. **The rules are added in `resolveRunPolicy`.** Every command with `--agency-only` already calls it, and the policy then travels on carriers that exist. A command added later gets the rule by passing one field.
2. **The rule has no condition.** Under `--agency-only` the two propagate rules always go after the person's own. With a condition on "no policy flag", `--agency-only --approve std::read` would let the program approve its own write.
3. **The base has two rules.** The matcher does not apply a plain rule to another agent's interrupts, so one rule would leave `callAgent() with approve` working.
4. **No new mode and no new carrier for the message.** The run rejects as every policy run does. The one-line note is a rule for all policy runs, placed in the one branch where a rejection means "nobody could be asked".
5. **Scripted approvals do not count under `agency test run --agency-only`.** It follows `test()` in `std::agency`, and it is one boolean and one condition.
6. **The loaded config is left as written.** An absolute path in the config would be written to the build manifest.
7. **The config folder is a compile option.** The command line loads config from the working directory or the `-c` file with no walk up, so the folder cannot be found again from a source file. A call site that passes none is refused when the config has a list, so only the commands that build a host program had to change.
8. **The baked form is `path.join(__dirname, "<relative>")`.** It is the form `__sourceFile` uses, so compiled code has one way of naming a path beside itself.
9. **An in-memory compile bakes no list.** It has no output path, and no program that runs today gets a list that way.
10. **An entry that is not absolute at run time is an error.** Falling back to the working directory would keep the bug for programs compiled by an older Agency.

## Risks

1. **Top-level effects get a misleading error.** Code at the top level of a file cannot pause. Under `--agency-only`, an effect there that the person's policy does not decide throws "Cannot create checkpoint: no current node id … Please use `const foo = funcName() with approve` syntax" (`lib/runtime/state/checkpointStore.ts:857`). The run stops and the effect does not happen, so it is safe. The advice is for the author, who already followed it. This plan does not change the message.
2. **`spawn` starts a program without `--agency-only` and with a policy the author chose.** The person sees and must approve the `std::spawn` interrupt first. The plan does not change it.
3. **An interrupt another agent raised, relayed through a child process, matches no policy rule.** `docs/site/guide/policies.md` says so in its last note under "Rules for other agents". The author's handler around `run()` could approve it. Reaching this takes two approvals from the person first: the `run` and the connection.
4. **Tests that script an `approve` and run under `--agency-only` will start failing.** That is the intended change. The eval grader is not affected by the policy change: it runs `agency test --json --agency-only --reject '*'` (`lib/eval/grading/agencyTestGrader.ts:3` and `:46`).
5. **Projects that set `trustedModules` lose saved checkpoints on upgrade**, as described under fingerprints.
6. **A command that does not pass the config folder refuses a project with the list.** The coverage report, the eval agent seed and the bundled agent's fallback compile are in that group. They worked before for such a project, reading the list against the working directory at run time. The refusal names the commands that do work.

## Review findings not applied

- The plan review's finding 7: a run with `--interactive` and no terminal still rejects without a note. That is today's behaviour, and the review left it to the owner.

## Not verified

- Whether a workdir snapshot (`agency run --capture-workdir`, `agency eval run`) copies `.agency-build/`. The config in the manifest is as written, and the folder in the key is relative, so nothing absolute is there either way.
- What `launchArgs.configOverrides` holds in `lib/cli/runBundledAgent.ts:287`, and the object at `lib/eval/run/spawnRunner.ts:58`.

## Checks before the PR

- `pnpm run typecheck`, `pnpm run lint:structure`, and prettier on the named files only. Save each output to a file.
- Run only the test files named in A6 and B4, once, with output saved to a file. Use `--check-capabilities` for the agency-js tests, as CI does.
- Read the diff against `docs/dev/contributing/anti-patterns.md` and `docs/dev/contributing/coding-standards.md`.
- `CHANGELOG.md` and `docs/site` are not touched.
- The PR description names the behaviour changes a user can hit:
  1. Under `--agency-only`, an effect the policy does not decide goes to the person.
  2. A scripted approval in a test file does not count under `--agency-only`.
  3. A policy run prints one note when it rejects because it cannot ask.
  4. `trustedModules` paths are relative to the project's `agency.json`.
  5. A project with `trustedModules` cannot resume checkpoints saved before the upgrade.
  6. `agency run --agency-only` with no policy flag and an effect no handler answers used to print "was not handled" and exit 1. It now rejects the effect, prints the note, and carries on.
  7. A compiled file from an older Agency that has a trusted list is refused at run time with "Compile it again".

## Files, largest diff first

Tests:

- `tests/agency-js/trusted-modules-cwd/` (new folder)
- `tests/agency-js/test-cli-agency-only/test.js`, `fixture.json`, and three new small files
- `lib/cli/runPolicy.test.ts`
- `lib/compiler/trustedModules.test.ts`
- `lib/compiler/trustedModules.build.test.ts` (new)
- `lib/runtime/cliInterruptResolution.test.ts`
- `lib/backends/providerModules.codegen.test.ts`, `lib/cli/runPolicy.spawn.test.ts`

Docs:

- `docs/dev/cli/test-cli-sandbox.md`
- `docs/dev/runtime/trusted-modules.md`
- `docs/dev/security/roadmap.md`, `docs/dev/security/trusted-modules.md`
- `docs/dev/agents/approval-policies.md`, `docs/misc/config.md`

Code:

- `lib/compiler/trustedModules.ts`
- `lib/backends/typescriptBuilder.ts`
- `lib/compiler/buildSession.ts`, `lib/compiler/manifestTracker.ts`, `lib/backends/typescriptGenerator.ts`, `lib/config/target.ts`
- the call sites: `lib/cli/{commands,watch,debug,precompile,serve,serveAgent,pack,stageConfiguredAgent}.ts`, `lib/cli/workflow/{commands,runDriver}.ts`
- `lib/runtime/cliInterruptResolution.ts`
- `lib/cli/runPolicy.ts`
- `lib/templates/cli/evaluate.mustache` and its generated `evaluate.ts`
- `lib/cli/util.ts`
- `scripts/agency.ts`
- `lib/cli/test.ts`, `lib/cli/debugFlags.ts`, `lib/config/config.ts`, `lib/runtime/state/context.ts`
