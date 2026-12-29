# Approval policies: how rules match

The approval policy decides what an agent may do without asking. This page
covers the matching semantics in `lib/runtime/policy.ts`, because they have
surprised us more than once.

## Where policies come from

- With no `--policy` flag, `agency agent` loads the user's static file at
  `~/.agency-agent/policy.json`
  (`lib/agents/agency-agent/lib/policy.agency`, `getPolicyForAgent`).
- `--policy <name>` selects a built-in (`builtinPolicy` in
  `stdlib/policy.agency`) and **replaces** the static file for that run.
  There is no merging. If the name is not a built-in, `getPolicyForAgent`
  falls back to reading it as a policy file path, and exits with an error
  when that fails too.
- Built-ins like `with-writes` are constructed at launch with the process
  cwd baked into their dir rules.
- `--approve <effects>` / `--reject <effects>` (`agency run`,
  `agency test`, `agency remote call`, and
  `agency agent`) take comma- or whitespace-separated
  effect names and overlay blanket rules ahead of whatever base the run
  resolved — the saved file, a built-in, or a `--policy` path — with
  reject rules ahead of approve rules, so under first-match-wins the
  flags outrank the base and a reject outranks an approve for the same
  effect. A bare name that exactly matches a built-in effect set
  from `std::effectSets` (e.g. `FileRead`) expands to the set's member
  effects; any other bare name stays a plain effect name, since bare
  effect declarations are legal and the bare `interrupt("msg")` form
  raises the effect named `unknown`. A user effect whose bare name
  shadows a set is unreachable from the flags — namespace user effects.
  On the agent the overlay is session-only; the saved policy file is
  never written. Every command builds the overlay with
  `policyOverlayFromFlags` (`lib/runtime/policyFlags.ts`); the set table
  is parsed from `stdlib/effectSets.agency`
  (`lib/runtime/effectSets.ts`).

- `--agency-only` (`agency run`, `resume`, `debug`, `test run`) adds two
  propagate rules after the person's own `"*"` rules, so an effect no rule
  of theirs decides goes to them, whatever the program's handlers approved
  (`docs/dev/cli/test-cli-sandbox.md`).
- An `agency run` with a policy and nobody to ask rejects an interrupt that
  reaches the person, and prints one line on stderr the first time.

In a non-interactive run (`-p`), an effect no rule decides is
auto-rejected with an explanatory message (`stdlib/policy.agency`) — there
is no one to ask.

When a rule rejects in an interactive session, the handler prints one dim
line (`⏺ Policy rejected std::read (dir: /private/tmp, filename: …)`).
Without it a rejection is invisible: the only sign is the agent quietly
taking another route.

## `recommended` approves reading ten variables

