# Review: shadow metadata and global secrets

Reviewed January 1, 2027. This review covers the plan and spec that declare secrets only at module level. It replaces my review of December 31, which covered the design with node declarations.

- Plan: `docs/superpowers/plans/2026-12-28-shadow-metadata.md`
- Spec: `docs/superpowers/specs/2026-12-28-shadow-metadata.md`

## Verdict

Approve the investigation that the plan puts before both pull requests. The design is sound, and it is much simpler than the last one. Before the pull requests start, the owner should confirm one consequence of the design, and the plan needs four small additions. They are listed below.

## How I checked

I read the plan, the spec and the code and docs they name. I ran no tests and built nothing. I checked the spec's examples against the stdlib: `fetch` takes `path:` and `headers:`, and `expected def … raises <…>` is existing syntax.

## What changed, and why it is better

A secret is now declared only at the top level of a module:

```agency
secret TOKEN = authorization("DIGITALOCEAN_TOKEN") with approve

export def listDroplets(): Result {
  const headers = { Authorization: TOKEN }
  return fetch("https://api.digitalocean.com", path: "/v2/droplets", headers: headers)
}
```

On a resume, Agency restores the saved variables, calls `authorization("DIGITALOCEAN_TOKEN")` again, and writes the result into every copy. Only then does the program continue.

This removes the two hardest parts of the last design:

- **No handler can be missed by position.** Top-level code runs before any node, so no `handle` block is ever around it. The read is checked by the `with` on the line and by the run's policy, on the first run and on every resume. `docs/dev/compiler/init.md` confirms that an interrupt at the top level needs the `with` modifier.
- **No code can see a placeholder.** Every copy gets its value back before the first statement runs. The gap I reported last time, a node secret written into the caller's record, cannot happen.

The plan also drops `Runner.secret`, the rules for a secret leaving a node, and saved arguments for statics.

## The eight requests from the last review

All eight are handled.

1. The spec gives the reason a `def` or node cannot declare a secret: those scopes can finish before a later checkpoint.
2. `static secret` runs its whole expression again, and is optional.
3. The global form is now the main form.
4. Forgery is left to checkpoint signing. The plan keeps only the rules for checkpoint patch.
5. A secret cannot be an input to another secret. A `null` on the first run is an ordinary missing value.
6. The gap with the caller's record is gone.
7. The work is two pull requests, with tags first.
8. The plan defines its words in one place, the spec has the Perry example, and "Comment 22" and "recipe" are gone.

## One consequence for the owner to confirm

**A module's secret is read at the start of every run, and again on every resume, whether or not the run uses it.**

```agency
import { listDroplets } from "./digitalocean.agency"
import { forecast } from "./weather.agency"

node main() {
  return forecast("Paris")      // never calls listDroplets
}
```

This run reads the DigitalOcean token before `main` starts, because loading the module runs its top-level code. Three things follow:

- A program that loads ten providers reads ten credentials at the start of each run.
- No person can approve the read. Top-level code cannot pause, so the read must be answered by `with approve` or by a policy.
- A resume fails when any secret that was present cannot be read again, even when the paused code does not use that secret.

These are the existing rules for top-level code, and the spec states the second and third. The first is not stated. If a credential must be read only when it is first used, this design does not do that. I think the trade is right for the first release, but it is the owner's call, and the spec should say it in "Where secrets live".

## Additions the plan needs

### 1. A test for `restore(cp)` called inside a `handle` block

A program can load a checkpoint while it is running:

```agency
node main() {
  handle {
    restore(savedCheckpoint)
  } with (data) {
    return reject()
  }
}
```

The plan lists this path (`applyRestoreSignal`) among the paths to trace. Its list of required evidence has no test for it. Add one: when the secret's function runs again after this `restore`, the handlers that check the read must be the same set as on the first run, which is the `with` on the declaration and the run's policy. The handler around the `restore` call was not around the first read. The test should record whether it is asked, and the plan should say which answer is correct.

### 2. Where the array refusal happens

The plan refuses a secret in an array, including this order:

```agency
const headers = {}
const rows = [headers]
headers.Authorization = TOKEN     // the record is already inside an array
```

At the third line, the runtime would need to know that `headers` is inside some array. The metadata in the plan links a record to its fields, not to the arrays that hold it. So this case can be found only when Agency writes a checkpoint and walks from `rows` down to the field.

The plan should state the rule plainly: refuse at the assignment when the array is visible there, and always check again when a checkpoint is written. The error at a checkpoint appears at the next pause, not at the line that caused it, so the message must name the variable and the path.

### 3. A limit for the cost of PR 1

PR 1 changes how every assignment and every call compiles. The plan says to measure loops, calls, memory and checkpoint size against a baseline. It does not say what result is acceptable. Agree on a limit before PR 1 starts, such as the largest slowdown allowed for a program that uses no tags. Without one, the measurement cannot stop the PR.

### 4. Two changes to the checkpoint format

The plan raises `CHECKPOINT_FORMAT` in each pull request that changes the saved format. A resume refuses an older format. Two pull requests mean users with saved checkpoints are cut off twice. Either say this is accepted, or design PR 1's format so PR 2 adds to it without a second change.

## Smaller points

- **The investigation and PR 1.** PR 1 does not depend on the investigation's result. The plan should say whether PR 1 still ships if the investigation finds that secrets cannot be restored safely. The owner has said tags should follow variables, so I assume yes.
- **The static form.** The plan decides during the investigation whether `static secret` ships. That is a fair rule. Write the decision into the spec when it is made, so the spec does not describe an optional feature at release.
- **A stale line.** Line 5 of the plan says the adjacent review is out of date. This review is current, so remove that sentence.
- **A missed copy is silent.** If a copy path is missed, the key is saved as plain text and nothing reports it. The plan's answer is the test that searches a whole checkpoint for a marker string, plus the stop condition in PR 2b. That is reasonable. The guide should say clearly which operations are outside the guarantee: string interpolation, native code, and array methods for tags.

## Summary

1. Owner: confirm that a secret is read at the start of every run and on every resume.
2. Add the `restore(cp)` test to the required evidence.
3. State where the array refusal happens.
4. Set a limit for PR 1's cost.
5. Decide whether the checkpoint format changes once or twice.
6. Fix the smaller points above.