`recommended` approves `std::env` when `name` is one of `HOME`, `PWD`,
`USER`, `LOGNAME`, `SHELL`, `TERM`, `LANG`, `TMPDIR`, `PATH`, or
`HOSTNAME`, which hold no secret. Every other name asks. The rule is on
the effect, so it answers both routes to the same read: `env("HOME")`
from the `env` tool, and a shell line that expands the variable, as in
`echo $HOME` (`docs/dev/stdlib/safe-bash.md`, "A variable in a word asks
`std::env`"). `minimal` has no such rule.

It has no rule for the variables the data connectors read for themselves
(`WIKIDATA_USER_AGENT`, `SEC_USER_AGENT`, `FRED_API_KEY`), on purpose. A
rule matches what is read and not who reads it, so one would also let a
model read the key with a shell line such as `echo $FRED_API_KEY`. Each
connector approves its own read, which counts while every other handler
is silent. In a child of a program that set
`sandbox.unansweredChildInterrupts` to `"propagate"` it does not count,
and the read is the person's to decide, as any other read of a variable
is. Measured in Perry on 2026-12-17 with that setting on: a learned
`std::data/finance/fred` tool asked for `FRED_API_KEY`, and a learned
`std::data/wikidata` tool, whose read runs when the module loads and
cannot be asked, had it rejected and went on with its default user agent.

## A saved policy does not follow `recommended`

`policy.json` is written once, from the built-in the user picked on
their first run. After that `getPolicyForAgent` reads the file and
nothing else, so a rule added to `recommended` later never reaches
anyone who already has a file.

`/policy` in the agent
(`lib/agents/agency-agent/lib/slashCommands/policy.agency`) lists the
rules `recommended` has and the saved policy lacks, and adds them on a
yes. It is a command and not a startup step: a policy file should not
gain an approval its owner did not ask for. The saved file does not
record which built-in it came from, so the prompt says the rules are
`recommended`'s, and that adding them to a policy that started as
`minimal` makes it approve what `recommended` approves.

The two pure functions are in `lib/runtime/policyUpdate.ts`, and
`std::policy` exposes them as `missingPolicyRules` and `addPolicyRules`,
which work on the handler's active policy:

- Two rules are the same when their action, `rejectMessage`, and `match`
  entries are the same. A saved rule with an expanded path
  (`/Users/me/.agency-agent/tools`) is not the same as the placeholder
  form (`<agent-home>/tools`), so the command can offer a rule that
  repeats one the user already has. The repeat is harmless.
- An effect the saved policy decides with a rule that has no `match` is
  skipped. The first match wins, so nothing after that rule is reached.
- A saved `"*"` rule with no `match` makes the whole policy complete.
  Effect-specific rules are checked before the wildcard, so any added
  rule would overturn what the wildcard decides today.
- New rules are appended, never put in front, so every rule the user has
  keeps deciding what it decided.
- `addPolicyRules` changes the active policy only after the file is
  written. A failed save leaves the session on its old rules.
- Under `--policy`, `--approve`, or `--reject` the session runs on a
  per-session copy, so the command says so and changes nothing
  (`usesSavedPolicy` in `turn.agency`).

## Reading what you are approving

The pinned prompt opens with a blank line and a dim divider labelled
"approval needed", or "answer needed" for a raise that expects a value.
The next line is the effect, then the interrupt's message in bold, so
which permission is being asked for is legible before the reason for it.

The effect name, and nothing else, is colored by how much the action
matters (`effectRisk` in `lib/runtime/effectRisk.ts`). Green is a read
(`FileRead`, `NotesRead`). Yellow is a change (`FileWrite`, `NotesWrite`,
`Network`, `AwsS3`, `Calendar`, and any effect in no listed set,
a program's own effects among them). Red is a danger (`Shell`, `Secrets`,
`Messaging`, `Auth`). An effect in several sets takes the highest. The
table there names concrete sets only: a set built from others, such as
`FileSystem`, would otherwise pull every read up to a change. A test fails
when a built-in set has members no row covers, so a new set gets a
decision. `std::remove` is in `FileWrite`, so it is yellow; nothing marks
an effect as destructive.

`interruptChoice` (`stdlib/ui/cli.agency`) draws the prompt in one of three
ways:

1. The pinned footer, when a line-mode REPL is running and both stdin and
   stdout are terminals. `optionRows` in `lib/stdlib/cli.ts` lays out the
   answers, one per line, with approving keys in green and rejecting keys
   in red. A detail too long for its line wraps onto lines of its own,
   indented under the label. `agency agent` always uses this one.
2. A picker, when there is a terminal and no REPL. `chooseOption` calls
   `autocomplete`, which shows `key - label`.
3. Plain input, when stdout is not a terminal. `chooseOption` prints the
   title and body and reads a line. Tests take this path.

Only the footer draws an item's `detail`, and the detail can hold what an
answer approves. So on the other two paths `interruptChoice` folds the
detail into the label, as `label (detail)`. The plain path prints no items
of its own, so `interruptChoice` also adds one line per item to the body.
Without it, a person at the folder step would pick a number from a list
they cannot see.

The body is the interrupt's data as a table, one row a field
(`prettyPrintInterruptData` in `stdlib/policy.agency`). Two rules keep it
short and exact:

- A list of plain values, such as a command's arguments, goes on one line:
  `"--verbose", "my file.txt"`. Each item is written as JSON, so the quotes
  show where one item ends, even when an item holds a comma. A list of
  objects is still a table of its own.
- A field set to nothing prints as `null`, and an empty object as `{}`. A
  blank cell would read as if the value were missing, and the person could
  not tell "no limit" from "not shown".

The prompt is a pinned footer at the bottom of the terminal, so it shows
at most six physical rows of the interrupt's body
(`INTERRUPT_BODY_MAX_LINES` in `lib/stdlib/cli.ts`) and then an ellipsis.
In a short terminal it shows fewer, down to one: `bodyRowCap` subtracts
the title, the answers, and the footer's fixed rows from the terminal's
height, so the answers and the input line always stay on screen.
Six rows is nothing next to a file being written, and that is a prompt
where the body is the whole point. (The two effects that carry source
code do not rely on the footer at all; see the next section.)

When the body is cut off, the widget adds one option of its own, `v`.
Typing it prints the entire body into the scrollback above the prompt,
which stays up waiting for the real answer. The write goes through the
patched stdout the bottom region installs, which is what puts it above
the footer rather than over it. No caller offers the option and no effect
can claim the key: `renderInterruptFooter` appends it and
`submitInterrupt` checks it before the option keys and before free text,
both gated on the same `bodyIsTruncated`, which the shell re-evaluates at
each keystroke so a resize mid-prompt cannot leave the footer offering a
key the reducer no longer honours. When nothing is cut off, `v` is an
ordinary free-text reason.

## An "always" answer covers the interrupts already waiting

Parallel tool calls raise their interrupts together, so every one of them
runs its policy check before any of them is answered. None finds a rule,
and they queue for the `std::tty` lock behind the first one's prompt. An
"always" answer to that first prompt has to cover the rest, or the user
answers the same question once per tool call.

Two things make that work, and both are needed:

- `askUser` runs `checkPolicy` again once it holds the lock, just before
  it would draw the prompt, so a rule saved by the interrupt ahead of it
  is seen. `applyRule` carries out the decision from either check.
- `recordAnswer` saves an "always" answer *before* releasing the lock.
  Recording it after, which is where it used to happen, loses the race to
  the next interrupt's check.

A sibling decided this way prints `⏺ Approved … by the rule just saved`
rather than nothing, so the prompt that did not appear is accounted for.

A "reject always" answer needs none of this: rejecting the first
interrupt sends the rest back through the handler, where the ordinary
check finds the new rule.

Testing any of it needs the LLM tool loop, not a `parallel` block: a
`parallel` block's arms consult the handler one after another, and each
arm gets its own copy of the module globals that hold the saved rules.

## A search is refused where another question would be asked

Under a policy, a grep that no rule or handler approves is refused, with a
message for the model. Nobody is asked. That holds for the `grep` tool and
for a grep in a shell line, and it changes what two kinds of rule mean for
`std::grep`:

- **An Ask rule** (`"action": "propagate"`) refuses the search. To keep a
  folder private, write a reject rule with a `rejectMessage`. To let it be
  searched, write an approve rule.
- **No rule** refuses it too, so the terminal prompt never offers to
  approve a folder for `std::grep`. Add the folder to the policy file, or
  answer "Always approve all reads in" when a read or a listing there asks,
  which approves searches of it too (see "Effect sets that get broader
  answers").

See "A grep never waits for a person" in `docs/dev/stdlib/safe-bash.md`.

## A rule never approves a raise that expects a value

`askUserChoices` offers such a raise only the once-only answers, because
an effect-wide rule cannot answer a question that wants its own answer,
and an `approve()` carries no value, so the raise site reads it as a bare
yes — for `std::toolbox::review`, accepting a draft nobody looked at.

That one refusal has to hold in three places, because a rule reaches such
an interrupt by three routes:

- `recordAnswer` saves nothing for one. `choiceResult` already reads a
  key the menu did not offer as text, so an "always" action should not
  arrive there. `recordAnswer` checks anyway.
- The check under the lock skips one, so a rule a sibling saved in the
  same round cannot answer it.
- `_handler`'s ordinary check approves one no longer either, since a rule
  saved in an *earlier* round arrives by that route. A rule may still
  reject it: rejecting is the fail-closed direction and carries its
  message.

The run-level policy, outside `_handler`, follows that rule only when a
person is present. `agency run --policy`, `--approve`, and a serve host's
`InvocationOptions.policy` install `makeRunPolicyHandler`
(`lib/runtime/runPolicyHandler.ts`). Under `--interactive` it stays silent
when an approve rule matches such a raise, so the raise goes on to the
value prompt in `buildDecider` and the person gives the answer its
content. In a non-interactive run nobody can, and the rule said approve,
so the handler approves with no value: the raise reads a null answer,
which the effect gives a meaning (a review accepts its draft, a question
has no answer). Rejecting instead would turn an explicit "yes" into a
"no"; fail-closed is for an interrupt no rule matched. `agency remote
call` applies its policy in `buildDecider` (`lib/runtime/interruptResolution.ts`)
the same way: a reject rule first, then the value prompt when
interactive, then the approve rule. A rule cannot yet carry a value of
its own; that is the piece that would let a policy answer a review or a
question deliberately rather than with null.

`checkPolicy` from `std::policy`, called in a program's own handler, does
not follow the rule: it returns what the rule says. A program that hands
its interrupts to `checkPolicy` has chosen to.

The cost is that a policy file cannot express "approve this
value-expecting effect without asking", and `approve-all` is no longer
quite all — its description says so. For the effects that expect a value
today (`std::question`, `std::skills::review`, `std::toolbox::review`), a
silent empty answer was not a useful thing to be able to ask for.

At the prompt, text typed at such a raise is its answer: `_handler`
returns `approve(<the text>)`. `interruptChoice` takes `expectsValue`, and
the footer then says "or type your answer".
Typed at any other raise, text is a rejection reason. `typedValue` holds
that rule. "a" approves with no value, which `std::toolbox::review` reads
as accept, and "r" still rejects. `choiceResult` reads a key as a
keystroke only when the menu offered it, so "aa" typed at a question is
the user's answer.

Headlessly such an interrupt is rejected, and the rejection says which of
the two things happened. "The policy has no rule for this effect" is the
message for no rule; a rule that approves but could not be used gets its
own, because the first one is false in exactly the case that produces it
and sends whoever reads it looking for a policy bug.

## A prompt that fails rejects

A prompt can fail before the person answers it. For example, a program
passes an `inputOverride` that throws when its terminal goes away:

```
handle {
  deploy()   // raises myapp::deploy("Deploy to production?")
} with handler   // from cliPolicyHandler(file: policyFile)
```

The handler could not ask, so it rejects. `deploy` does not run, and its
caller reads this reason:

```
"myapp::deploy" was rejected automatically: the approval prompt failed before it was fully answered.
```

The error's own text is left out of the reason, because a model may read
it. A raise that expects a value is rejected in the same way.

**The follow-up questions count too.** "Always approve" can ask which
commands and which folder the rule should cover. If one of those prompts
fails, the handler rejects and saves no rule. `askUser` returns the
failure before it calls `recordAnswer`, which is the function that saves
rules.

**The guidance question after "r" is different.** The person has already
said no when the handler asks "What should the agent do instead?". If that
prompt fails, the reason is the ordinary "The user rejected this call."

These checks have to be explicit. A failure counts as true in an `if`, so
a handler that uses one as a condition takes the approving branch. If you
write a handler that asks a person, check the answer first:

```
const answer = askThePerson(intr)
if (isFailure(answer)) {
  return reject("Could not ask for approval.")
}
```

`tests/agency-js/cli-policy-handler-failed-prompt` covers each prompt.

## The handler's own file operations

`_internalIo` names the operation open on the handler's own policy file,
`"std::read"` while it loads and `"std::write"` while it saves, and is
`""` the rest of the time. `_internalIoDir` holds the real directory of
the file for the same span. `isOwnPolicyIo` approves an interrupt without
consulting the policy when it is that operation, on that file name, in
that directory. The handler's saves are a flush of its "always" answers
and `addPolicyRules`.

It is worth being clear about what this is not for. A handler never hears
its own raise: the chain walk skips an entry while that entry is
executing (see [handlers.md](../../site/guide/handlers.md)), so the read
inside `maybeLoadPolicy` does not come back through `_handler` at all. A
print put inside `isOwnPolicyIo` never fires on a plain load. What the
flag covers is a *second* entry of this same handler in the chain, which
does hear that read, shares these module globals, and whose no-match
propagate or `_policy == null` default would veto it, leaving every later
interrupt to prompt.

That second entry is not the only thing that can reach the handler while
the flag is set, which is the reason the check is narrow. The file
operation is awaited, and other execution paths — parallel tool calls, a
fork — have their own entries and are not excluded from anything. A bare
`if (_internalIo) { return approve() }`, which is what this was, approves
whatever any branch raises for the length of a file read, with no check
at all.

The window is longer for a save than for a load. A save's `std::write`
walks every other handler in the chain, and when the handler runs in a
child program that walk includes a round trip to the parent. So the check
compares the directory as well as the name. Both payloads carry the real
directory, which on macOS is not always the string the caller passed
(`/tmp` is `/private/tmp`), so `beginOwnIo` resolves the policy file's real
directory with `_policyFileDir` before it sets the flag. If that fails,
`_internalIoDir` stays empty, nothing matches, and the policy decides.

## Saving a policy raises std::write

Every save in `std::policy` goes through the private `writePolicyFile`,
which raises `std::write` before it writes. The interrupt names the real
file and carries its full new contents, so an approver sees what the
policy will say.

A save must raise an interrupt because the policy file decides which
actions run without asking. If a save raised nothing, a program could
replace the user's saved policy with one that approves everything, and
nobody would be asked. The `recommended` policy approves `std::run`,
because a child program's own effects come back to the parent's handlers.
A save that raises nothing breaks that: a child program that called
`setPolicy` would rewrite the file under one `std::run` approval.

Who answers the interrupt depends on the caller:

1. The handler's own saves (a flush, `flushPolicy`, `addPolicyRules`) set
   `_internalIo`, and `isOwnPolicyIo` approves them. They also carry
   `with approve` at the call site, because a flush runs inside the
   handler, which never hears its own raise.
2. `setPolicy` takes a path from its caller and carries no `with approve`.
   The caller's handlers decide, the same as for `write`. It installs the
   policy only after the save succeeds.

A save the handler makes for itself can still be refused by another
handler in the chain, for example an outer handler that rejects writes
outside the project directory. `maybeFlush` (and `flushPolicy`, which
calls it) then keeps the answers pending, so the next interrupt tries
again, and prints a warning the first time. The answers still apply for
the rest of the session.

`with approve` in library code is one vote. In a child program, the
interrupt still reaches the parent's handlers. A parent whose handler
answers every interrupt, as `cliPolicyHandler` and `checkPolicy` do,
sends it to a person when no rule matches. A parent with a run policy
(`makeRunPolicyHandler`) is silent there, and the child's approval
stands, unless the parent set `sandbox.unansweredChildInterrupts` to
`"propagate"` (`docs/dev/runtime/subprocess-ipc.md`).

The coding agent saves the policy picked at first launch through its own
`saveStartupPolicy` (`lib/agents/agency-agent/lib/policy.agency`), which
calls `_writePolicyFile` and raises nothing. A new user's first prompt
should not ask them to approve saving their approval policy. That function
only ever writes `POLICY_PATH`, and agent-written code cannot import it:
sandboxed compiles refuse TypeScript imports. When the file already
exists, the agent does not rewrite it. It passes the policy it resolved to
`cliPolicyHandler` as `policy`, so a session runs on that policy even if
the first save failed.

`cli-policy-handler-parallel-rule` and `-flush` put three branches in the
handler while one of them reads or writes that file, with a policy that
rejects the effect, and count three rejections. Those rejections come
from a rule in the file, so the tests also show the load and the flush
still work through the narrower check — which is the real risk in
tightening it, because a check that is too tight fails silently and makes
everything prompt. What they cannot show is that a branch really did land
inside the window; that is up to the scheduler. The guarantee is
`isOwnPolicyIo`, not the timing.

## File contents and code changes are shown above the prompt

File writes (`std::write`) show their complete content with syntax
highlighting above the approval prompt, along with the filename and write
mode. The prompt keeps the file metadata and omits `content` to avoid
printing it twice. A write carries no previous file contents, so this is
a preview of the supplied content. Write tools that provide only file
metadata keep the ordinary prompt.

File edits (`std::edit`) and tool drafts (`std::toolbox::review`) include
source to compare. For both, the change is the thing being judged, and six
rows of a footer cannot hold it. So the handler prints the whole change
above the prompt, as a syntax-highlighted unified diff, and the prompt's
own body drops the source and keeps the metadata that names the change.
The diff shows every change, whitespace included, because spacing
matters in Python, YAML and strings (`renderSourceDiff` never ignores it).

A skill review (`std::skills::review`) works the same way, without a
diff: its interrupt carries no earlier draft, so the handler prints the
whole draft above the prompt (the name, the description, and the body as
written), and the prompt's table keeps `dir` and `name`. The body is not
rendered as markdown, because a rendered link shows only its text and the
user has to see the URL they are approving.
`PROMPT_HIDDEN_FIELDS` lists, for each of these effects, the fields the
prompt's table leaves out because they are printed above it. An effect
that starts printing something above the prompt adds a row there.

The prompt's table is drawn at `interruptBodyWidth()`, the width the
footer wraps its body to. A table drawn at the terminal's width is two
columns too wide for the footer and gets wrapped a second time.

`renderInterruptDiff` in `stdlib/policy.agency` builds each preview;
`printInterruptDiff` prints it. There are exactly two callers, which is
the part that is easy to get wrong:

- `askUser`, after its second policy check and before it draws the
  prompt. After that check, so an interrupt a rule decides there prints
  once rather than twice; under the lock, so a diff and the prompt it
  belongs to cannot be split apart by another branch's prompt.
- `applyRule`'s approve branch, which is where an interrupt a rule
  decided ends up, whether that rule was already in the policy or was
  saved a moment ago by a sibling in the same round. Neither draws a
  prompt, so the diff is the only record the user has of what happened.

The two differ on purpose. `askUser` prints under the lock; `applyRule`
does not, because `withLock` is non-reentrant and throws when the same
owner takes a lock it already holds, and a rule can decide an interrupt
raised by code that is already inside the lock. `applyRule` also prints
in a headless run, where the rejection line below it stays quiet: a
rejection there is a decision nobody needs the detail of, while an
approved change is the one record of something that happened.

A review's diff needs something to diff against. The design loop carries
the last draft the user saw in `previous` alongside `source` (see
`rounds` in `stdlib/toolbox.agency`), so the second round shows what
changed instead of the whole tool again. On the first round `previous` is
`""` and the diff is all insertions, which is how a new file reads too.

Both the source and the header run through `stripControlChars`, and so
do the prompt's title and every string value in its table, since the
agent picks some of those too (a tool's name, a filename, and the message
a tool it wrote raises its own interrupt with). It removes control
characters, a lone carriage return, and the bidi and zero-width characters behind
trojan source. Each of the three renderers drops a different subset on
its own — `diff` drops carriage returns, the table renderer drops ANSI —
so none of them can be relied on for this. Tabs and newlines stay.

## What "always approve when" pins

The prompt's "always approve when" answer (`ap`) saves a rule scoped to
some of the interrupt's data fields. Which fields is declared on the effect
with `@always`, `@alwaysUnder`, and `@alwaysPrefix` (see
[effect-always-tag.md](../language/effect-always-tag.md)); the agent
passes no table of its own. `cliPolicyHandler`'s `fields:` argument is an
override: an entry replaces the declared scope for that effect, and an
empty list turns the option off. For another agent's interrupt the fields
are the ones that agent sent, and only an empty list has an effect (see
"'Always' for another agent" below). Interrupts that expect a value (a
question, a review) get no "always" answers at all.

The answers are one table, `PROMPT_OPTION_ROWS` in
`lib/runtime/interruptPromptTable.ts`. The menu, the reading of a typed
key, and the handler's approve check all read it, and so does the runtime's
own prompt for `agency run --interactive`, which offers the four rows that
need only the effect's name. Which rows an interrupt gets, and the rule
each one saves, are in `lib/runtime/interruptPromptOptions.ts`; the
functions in `stdlib/policy.agency` call into it with the handler's
`fields:` overrides (see "Showing an interrupt from TypeScript" below).
Each answer is on its own line, with a dim third column that says what it
covers. `describeScope` (`lib/runtime/alwaysChoices.ts`) writes that column
from the scope: `@always(x)` prints as `x = value`, and `@alwaysUnder(x)`
as `x = value and below`. A list prints as its items joined with spaces,
`args = run build`, which is the narrowest rule the command step offers.
The raw glob is never shown. The values come
from interrupt data, which a model can influence, so they go through
`stripControlChars`.

### Effect sets that get broader answers

`SHARED_APPROVAL_SETS` in `lib/runtime/alwaysChoices.ts` names the effect
sets whose members only read local files. Today that is `FileRead`. An
effect in a listed set gets two things the others do not:

- **A set-wide answer, `as`.** "Always approve all reads in" saves the
  same scoped rule under every member of the set, so approving a read in a
  folder also approves listing and searching it. The words come from
  `SHARED_APPROVAL_SETS`, which maps each set to its phrase. The detail
  beside it is the folder alone, "/x and below", because it follows "in".
- **A folder step** after `ap` and `as`. The person picks the folder the
  rule covers: the one in the interrupt or a parent.

Like every folder rule, the rule saved reaches the dot folders under its
folder (see "Rule matching"). The list is explicit, and a new entry has to
be checked against both. The GitHub review effects all share `@always(owner, repo)`, so a
rule that offered `as` for any set with a uniform scope would let one
answer to a review comment also approve `std::github::prApprove`.

A second list, `FOLDER_STEP_EFFECTS` in the same file, names effects
outside a listed set that get the folder step but not the set-wide
answer: `std::exec`, the writes (`std::write`, `std::writeBinary`,
`std::edit`), the git writes (`add`, `commit`, `checkout`, `switch`,
`branchCreate`, `branchDelete`, `stashPush`, `stashPop`, `restore`) and
the git effects that reach outside the repository (`worktreeAdd`, `push`,
`fetch`). `getsFolderStep` is true for a member of a listed set and for an
effect in this list, and the folder step reads it. Each entry is a
decision. A folder step on `std::remove` would let one keystroke approve
removals across a much larger folder than the interrupt named, so it is
not there. `std::exec` is, because its folder is where a program starts,
and a program started in `.worktrees/x` is no riskier than one started in
`src`. The writes and git effects are, because a git effect's folder
names a repository: a write, a commit or a push in `.worktrees/x` can
save a rule for the repo the worktree belongs to, and one rule then
covers every worktree of it. `ap` on every other effect saves the exact
scope in the interrupt, with no further question.

`as` is offered only when every member of the set has the same scope as
the effect being asked about. Each member's scope is resolved the way
`scopedFieldsFor` resolves it, with the caller's `fields:` override first
(`sharedApprovalSet`). So `fields: { "std::read": [] }` turns `as` off at
an `ls` prompt too. A member whose module is not loaded has no registered
scope. It is taken to agree only when the effect being asked about has its
declared scope, with no override changing it. A test in
`lib/typeChecker/alwaysTag.stdlib.test.ts` fails if the stdlib declarations
of a listed set's members disagree, which keeps that assumption true.

### Where a saved approve rule goes

The prompt saves its scoped rules with `insertApproveRule`
(`lib/runtime/policyUpdate.ts`), just after the effect's last reject rule.
The first match wins, so the new rule decides ahead of the approve and
propagate rules already there, and every reject rule still decides ahead
of it. This matters because the folder step can pick a parent folder.
Suppose the policy rejects reads under `/p/secrets`, and the person
answers a read in `/p/src` with `ap` and picks `/p`. The rule for `/p`
goes after the reject, so a read in `/p/secrets` is still rejected. This
applies to `ap` on every effect, `std::write` and `std::exec` included, not
only to the file reads that get the folder step. `recordScopedRule`, which
programs with their own approval UI call, still puts its rule first.

Three cases refine "just after the last reject":

- **A reject under `"*"`.** The matcher tries an effect's own rules before
  the `"*"` rules, so a `"*"` reject for `/p/secrets` would lose to the new
  rule for `/p`. `insertApproveRule` copies the scoped `"*"` rejects into
  the effect's list ahead of the new rule. The copies also decide ahead of
  the effect's rules that come after them, which can only turn an approval
  into a rejection. A `"*"` reject with no `match` is not copied: it would
  hide every rule after it.
- **A catch-all approve or propagate.** A rule with no `match` decides
  every interrupt, so a rule after it never decides. The new rule goes
  ahead of the first such catch-all, after only the rejects before it.
- **A scoped propagate ahead of a reject.** This is left as it is. The new
  rule lands after the reject and so behind the propagate, and an
  interrupt that propagate covers still asks. Moving the new rule ahead of
  the propagate would put it ahead of the reject too.

`as` also skips a member whose policy already rejects this interrupt
(`unrejectedEffects`), such as `std::glob` after an earlier "always
reject". A rule there would sit behind the reject and never decide
anything. The folder step names the members a rule will be saved under.

### The command step

An effect with an `@alwaysPrefix` field gets a step that asks how much of
that list the rule covers. `std::exec` is the one that does. For
`pnpm run build` the step reads:

```
Which commands should this cover?
  1. pnpm run build      this exact command
  2. pnpm run build …
  3. pnpm run …
```

`…` means "and any arguments after these". `prefixChoices`
(`lib/runtime/alwaysChoices.ts`) lists the choices, narrowest first: the
whole list, then the first n items followed by anything, down to the
first item followed by anything. There is no choice that keeps no items:
it would approve the program with any arguments. The widest choice is the
program and its first argument, which is what the rule pinned before the
step existed. At most eight choices are listed: the whole command and the
seven widest. For a command the wide choices are the likely picks, so a
long `pnpm run agency test <file> --flag …` line still offers
`pnpm run agency …`. A command with no arguments has one choice, so the
step is skipped.

A label is the values of the effect's exact fields, then the kept items,
each cut to 60 characters with `…`. A newline in a label or in the detail
beside "always approve when" shows as ⏎ and a tab as →, so an argument
cannot draw a fake choice row (`oneLine`). The body above the menu shows
the whole command as written. The rule is built from the full arguments, each passed
through `escapeGlob`, so an argument that holds `*` or is the two
characters `**` matches only itself (`prefixPattern`).

The command step comes before the folder step. `back` at either goes to
the first prompt. `recordScopedRule`, for programs with their own approval
screen, saves the whole list, which is the narrowest rule.

A rule saved with "this exact command" for a long inline script, such as
`python3 -c '<forty lines>'`, holds the whole script. A pattern longer than
`MAX_PATTERN_LENGTH` (65,536 characters, the most picomatch accepts) is
never saved: `buildScopedMatch` returns `{}`, so "always approve when" is
not offered for that interrupt, and `validatePolicy` refuses such a rule
in a policy file.

### The folder step

The step asks "Which folder should this cover?", and the line under it
says what the rule approves: "std::ls will always be approved in the folder
you pick and in every folder inside it", or for `as`, "Reads (std::read,
std::ls, …)" in place of the effect. On the first prompt, the `ap` and `as`
rows end with `›` when the step will follow, like the arrow on a submenu,
so a second question is expected. The item's `followUp` flag asks for the
mark; `optionRows` draws it at the end of the item's last line, and the
picker and plain prompts add it to the label. When the list holds one
folder there is no choice to make: the step is skipped, the rule is saved
for that folder, and the row has no mark.

`folderChoices` lists the folder in the interrupt, then each parent,
nearest first. It stops at the launch directory when the folder is inside
it. It never lists the home directory, the agent home, a folder holding
either, or a filesystem root, for the reason in "What `recommended` lets
the agent read": a read grant over the agent home covers its earlier
conversations, and `recommended` also approves web searches. A grant over
the home directory would also cover `~/.ssh`. The agent home is checked on
its own because `AGENCY_AGENT_HOME` can put it outside the home directory,
and a root is checked on its own because on Windows another drive's root
does not hold the home directory. When the list would be empty, because
the interrupt names one of those folders, `as` is not offered and `ap`
saves a rule for that folder alone, with no `/**`: every rule reaches dot
folders now, so `{~,~/**}` would cover `~/.ssh`. `fieldPattern` applies
the same `tooBroad` test the folder list does. At most eight folders are
listed. `b` goes back to the first prompt.

An empty folder saves no rule at all, because `{,/**}` would match every
folder: `buildScopedMatch` returns `{}`, and "always approve when" is not
offered. The exec tool and safeBash (`resolveCwd`) both name an absolute
folder, so this only happens for an interrupt raised some other way.

A command run in the home directory itself is the case where the list is
empty. Its rule pins `cwd` to the home directory alone, not the folders
below it.

Each step is its own `interruptChoice` call, so the log shows up to three
prompt waits (`_logPromptWait`) for one interrupt.

Under `useRunPolicy`, the agent's path, a save replays each pending answer
against the policy file as it is now (`policyToSave`). A pending answer
keeps both picks, so the file gets the rule the person picked.

## Showing an interrupt from TypeScript

A program with its own screen, such as an app that got an interrupt back
from `respondToInterrupts`, shows the same options and saves the same rules
through two functions exported from `agency-lang/runtime`:

```ts
const context = promptContext({ cwd });

// What to show.
const options = promptOptions(interrupt, context);

// What a pick means: one pick per step the option listed.
const resolved = resolvePromptOption({
  intr: interrupt,
  key: "ap",
  picks: { items: "1", folder: "/p" },
  policy,
  context,
});
if (resolved.success) {
  await respondToInterrupts([interrupt], [resolved.value.response], {
    invocation: { policy: resolved.value.policy },
  });
}
```

**These functions do not respond to an interrupt.** `approve()`, `reject()`
and `respondToInterrupts` do that. `promptOptions` is the data a prompt
needs first, and `resolvePromptOption` turns a pick into the response to
give and the policy to carry on with.

- **`intr` must be the host's own copy of the interrupt.** The rule saved
  is built from `intr.data`, and `resolvePromptOption` trusts it. A host
  that sent the interrupt to a client (with `withoutCheckpoint`) looks its
  own copy up by the `interruptId` the client sends back. It never passes
  in an interrupt a client sent. A client that could supply `data` could
  send `{ effect: "std::read", data: { dir: "/somewhere/else" } }` with
  `key: "ap"` and have an approve rule saved for that folder.
- **An option carries its `steps`**: the follow-up questions to ask, in
  order. A step has an `id` (`items` for the command step, `folder` for
  the folder step), its `question`, and its `choices`, narrowest first. A
  front-end asks each question and sends the picked choice's `id` back in
  `picks`, keyed by step id. A part with one choice is no question, so it
  is not listed and is used without asking. `picksWithoutAsking` holds
  that rule, and the terminal's steps ask it too.
- **A key or a pick that was not offered is a failure.** Both can come
  from a client. A key is checked against the options for that interrupt,
  so `aa` is refused for a raise that expects a value. `picks` must hold
  one offered choice for each listed step and nothing for any other. So a
  pick can never widen a rule to a folder the list leaves out, such as the
  home directory, or to a prefix of no arguments. A read whose own folder
  is the home directory can still be granted with `ap`, for that folder
  alone.
- **The terminal menu is one caller.** `askUserChoices` turns each option
  into a `ChoiceItem`: `response` becomes `tone`, and "has a step" becomes
  `followUp`. `recordAnswer` calls `policyAfterDecision`, which is what
  `resolvePromptOption` calls after its checks.
- **Every "always" rule goes where it decides, and is saved once.**
  `policyAfterDecision` places an approve rule with `insertApproveRule` and
  an effect-wide reject with `insertRejectRule` (both in
  `lib/runtime/policyUpdate.ts`): ahead of a catch-all `propagate` or
  `approve`, which would hide a rule appended after it. An effect that
  already has the rule is left alone, so `recordAnswer` finds the policy
  unchanged and writes nothing. The stdlib's `recordRule` is a different
  function: it appends.

## Asking about another run's interrupt in the terminal

A terminal program that runs a second Agency run gets that run's
interrupts back as data. It answers them as `cliPolicyHandler` answers
its own, through two hidden functions in `std::policy`:

```
const handler = cliPolicyHandler(file: policyFile)
const response = askAbout(intr, runPolicy, runPolicyFile)   // approve(...) or reject(...)
const rules = currentPolicy()
```

- **The run's policy, not the handler's file.** `runPolicy` is the policy
  the other run uses, and `runPolicyFile` is where its "always" answers
  belong: for a session with a policy of its own, that session's policy
  file (`agent-sessions.md`). `askAbout` makes them the handler's state
  first (`useRunPolicy`), after saving any answer still pending to the
  old file. So the check, the prompt's re-check, the new rule and its
  save all use them, and so does the handler at its own next interrupt:
  the terminal's own later prompts are decided by the run's policy, and
  their "always" answers go to the run's file. That is intended.
  After an "always" answer, `currentPolicy()` is `runPolicy` with the new
  rule. Pass that the next time, or the rule is lost from memory.
- **The policy that decides is not the policy that is saved.**
  `runPolicy` holds rules its file must not get: the flags given at
  resume, and for a session with a policy of its own, the saved policy's
  rejects. So once `useRunPolicy` has run, an "always" answer is applied
  twice with `_policyAfterDecision`: to `runPolicy` in memory, and, when
  `maybeFlush` saves, to what the file holds then (an empty policy when
  there is no file). Nothing else from `runPolicy` is written. A file that
  is there but can't be read or is not a valid policy is not overwritten:
  the save fails and the answer stays pending.
- **One decision.** `_handler` and `askAbout` both go through
  `answerByPolicy`: a reject rule decides any raise, an approve rule
  decides a raise that wants no value, and otherwise the person is asked
  (`askPerson`), or, with `cliPolicyHandler(..., interactive: false)`,
  the raise gets the non-interactive reject. So `askAbout` is safe to
  call on any interrupt.
- **One writer.** An "always" answer is recorded by `recordAnswer` and
  written by `maybeFlush` (through `policyToSave`) before `askAbout`
  returns. The handler would
  otherwise write it at its next interrupt, and there may be none.
- **The handler comes first.** Before `cliPolicyHandler` is called there is
  no handler state, so `askAbout` prints an error and rejects.
- **Esc is not caught.** The cancellation the prompt raises leaves
  `askAbout` unchanged.
- **`intr` must be the host's own copy**, as for `resolvePromptOption`
  above: an "always" answer saves a rule built from `intr.data`.

## A program that saves a checkpoint when it has to ask

`cliPolicyHandler` asks the person from inside the handler, and a handler
never pauses the program (`docs/dev/runtime/interrupts.md`, "No pause
inside handlers"). So an approval the person is asked about has no
checkpoint: closing the terminal then loses the turn. Two functions in
`std::policy` let a program save one. `agency agent` uses both
(`docs/dev/agents/agent-sessions.md`).

- **`deferUndecided(true)`** makes the handler return `propagate()` for an
  interrupt no rule decides, where it would ask. The interrupt leaves the
  run with a checkpoint, which the program saves. It then calls
  `deferUndecided(false)` and restores that checkpoint: the interrupt is
  raised again, and the handler asks. A rule still decides while this is
  on, and a handler made with `interactive: false` still rejects.
  - **An interrupt a subprocess raised is never deferred.** The parent
    answers a child's interrupt with its own handler chain. If that
    handler left it unanswered, the child would pause, and the parent's
    restore could not answer it: the resume fails with "Missing user
    response for subprocess interrupt". So the person is asked in place
    (`lib/runtime/answeringSubprocess.ts`), and that one approval has no
    saved checkpoint.
  - **`askAbout` never defers.** It answers an interrupt handed to it as
    data, which has left its run already. Only the handler passes
    `mayDefer` to `answerByPolicy`.
- **`policyAfterRestore(file, policy, answersOnly)`** gives the handler a
  policy to take at its next interrupt. The handler keeps its policy in
  the run's state, so a restore brings back the policy the saving program
  had. A program that restores a checkpoint another sitting saved calls
  this first, with the policy for this sitting.
- **`policyFileInUse()`** is the file the handler saves "always" answers
  to now. A program that needs it reads it here. A copy of its own, kept
  in the run's state, would come back from a restore as the saving
  sitting had it.

The first two are kept outside the run's state (`processSlot` in
`lib/stdlib/policy.ts`), so a restore does not change them. That is the
point: a value in the run's state would come back as it was saved.

**While it is on, nothing is approved that would not be.** An interrupt
left unanswered stops the call that raised it. If the program does not
pick it up, the call does not run.

## Effects that carry their own bookkeeping

Some stdlib work is a file operation only incidentally: the toolbox
counting a use in `meta.json`, or building a draft in its staging
directory. Those raise an effect of their own and then do the file work
with the non-interrupt primitives, so a policy can allow them without a
`std::write` rule on the agent home, and a rejection of writes elsewhere
still holds. `std::toolbox::scan`, `std::toolbox::recordUse`,
`std::toolbox::writeFile`, `std::toolbox::createStaging`,
`std::toolbox::removeStaging`, and `std::toolbox::removeStagedFile` are
the current set, and `recommended` approves every one of them under the
agent home. Writing a draft's files decides nothing: the user reads the
finished draft at `std::toolbox::review` and answers for it at
`std::toolbox::save`, and those two stay with the prompt.

An effect like this must scope its `@always` field to something durable.
`std::toolbox::writeFile` pins `root`, the toolbox, not `dir`, the
staging directory: a staging name ends in a random number, so a rule
pinned to it would match nothing ever again.

## What `recommended` lets the agent read

The read-only file effects (`std::read`, `std::readBinary`, `std::ls`,
`std::glob`, `std::grep`) and the scan effects that read a whole
directory under one approval (`std::skills::skillsDir`,
`std::skills::commandsDir`, `std::toolbox::scan`) are approved in four
places only (`readScopeRules` in `lib/runtime/builtinPolicies.ts`):

- the launch directory and everything under it, written as `{.,./**}` so
  the rule keeps meaning "wherever the agent runs" after the policy is
  saved to a file (rule 2 below);
- the agency install's own `stdlib/` and `dist/` trees, written as
  `{<agency>/stdlib/**,<agency>/dist/**}`. The docs tools (`agencyGuide`,
  `agencyStdlib`, ...) are `read` partially applied to
  `stdlib/docs/<section>`, and the bundled skills are read the same way, so
  without this rule those tools return rejections in a headless run;
- three directories of the agent home: its learned `skills/` and
  `tools/`, and its `memory/`, each listed as the directory and
  everything under it. The root is listed as well as its contents because
  a catalog scan of a whole directory names the root itself in its
  payload. Without this rule every read of a learned skill, every catalog
  scan, and every `runTool` would prompt, and would auto-reject headless;
- the Claude Code skill folders, `<home>/.claude/skills` and
  `./.claude/skills`, each listed as the folder and everything under it.
  `{.,./**}` does not cover `./.claude/skills`, because `**` does not
  descend into a folder whose name starts with a dot. A `.claude/skills`
  in a parent of the launch directory is not covered, so reading one of
  its skills prompts. See `docs/dev/agents/claude-skills.md`.

The agent home as a whole is not in scope, and that is deliberate.
`sessions/` and `history` hold earlier conversations, often from other
projects, and these same rules cover `std::grep`, `std::glob`, and
`std::ls`, which search a whole tree. With the home in scope, text
injected into a file in one project could have the agent grep every
earlier conversation and put what it found into the query of a web
search, which `recommended` also approves. The user would not be asked
at any step.

A `std::grep` rule also covers a bash `grep` that safeBash recognized.
A lone grep (`grep -rn foo src`) runs the grep tool's own search, so the
approval means the same thing as for the tool. A grep elsewhere in a line
(`git status && grep -n foo f.txt`) runs real grep, and safeBash asks
`std::grep` for it only when it names one file. The same holds for
`--approve std::grep`, the `FileRead` and `FileSystem` effect sets
(`lib/runtime/effectSets.data.ts`), and an "always approve when" answer.
See `docs/dev/stdlib/safe-bash.md`, "grep".

A `std::exec` rule for a program also covers that program's bash
spelling through safeBash, because safeBash raises `std::exec` for a
program it has no other rule for. From safeBash, `args` may carry an
unexpanded glob or `~`. A hand-written rule for an interpreter (`node`,
`python3`, `perl`, `ruby`, `awk`, `sed`, `jq`) should pin `args`, such as
`"args": ["-c", "print(1)"]`, because `node -e '...'` runs anything.
"Always approve when" pins `command`, as much of `args` as the person
picks in the command step, and `cwd`. Both safeBash and the exec tool put
the absolute folder the command runs in into `cwd`, so one rule covers
both. See `docs/dev/stdlib/safe-bash.md`, "Programs with no rule".

`std::read` has one more rule than the others: `settings.json` in the
agent home, by name (`settingsReadRule`). The tree-searching effects
carry no `filename`, so a rule that names one cannot match them.

## Why `recommended` approves a GET fetch, and which ones

`std::http::fetch`, `fetchJSON`, and `fetchMarkdown` each get one rule
in `recommended` (`webReadRules` in `lib/runtime/builtinPolicies.ts`):
approve when the effect's `method` is `GET` or `HEAD`, its `scheme` is
`https`, and its `network` is `public`. Anything else prompts: a request
with another method sends something; plain http is where local dev
servers and the cloud metadata address (`169.254.169.254`) live; and a
`local` host is one on this machine or its network. `with-writes` is
`recommended` plus writes, so it carries the rule; `minimal` does not.

`scheme` and `network` are two fields the three effects carry beside
`baseUrl`, `path`, and `method`, computed by `_fetchTarget` in
`lib/stdlib/http.ts` before the interrupt is raised. `network` is
`local` for loopback, unspecified, link-local, private, and carrier-grade
NAT (`100.64.0.0/10`, which Tailscale uses) addresses in IPv4 and IPv6,
and for `localhost`, `.localhost`, and `.local` names; `public` for any
other host; `unknown` when the string is not a URL. The check reads the
hostname the URL parser produces, which is not always what the model
wrote: `[::ffff:127.0.0.1]` comes out as `[::ffff:7f00:1]`, so both
spellings of an IPv4 address inside IPv6 are read, and a trailing dot
(`localhost.`) is dropped first. Its tests go through `_fetchTarget` with
whole URLs for that reason. They
exist because a rule cannot say this with a glob on `baseUrl`: the glob
matcher is path-segment aware, so `https://!(localhost)*` fails on the
first slash of a path, and a host exclusion list in a glob is unreadable
anyway. Two plain words match cleanly and read in a saved policy file.

The host is judged by its name, not resolved. A public name that
resolves to a private address is not caught by the rule. The common case
is an intranet name with a real certificate, such as
`https://wiki.corp.example.com`: it is `https` and `public`, so the rule
approves a GET to it. The rarer case is DNS rebinding, a name an attacker
points at a private address. Both are the containment process's job
(`docs/dev/security/goal.md`), not the policy's.

The reason is trace wX5GvrUq. The researcher offered three fetch tools,
each with its own effect. The user's saved policy approved two of them,
the model used the third, and every fetch waited on a prompt: 26 of the
run's 57 minutes. `recommended` approved no `std::http` effect at all,
so a fresh policy would have prompted on every fetch. A GET of a public
page is the same class of action as the web searches and Wikipedia
lookups the policy already approves, and it is what the research agent
does on every source, so it belongs with them. The agent now offers one
fetch tool (`webTools` in `stdlib/agents/lib/toolkits.agency`), but the
rule covers all three effects so a program or an older tool list is
covered too.

What this widens, honestly: text injected into one page can already have
the agent put what it found into a search query, which `recommended`
approves. A GET lets it choose the recipient as well, by putting the text
in a URL or, since the effect's data does not carry `headers`, in a
request header. That is the same class of leak to a different recipient,
and the read-scope rules above (nothing outside the project, nothing from
the agent home's conversations) are what bound what there is to leak.
What it does not widen, because of `scheme` and `network`: a GET to an
admin page on `localhost` that acts on the request, or to the metadata
address, which would hand the conversation credentials to send on with
the next approved GET. A saved policy from before this change has no
rule and keeps prompting; `/policy` offers the missing rules.

## Why `recommended` approves writes only in the agent's scratch folder

It approves a file write in one kind of place: a folder below
`<agent-home>/scratch`, and everything in it. Each run of the agent makes
its own folder there (`scratchFolder` in
`lib/agents/agency-agent/lib/projectContext.agency`) and names it in its
project context as the place for temporary files:

```
Scratch folder for temporary files: /home/me/.agency-agent/scratch/<session id>
```

A model writes a build log or a PR body to `/tmp` by habit. `/tmp` is
shared with every other program, so no built-in approves it. The scratch
folder gives the model somewhere it can write and read back with no
prompt: `std::write`, `std::writeBinary`, `std::edit`, `std::mkdir`, and
`std::remove` each have an approve rule for it, and it is in the read
scope. Nothing reads the folder as configuration or code, which is what
sets it apart from the rest of the home.

The folder's name is the session id. A run with no session, such as
`agency agent -p`, makes up an id of its own the same way, so two `-p`
runs at once never share a folder. An `--incognito` run is given no
folder at all: it promises to save nothing, and files in the folder would
outlive it.

The rules match `scratch/*` and `scratch/*/**`, never `scratch` itself.
The agent never deletes these folders, so `scratch` holds the build logs
and PR bodies of every earlier run, from every project. The same reason
that keeps `sessions/` out of the read scope applies: text injected into
one project could have the agent grep earlier runs' files and put what it
found into an approved web fetch. A run knows its own folder from its
prompt. Finding another run's folder means listing or searching
`scratch`, and both ask. The name is a timestamp and a random number, so
it cannot be guessed instead. `rm -r` of `scratch` asks too.

Nothing forces the model to use the folder. A write to `/tmp` asks, as
before.

The user no longer sees the contents of a file the agent writes to its
scratch folder. Running such a file as a program still asks `std::exec`.
Passing it to a command as input is the case to know about, because the
`gh` skills recommend it:

```bash
cat > <scratch folder>/pr-body.md <<'EOF'   # approved, nobody sees the text
...
EOF
gh pr create --title "..." --body-file <scratch folder>/pr-body.md   # asks std::exec
```

The `std::exec` prompt shows the path, not the body. Before this rule,
the `std::write` prompt was where the user read a PR description. Now the
first place anyone reads it is GitHub, after it is public. The same goes
for `gh release create --notes-file`, `gh issue comment --body-file`,
`git commit -F`, and `curl -d @file`.

Everywhere else it approves no file write. `std::mkdir` has one more rule,
for the agent home itself, which `writeSettingsFile` creates when it is
not there yet: an empty directory decides nothing, and the write into it
still asks.

The write the agent most obviously wants is its own `settings.json`,
which `/model` and `/preset` save. That one is left to the prompt on
purpose. settings.json decides what the next agent start runs: an
`mcpServers` entry is a command, which `maybeLoadMcp` passes to the mcp
package and `StdioClientTransport` spawns, and `loadSettings` sanitizes
`capabilities` and `model.slots` but not that field. A rule approving
that write would let text injected into one project write the agent a
command to run, with the user asked at no step. The cost of leaving it
out is one prompt when you change your model.

Three more things in that same directory are the same kind of hole, so
no `dir` rule covers the home either:

- `policy.json`, `session-policy.json`, `session-policies/**` (each
  saved session's own policy) and `policies/**` (the named policies, see
  "Named policies" below). They *are* this policy. An agent that can
  rewrite them can grant itself anything it likes, and the approval
  prompt stops meaning what it says. `with-writes` puts a `propagate`
  rule for them ahead of its scope, since that scope reaches the home
  when the home is inside the launch directory: on `dir` for a write,
  an edit and a mkdir (`ownPolicyFileRules`), and on `target`, `src` and
  `dest` for a remove, a copy onto one and a move of or onto one
  (`ownPolicyPathRules`). Removing a session's file changes its policy
  too: with no file the session runs under `policy.json`. Those path
  rules also cover the home folder itself. A remove or move of a folder
  that holds the home, such as the launch directory itself, is still
  approved by the scope.
- `skills/**`. A skill gets there through `designSkill`'s review; a plain
  write would put one there without it.
- `tools/**`. The same, through the toolbox's review and save gates.

`recommended` also approves `std::toolbox::recordUse` under
`<agent-home>/tools/**`, the effect `runTool` raises before counting a
use in the tool's `meta.json`. It is an effect of its own rather than a
`std::write` rule on that filename because a path glob cannot tell the
stdlib's bookkeeping from any program writing arbitrary content into
`meta.json`, whose `purpose` text `listTools` then trusts and whose
`maxTime` sets the run's time limit. Approving the effect approves only
the record the stdlib composes.

The save and review gates (`std::skills::save`, `std::skills::review`,
`std::toolbox::save`, `std::toolbox::review`) have no rule in any
built-in but `approve-all`. They prompt.

### Named policies

`<agent-home>/policies/<id>.json` holds policies a person keeps by name
(`lib/stdlib/agentPolicyLibrary.ts`). Each is a plain policy file. Its
name and description, both optional, are in `<id>.meta.json` beside it,
so the policy file stays one any Agency version reads. A meta file that
is missing or broken means no name and no description, never a policy
that can't be listed.

- **Ids** match `^[a-z0-9][a-z0-9-]{0,39}$`. A built-in's name and
  `default` (which means `policy.json`) are never ids. `_createLibraryPolicy`
  makes the id from the name and adds `-2`, `-3` for one that is taken.
  It writes with `create-only`, so a file made between the check and the
  write is never written over: it tries the next id instead.
- **The list** skips meta files and files whose names are not ids, such
  as a hand-copied `My Policy.json`.
- **`--policy <id>`** finds one (see `resolveRunPolicy`). It behaves as a
  path does.
- **Guarded** like `policy.json` (above).
- **Known gap.** A policy file made from an older built-in has the old
  guard frozen in it, and most people's `policy.json` is one. Under such a
  policy, with the agent home inside the run's folder and writes approved
  there, the agent could write to `policies/` without asking. The same
  was true of `session-policies/` when it was added. Making the policy
  again from the built-in closes it.

All four read rules, and the `std::mkdir` rule, are placeholders, not paths. `.` expands to the
run's working folder (the process's, unless the run's host was given one),
`<agency>` to the directory the agency package is installed
in (`AGENCY_INSTALL_DIR_PLACEHOLDER`, `substituteInstallDir`,
`getPackageRoot`), and `<agent-home>` to `AGENCY_AGENT_HOME` or
`~/.agency-agent` (`AGENT_HOME_PLACEHOLDER`, `substituteAgentHome`,
`agentHomeDir` in `lib/runtime/agentHome.ts`), and `<home>` to the user's
home directory (`HOME_PLACEHOLDER`, `substituteHome`). `substitutePlaceholders`
in `lib/runtime/policy.ts` applies the three named placeholders, in the
fields that hold a path: `dir`, and a remove's `target` and a copy's or
move's `src` and `dest`. `.` is handled apart, by `substituteDot`, and in
`dir` only. The directories are
resolved once, when a run's context is built (`resolvePolicyDirs` in
`lib/runtime/policyDirs.ts`, kept as `ctx.policyDirs`), and the matcher
takes them as plain strings, so answering an interrupt reads no file. An
empty `AGENCY_AGENT_HOME` counts as unset, and a relative one resolves
against the cwd, the way the `--agent-home` flag does. The copy the
agent saves to `~/.agency-agent/policy.json` therefore pins neither the
directory it was first run in, nor the install path of one version, nor
one machine's home. A root that cannot be found (a bundled build with no
`package.json` above it) leaves `<agency>` as written and the rule simply
never matches.

The expanded home is resolved through `root()` in `lib/host/node/nodeFiles.ts`,
the same walker every file effect uses for the directory in its payload,
so a home reached through a symlinked ancestor (`/tmp` on macOS, a linked
`$HOME`) matches the payload's spelling. The scan and save effects in
`std::skills` and `std::toolbox` put that spelling in their payloads too,
so one rule covers a read and the scan that precedes it. Below an
approved directory, a symlinked skill or tool directory is hidden from
scans and refused by reads and writes, as everywhere else (see
`docs/dev/stdlib/contained-files.md`).

A policy file saved before this change keeps its old catch-all read rules;
there is no migration. Delete the file (the agent writes a fresh
recommended policy on the next launch) or edit the five read effects.

There is deliberately no trailing `reject`. A read elsewhere is undecided,
so it prompts in an interactive session and auto-rejects in a headless one.
The agent's own reads of its home directory (`~/.agency-agent`) do not go
through the policy at all (`_internalIo` in `stdlib/policy.agency`).

Before this, `recommended` approved every read anywhere, and a verifier
under eval used that to list the home directory and read the repo's
`package.json` while hunting for an `agency` binary.

## Rule matching

A rule is `{ match?: Record<string, string | string[]>, action,
rejectMessage? }`. Each match value is a pattern tested
against the interrupt's data field of the same name (`origin` and
`message` come from the interrupt itself, and the three `from.` keys from
where the interrupt came from: see "Rules for other agents" below). All
entries must match; a rule with no `match` is a catch-all for the
program's own code.

Which comparison applies depends on the shape of the value and the shape
of the pattern, and for a scalar value on the rule's action too
(`matchesField` in `lib/runtime/policy.ts`):

| The value | The pattern | It matches when |
| --- | --- | --- |
| a string, a number, or true/false | a string | the picomatch glob matches |
| a string, a number, or true/false, in a reject or propagate rule | a string | the glob matches, or the value read as a glob names the pattern's text |
| a list | a string | the list is not empty, and the glob matches every item |
| a list | a list | the items match one by one, in order; a last item of `**` stands for any items after it, or none |
| anything else | anything else | never |

```json
"std::exec":     { "command": "pnpm", "args": ["run", "agency", "**"] }
"std::git::add": { "cwd": "/Users/me/proj", "paths": "src/**", "all": "false" }
```

The first approves `pnpm run agency` followed by anything. The second
approves a `git add` whose paths are all under `src`. An empty list does
not match a string pattern: `git add --all` raises with an empty `paths`,
and a rule for `src/**` must not approve it. That rule also pins `all`,
because `git add` with `all` set stages everything whatever `paths` holds.

`**` is special only as the last item of a list pattern. Anywhere else in
a list it is an ordinary glob that matches one item. List items are
compared as written. The matcher strips a leading `./` from a scalar
value and gives `.` a meaning in a `dir` pattern, but neither applies to
list items: `./x` and `x` are different arguments. picomatch itself drops
a leading `./` from a pattern, so `matchesItem` compares that prefix
before the glob. An item that is not a string, a number, or true/false
never matches, so no rule matches inside `std::edit`'s list of edits. A
list pattern is by position, which suits arguments; a rule cannot say
"some item matches".

A pattern says one backslash as two. picomatch 4.0.4 misreads several in a
row: a rule saved for `\\-` matched `-`, and one saved for `(a)` followed by
two backslashes made it loop forever. So when a pattern holds an escaped
backslash, `matchesGlob` puts a private-use character in place of the
backslash, in the pattern and in the value, before it calls picomatch. The
character is one the pattern does not hold. A pattern that holds nearly all
6,400 of them cannot be compared: its approve rule never matches, and its
reject or propagate rule matches whenever the interrupt has the field.

A rule the prompt saved needs no change. A rule written by hand with one
escape too many may have worked by accident, and no longer does. As glob
text, `\\-rf` used to match `-rf`, `rm \\-rf*` used to match `rm -rf x`, and
`a\\.b` used to match `a.b`. A reject rule like that now lets the value
through. Write `rm -rf*`, with no backslash.

Inside braces picomatch reads `..` as a range, as in `{a..z}`. A rule
written as `{v1..v2,v1..v2/**}` matches `/` and `q`, and not the folder
`v1..v2`. `folderAndBelow` writes the dots of a saved folder as `[.][.]`,
because a backslash before each dot does not stop the range. The run's own
folders (`.`, `<home>`, `<agent-home>`, `<agency>`) get the same when they
stand inside braces. Write them the same way in a rule by hand.

A rule for a folder does not cover a path that climbs out of it. `**`
matches no `..` part, so `notes/../../etc` asks. A folder that is itself
`..`, or has a `..` part, is pinned as that text and is not resolved.

A question's field can hold a glob. `cat config/*.json` through safeBash
asks `std::read { dir: ".../config", filename: "*.json" }`, and bash, not
the read, expands the glob. So a reject or propagate rule matches a scalar
field when the usual test passes, or when the rule's pattern, read as plain
text, is a name the value can stand for when read as a glob
(`bashGlobMayName` in `lib/runtime/bashGlob.ts`).
An approve rule is matched as before. The rule names no effect and no
field, and it can only make a reject or propagate rule match more often.

| Rule | Value | Matches |
| --- | --- | --- |
| reject `secrets.json` | `*.json` | yes: the value, as a glob, names the rule's file |
| reject `secrets.json` | `*.ts` | no: it cannot name it |
| reject `secrets.json` | `notes.json` | no: a plain value is a glob that names only itself |
| reject `.env` | `*` | no: a `*` skips a name that starts with a dot, in bash and here |
| approve `settings.json` | `*.json` | no: an approve rule does not read the value as a glob |
| approve `*.json` | `*.json` | yes, by the usual test |

The value is read the way bash 3.2 expands a path: `*`, `?`, brackets,
and `\` only, no wildcard matching a `/`, `**` the same as `*`, and a
leading dot matched only by a plain `.`, as bash does. `!x`, `{a,b}`, and `(a|b)` are plain text, so a
`std::bash` command that starts with `!` does not read as "anything except
this". The comparison is written by hand and not with picomatch, because
the value comes from the model and a regular expression built from it can
backtrack for seconds. It gives up after a fixed number of steps and then
counts as a match, so a value built to be slow makes a reject rule match.
A value of any length is read.

Known limits:

- A file literally named `*.json` is treated as the glob.
- A file literally named `[id].tsx` is read as a glob that names `i.tsx`
  and `d.tsx`, so a reject rule for `d.tsx` matches a read of it.
- When the rule and the value are both globs, the rule may fail to match.
  A rule for `secret*` does not match the value `*.json`, though both can
  name `secret.json`. A rule for `*.pem` does match the value `*`, because
  the text `*.pem` is a name that `*` matches.

  This is the limit a policy author is most likely to meet, because a
  rule that protects secrets is usually written as a glob:

  ```json
  "std::read": [
    { "match": { "filename": "*.pem" }, "action": "reject" },
    { "match": { "dir": "{/proj,/proj/**}" }, "action": "approve" }
  ]
  ```

  `cat certs/key.pem` is rejected. `cat certs/k*` asks with the filename
  `k*`. The text `*.pem` is not a name `k*` can stand for, so the reject
  rule does not match, the approve rule answers, and the line prints
  `certs/key.pem`. A reject rule that names the file exactly, `key.pem`,
  does match `k*`. The limit is accepted for now, and ADI-364 covers how a
  rule should keep a file out of a folder approval.
- An approve rule for `?.json` matches the value `*.json`, because the
  text `*.json` is five characters after one. Approve rules are unchanged.

A folder search such as `grep -rn KEY config` asks with `file: null`, so a
reject rule for one file under `config` does not match it.

A pattern may be at most `MAX_PATTERN_LENGTH` (65,536) characters, the
most picomatch accepts. picomatch throws on a longer one, and a rule that
threw would break every interrupt that reaches it, so `validatePolicy`
refuses it.

Older policy files may hold `matchDotFolders` on a rule. The field is
gone: the schema drops keys it does not know, so such a file still loads,
and every rule now reaches dot folders whatever the field said (rule 3
below).

A reject rule may carry a `rejectMessage`: the rejection's reason,
handed back to whoever raised the interrupt. For a rejected tool call it
is what the model reads, so it can steer the next attempt — e.g. a rule
rejecting `std::bash` with `"rejectMessage": "Use safeBash instead"`.
`validatePolicy` refuses a `rejectMessage` on an approve or propagate
rule, and refuses an empty one (a blank reason would replace the default
messages). A handler calling `checkPolicy` itself gets the message as
`.message` on the reject result; returning the result directly from the
handler also carries it.

A failed validation fails the whole policy file, so the loaders are
deliberate about what happens next. The CLI handler warns and continues
with an empty policy (which fails closed in a non-interactive run). The
serve-side `PolicyStore` also continues with an empty policy, but
refuses `addRule`/`removeRule` until the file is fixed — saving from the
empty in-memory policy would overwrite the user's rules on disk. `set()`
and `clear()` stay allowed as explicit overwrites.

Three semantics to keep straight:

1. **Values arrive absolutized.** Agent tools are bound with
   `useAgentCwd: true`, so the `dir` in interrupt data is an absolute path
   by the time the policy sees it. A relative pattern in a policy file
   therefore never matches an agent's dir — except via the dot rule below.
2. **`.` in a path pattern means the launch directory.** A pattern on a
   path field (`dir`, `target`, `src`, `dest`, and git's `cwd`: `DOT_FIELDS`
   in `policy.ts`) gets a second match attempt with `.` resolved against
   the run's working folder, `host.system.cwd()` —
   standing alone (`"."`), as a prefix (`"./sub/**"`), or as a brace
   alternative (`"{.,./**}"`). This lets a static policy say "wherever the
   agent is running" instead of hard-coding an absolute path. The raw
   pattern is always tried first, so no existing match is taken away;
   `command` and the other fields match raw.

   Before 0.48 only `dir` resolved, so a `.` in `target`, `src`, `dest` or
   `cwd` matched nothing (the values arrive absolute). A rule written that
   way, approve or reject, now matches inside the run's folder.
   `portableBuiltinPolicy` relies on it: it is `with-writes` built on `.`,
   so one saved copy fits a run in any folder.

   That folder is the process's unless the run's host was given one with
   `nodeHost({ cwd })`. Nothing inside a run can move it, and
   `setAgentCwd` does not: a model can change the agent cwd, and this rule
   says which folder needs no approval. See "The working folder" in
   `docs/dev/runtime/host.md`.
3. **`**` matches dot folders, except through a `.` rule in a run folder
   that is too wide.** A rule for a folder covers everything under it: a
   glob `base/**` reaches `base/.staging/x`, and `{.,./**}` reaches
   `.worktrees/x` under the run's folder. Reject and Ask rules reach dot
   folders too. The one exception is the `.`-resolved match of rule 2 when
   the run's folder is the home folder, holds it, holds the agent home, or
   is a root (`tooBroad` in `policy.ts`, the folder step's own test): there
   `{.,./**}` does not reach dot folders, so a chat started in `~` never
   approves `~/.ssh` or the agent home through it. A rule with an absolute
   folder gets no such exception: a hand-written `/Users/me/**` covers
   `~/.ssh`. The prompt never saves one, because the folder step never
   offers such a folder.

   `with-writes` is always built on `.` (`builtinPolicy` ignores the folder
   it is given), so the exception covers `agency agent --policy
   with-writes` run in `~` too: no write to `~/.ssh` or the agent home is
   approved there.

   Known limit: a rule saved before dot folders matched, for the home
   folder itself, such as `{/Users/me,/Users/me/**}` from an "always
   approve when" on a read in `~`, now reaches `~/.ssh` and `~/.aws`. Such
   a rule should be edited by hand. New saves pin a folder the folder step
   never offers to that folder alone.

   A file effect's payload has two fields, `dir` and `filename`. The file
   tools take one path, and `locateFile` (`lib/host/node/nodeFiles.ts`)
   splits it into the real parent folder and the last part. So
   `write("/Users/me/proj/.git/hooks/pre-commit", content)` raises
   `std::write` with `{ dir: "/Users/me/proj/.git/hooks", filename:
   "pre-commit" }`, and a rule `{ dir: "{/Users/me/proj,/Users/me/proj/**}" }`
   approves it. An agent that wants `.git` kept out binds file limits on its
   tools (`disallowedDirs: ["**/.git"]`, see `docs/dev/stdlib/contained-files.md`);
   the policy does not.

## Rules for other agents

A program can call an agent it connected to, and that agent's interrupts
come back to the program's handlers, its policy and its person. Such an
interrupt carries `from` (`InterruptSource` in `lib/runtime/interrupts.ts`),
which this program's runtime sets from the connection the interrupt came
over. An interrupt the program's own code raised has no `from`.

**A rule is for the program's own code, or for other agents, never both.**
Three keys of `match` say which agent a rule is for (`FROM_KEYS` in
`lib/runtime/policy.ts`):

| Key | Matches | Good for |
| --- | --- | --- |
| `from.address` | the address the program connected to, as a glob | an agent at a fixed place |
| `from.group` | any one of the groups the program gave the connection, as a glob | agents started on the fly |
| `from.connection` | the connection's id, as a glob | `"*"` for any connected agent |

- A rule with none of the three never matches an interrupt that has
  `from`. This holds under `"*"` too, so `approve-all`, `--approve
  std::bash`, and every rule saved before these keys existed approve
  nothing another agent does.
- A rule with any of the three never matches an interrupt that has no
  `from`.
- A `from.` key is matched together with the rule's other keys, and all
  must match.

```json
{
  "std::bash": [
    { "match": { "from.group": "daytona" }, "action": "approve" },
    { "match": { "from.address": "http://fridge.tailnet.ts.net:8700" }, "action": "reject" },
    { "match": { "from.connection": "*", "command": "git status*" }, "action": "approve" },
    { "match": { "command": "git status*" }, "action": "approve" }
  ]
}
```

The first rule is for any agent in the group `daytona`. The second is for
the agent at one address. The third is for any other agent. The last is
for the program's own code.

How the three are matched (`matchesSource`):

- Each takes one glob. A list pattern matches nothing.
- `from.group` matches when **any one** of the groups matches. A list in
  an interrupt's data is the other way round: every item must match. A
  rule names one label, and a connection may carry several. A connection
  with no groups matches no `from.group` rule, `"*"` included.
- A `*` does not cross a `/`, so `from.address: "*"` does not match
  `http://host:8700`. Write `from.connection: "*"` for "any agent".
- The values are read from `from` and never from the interrupt's data. An
  agent that puts `"from.group": "daytona"` in its data gains nothing.

**There is no key for the agent's name.** The name is what the agent said
about itself, and the three keys are things this program knows for
itself. Every key that starts with `from.` is read from `from`, so
`from.name` matches nothing, and a rule that holds it never matches.

**An interrupt relayed by a child process matches no rule.** When code in a
`run()` child calls an agent, that agent's interrupt reaches the parent
through the child. A child is trusted less than its parent, so the parent
keeps the name for display and sets `address` and `connection` to null and
`groups` to none (`sourceOfChildInterrupt` in `lib/runtime/ipc.ts`). A null
address or connection matches no pattern, and the interrupt still has
`from`, so a rule with no `from.` key does not match it either. It goes to
a handler or a person.

### Why the keys are in `match`

An older Agency reads the same policy file. Its schema drops a field of a
rule that it does not know, so a rule with a separate `from` field would
read to it as a rule for everything, its own code included. A key in
`match` that names a field the interrupt's data does not have never
matches. So an older Agency reads a rule for another agent as a rule that
matches nothing. The schema did not change: the keys are ordinary keys of
`match`. A test in `lib/runtime/policy.test.ts` pins this.

### "Always" for another agent

Every rule the prompt saves from an interrupt goes through `sourceMatch`
in `lib/runtime/interruptPromptOptions.ts`:

- For an interrupt from an agent, the rule gets `from.address`, escaped,
  beside whatever else it pins. "Always approve" (`aa`) and "always
  reject" (`rr`) save `{ "match": { "from.address": "…" } }` and not a
  rule with no `match`. So an "always" answer covers that agent's address
  and nothing else: not the program's own code, and not another agent.
  "Always approve when" (`ap`) and the command step build on the same
  match.
- For an interrupt a child process relayed there is no address to name,
  so only "approve once" and "reject once" are offered, and
  `policyAfterDecision` saves nothing.
- `recordRule(policy, effect, action)` takes no interrupt. Its rule has no
  `match`, so it is for the program's own code.

**The fields come from the agent.** Its interrupt carries the scope its own
effect declares, as `alwaysScope`, while the call runs and after it pauses.
`scopedFieldsFor` reads that and never this program's registry, because an
effect here with the same name may pin other fields. A `fields:` override
is not used either, except that an empty list still turns `ap` off. Say an
agent declares `@always(bookId)` on `wodehouse::readChapter`. A person who
picks `ap` saves this rule:

```json
{ "match": { "bookId": "B", "from.address": "http://127.0.0.1:8700" }, "action": "approve" }
```

The agent wrote the fields and the values, so `ap` is offered only when
both can be used exactly as sent. A field that cannot be used is never left
out of the rule, because a rule with fewer fields covers more.

- `scopeSentByAgent` (`lib/runtime/alwaysScope.ts`) refuses a scope that is
  missing or malformed, names more than 32 fields, or names one twice. It
  refuses `origin`, `message` and `__proto__`, which a rule does not read
  from the data. Every other name must be a bare identifier, as in an
  `@always` tag. A person is shown the name, and `bookId = B, chapterId`
  would read as two fields.
- It also refuses more than one `@alwaysPrefix` field. The command step
  shows one list, and the pick would cut the others too, unseen.
- `pinsWhatWasSent` refuses a value that is an object, and text a rule reads
  as a folder on this machine (`.`, `./x`, `<home>/x`). A rule saved for an
  agent's folder `.` would match every absolute path.

**An agent's path is a folder on its own machine.** So its interrupt gets
no folder step, and no set-wide `as` answer: the sets hold this program's
effects. An `@alwaysUnder` rule covers the folder in the interrupt and
everything below it. One local check stays on. When the path is this
machine's home folder, the agent home, a folder holding either, or a root,
the rule covers that folder alone (`tooBroad`). That can only narrow the
rule, and an agent often runs on the same machine, where `~/.ssh` is below
that folder.

**An effect named `*` gets the two once answers only** (`canSaveRuleFor`).
The rules under `"*"` are for every effect, so a rule saved from one
would approve everything the agent does.

An agent built before `alwaysScope` was on a paused interrupt sends none
when it pauses. Its interrupt then offers `aa` and `rr`, and no `ap`.

Where the rule goes among the rules already there
(`lib/runtime/policyUpdate.ts`): the catch-all that would hide a rule for
an agent is the rule with the same `from.` keys and nothing else. A rule
with no `match` does not hide it, because it never matches that agent's
interrupt. Known limit: a broader rule for agents ahead of it, such as
`{ "from.connection": "*" }` with action `propagate`, is not seen as a
catch-all, so a rule saved behind it never decides and the prompt comes
back.

### The other places that answer by effect

- **`agency run --interactive`, `agency attach` and the owner's prompt**
  remember an "always" answer for the run in memory
  (`buildDecider` in `lib/runtime/interruptResolution.ts`). The answer is
  kept under the effect and the connection (`rememberedAnswerKey`), so
  one for the program's own `std::bash` does not cover an agent's, and one
  agent's does not cover another's. Nothing is remembered for an interrupt
  a child process relayed.
- **Every built-in prompt prints where the interrupt came from**:
  `formatInterruptPrompt`, which `--interactive`, `agency attach` and the
  owner's prompt all ask with, and `cliPolicyHandler`'s menu. The line is
  `describeInterruptSource` in `lib/runtime/interruptSource.ts`:

  ```
  From "Hawk" at http://mini.tailnet.ts.net:8700 (via "Wren")
  From "Hawk", through a child process
  ```

  The names are text another program supplied. They are quoted, cut to 64
  characters, and their control characters, newlines and bidi characters
  are replaced, so a name cannot draw a line of its own or pass for the
  address.
- **A handler is not a rule.** It is code around the call and sees every
  interrupt the call raises. It reads `intr.from` to tell them apart. The
  standard library's handlers that approve by effect or by a field of the
  data pass on (or, where they reject everything else, reject) an
  interrupt that has `from`: `askAgent`'s handler, `supervise`, the
  `guard` decorator, `test()`'s approval of its own launch,
  `cliPolicyHandler`'s approval of its own file reads and writes,
  `docsOnlyHandler` and the researcher's eval handler. `with approve` and
  `.preapprove()` approve everything inside them by design, so around a
  call to an agent that holds the `parent` scope they approve what that
  agent does.

## The eval case, concretely

`eval run --agent-cmd` launches the agent with cwd
`<group>/.staging/<testId>/workdir`. A static rule scoped to the repo
reaches it (rule 3: `**` matches the `.staging` segment). So does
`--policy with-writes`, or a `{.,./**}`-scoped rule in the static file
(rule 2), which resolves to the staged workdir at launch.

## Filename containment (the contained-filename wrappers)

The single-file stdlib wrappers (`read`, `write`, `readBinary`,
`writeBinary`, `edit`, and the file wrappers in `std::agency`) take one
path, `file`. Before raising, `prepareFile` (`lib/stdlib/prepareFile.ts`)
splits it into the real parent folder and the last part, and checks it
against the four limit lists (`allowedDirs`, `allowedFiles`,
`disallowedDirs`, `disallowedFiles`). A refusal happens BEFORE the
interrupt exists, so it is not a rejection and no policy or human is asked.

The lists are policy globs, and dot folders match. A `…Dirs` entry covers the
folder itself and everything under it. `./` entries resolve against the
folder a relative `file` does, and each entry is resolved to its real
folder, so `/tmp` works on macOS. The disallowed lists are checked first.
The allowed lists narrow each other: with `allowedDirs` set the path must be
inside one of them, with `allowedFiles` set it must match one, and with both
set it must do both. An empty list sets no limit. A list can only refuse,
never grant.

With one path there is no `dir` to escape. `..` is resolved and the policy
judges the real folder, which the interrupt reports as `dir`. `~` is
refused.

safeBash is the exception that proves the trust rule: its whole command is
untrusted, so there is no trusted `dir` to contain within. Its redirect
writes instead report the resolved parent of the target (quote-aware: an
unquoted `~` expands, a quoted one does not), so the policy judges the
real destination. Targets it cannot resolve (dangling symlinks, loops,
variables) fall back to the broad `std::bash` question.

What this does NOT defend against: a hostile local process swapping a
directory for a symlink between approval and execution. Node exposes no
primitive that closes that race on the platforms we support, and a local
process with that access already owns the account. Stable escapes are the
threat model; races are explicitly out of scope.
