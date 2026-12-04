# Review: Catching breaks between agency-lang and the packages built on it

Reviewed against the worktree at `0e7ab6d8c` (main with #1615 and #1616).

## Verdict

The plan is sound. Both checks target the real failures:

- Check 1 loads the npm copy of each package, which is the copy users get.
- Check 3 compares what the front door forwards with what the Python servers
  actually accept.

The "Why" section is accurate, and leaving out the `--image` bug is the
right call.

There are five things to fix before building it, listed below in order of
importance. None of them changes the overall shape.

## Must fix

### 1. PR 1 calls lora "a rebuild of `index.js` only", but the broken file is `dist/`

The plan's own finding is that lora 0.0.1 fails because
`dist/src/agency.js` imports `contained.js`. That file comes from
`src/agency.ts` through `tsc`. It is not `index.js`.

On main, `src/agency.ts` already imports the newer modules
(`stdlib-lib/localPython.js`, `localModels.js`, `modelBackend.js`), so the
source is fixed. But `dist/` is gitignored and built only when someone runs
the build. lora's makefile has

```
all:
	pnpm run build      # tsc && agency compile index.agency
publish:
	pnpm publish --access public --no-git-checks
```

and nothing runs the build before publish (there is no `prepublishOnly`).
Repeating the kokoro steps exactly (rebuild `index.js`, commit, publish)
could ship a 0.0.2 with a stale or missing `dist/`.

Kokoro got away with it because its `dist/` was presumably rebuilt locally
anyway. #1615 touched only `index.js` and `package.json`.

Spell out the publish steps:

1. `make -C packages/agency-lang`, then `make -C packages/lora`. This runs
   `tsc` and recompiles `index.js` in one step.
2. Check `grep -rc contained packages/lora/dist packages/lora/index.js` is
   0, along with the existing `Users/` and module-id checks.
3. Run `pnpm pack --dry-run` in `packages/lora` and confirm
   `dist/src/agency.js` is in the list.
4. `make -C packages/lora publish`.

Better still, add `"prepublishOnly": "pnpm run build"` to lora (and to
kokoro, whisper-local, tesseract-local and eval-daytona, which all publish
a `dist/`), so this cannot be skipped next time.

### 2. A rebuilt package is built against main's agency-lang, but its peer range promises the released one

`make -C packages/lora` compiles against the workspace agency-lang, which is
main. Main is ahead of 0.52.1 (#1616 at least). If `src/agency.ts` or
`index.js` uses any `stdlib-lib` export added after 0.52.1, then lora 0.0.2
with peer `>=0.52.1` loads on main and breaks for anyone on 0.52.1. That is
the same kind of bug, in the other direction.

The PR 2 check does not catch this, because it loads packages against the
**branch's** agency-lang only.

Two cheap fixes:

- **PR 1:** before publishing, load the packed lora against `agency-lang@0.52.1`
  from npm, not the workspace copy. The PR 2 script can do this if it takes
  the agency-lang to install as an argument: a tarball path, or
  `agency-lang@<version>`.
- **PR 2:** in the daily run, also run the script against the latest
  *released* agency-lang. That catches a package published with a peer
  range lower than what it really needs. It's one extra invocation once the
  script takes that argument.

### 3. One peer-range conflict fails the whole install, and every package with it

Step 3 installs every package into one project with `npm install`. npm 7+
treats a peer conflict as an error (ERESOLVE) for the whole tree. So one
package whose peer range leaves out the branch's version fails the install,
and the output says nothing about which packages load. For example, a
package published with `>=0.53.0` while the branch is still 0.52.1, which is
exactly the "new package needs the unreleased agency-lang" case the plan
describes.

`--legacy-peer-deps` is not a clean fix either. It also stops npm from
installing peers automatically, and `@agency-lang/mcp` has `zod ^4` as a
peer. It probably still loads, through agency-lang's own zod, but by
accident.

Suggested approach:

- Install each package in its own temp project, next to the same agency-lang
  tarball. It's slower, but npm's cache makes repeats cheap, and one failure
  stays one line.
- Or keep one project, and check each package's `peerDependencies.agency-lang`
  against the tarball's version before installing. Report a mismatch as its
  own line ("peer range >=0.53.0 does not include 0.52.1"). That is also a
  useful finding in its own right.

Either way, a peer-range mismatch should count as a failure the known-broken
list can cover. It is a real "this package does not work with this
agency-lang".

## Should fix

### 4. PR 2 should load both `index.js` and the `"."` export, not one or the other

The plan loads `index.js` for Agency libraries and "its `main` entry" for
eval-daytona. Two problems:

- **eval-daytona has no `main`.** Its only entry is `exports["."]` →
  `dist/src/main.js`. Resolve the package by name
  (`import("@agency-lang/eval-daytona")`) instead of reading `main`.
- **For the Agency libraries, `index.js` and `"."` are different files.**
  For kokoro, lora, whisper-local and tesseract-local, `"."` is the
  TypeScript entry (`dist/src/speak.js`, `dist/src/agency.js`, ...).
  `index.js` imports from `dist/src/...` today, so loading it covers most of
  `"."`, but not all of it: a TypeScript user who imports the package by
  name can hit a file `index.js` never touches.

Loading every entry in `exports` is simple and needs no special case. That
means `import(name)` plus `import(name + "/index.js")` when the package
exports it.

### 5. In PR 3, drive the real stdlib calls through the front door instead of building bodies "the way the standard library builds it"

`localImageBody` is exported and pure, so the image case works as written.
The others do not have a body builder:

- `postVisionRequest` builds its body inline (`{ model, image, ...fields }`),
  and `fields` comes from each task's caller.
- Speech and embedding requests are built inside their own stdlib functions.

To follow step 1 as written, the test would have to copy each body by hand.
That is the drift this PR is meant to prevent: a hand-copied body passes
forever after the stdlib changes.

Most of these functions already take a `baseUrl` option (`postVisionRequest`
takes `network` and `options.baseUrl`). So call the real stdlib function
with `baseUrl` pointing at the front door, and let the fake upstream record
the body. That needs no refactor, and the test sees exactly what users send.

Two smaller points about PR 3:

- **Build the pool the way `agency local serve` does.** The bug in #1616
  sat on `plan.kind === "chat"`. If the test's pool sets `kind` by hand, it
  repeats what the planning code decides instead of testing it. Plan the
  served models from the `model_index.json` fixtures with the same planning
  function serve uses, so a wrong kind decision also fails the test.
- **"Arrives unchanged" (step 3) is stricter than the real requirement.**
  The door runs `applyRequestRules` on every request. Today non-chat kinds
  have `rules: null`, so step 3 holds. But a later, legitimate rule for
  image or vision requests would fail it even though nothing is broken.
  Step 4 (the real Python check accepts it) is the actual requirement. Keep
  "unchanged" only for embedding, which has no Python check.

Also, "controlnet" is not served by its own Python server. `localServe.ts`
sends the `controlnet` kind to the image server, and the ControlNet fields
are checked by `diffusersImageRules.check_request(..., controlnets_dir=...)`.
There is no separate "controlnet rules" file. The test case is a diffusers
image request with `controlnet` and `control_image` set, plus a
`controlnets_dir` fixture.

The three `check_request` functions also take different arguments:
`(rules, body, adapters_dir, controlnets_dir)`, `(rules, route, body)` and
`(family, speakers, body)`. So the Python call needs a small adapter for
each kind, not one generic call. Not a problem, but worth knowing when you
size the PR.

## Smaller points

- **External npm changes can turn unrelated PRs red.** There are two ways
  this happens:
  - Publishing lora 0.0.2 makes the `lora@0.0.1` entry stale, so every open
    PR fails until someone removes the entry.
  - A broken package published from outside the repo also fails every PR.

  Both are correct signals, but they land on whoever opens the next PR.
  Consider running the stale-entry rule ("listed version now loads / is no
  longer latest") as a warning on pull requests and a failure on the daily
  and main runs. Real breaks should still fail PRs.
- **The daily run's failure email goes to whoever last edited the `cron`
  line.** With one maintainer that's fine, but say so in the workflow
  comment so a silent red badge doesn't sit unnoticed.
- **Consider a job in `test.yml` instead of a new workflow.** `test.yml`
  already builds agency-lang. A separate workflow builds it a second time on
  every PR, about two minutes of CI. A separate workflow is still needed for
  the `schedule` trigger, but the PR half could reuse the existing build.
  Fine either way. Pick whichever keeps the YAML simpler.
- **`pnpm pack` on `packages/agency-lang`.** Its `files` list has
  `./scripts/hooks/postinstall.js`, which no longer exists, and there is no
  `postinstall` script, so `--ignore-scripts` loses nothing. Packing could
  warn or fail on the missing path, so check that when writing the script.
  If it does, fix the `files` entry rather than working around it in the
  script.
- **Install scripts.** Loading whisper-local on Linux with
  `--ignore-scripts` is safe: `loadAddon()` runs lazily, inside
  `transcribe()`, not at import time. Note that in the script, because a
  future package that loads a native addon at import time would fail on
  Linux for reasons unrelated to agency-lang.
- **Table in "Why".** eval-daytona is checkable today
  (`import("@agency-lang/eval-daytona")`). Worth filling in before the PR so
  the starting state is complete.

## Decisions

1. **Known-broken list vs. keeping the old path:** I agree with the list.
   Add one line of guidance for authors, though: `stdlib-lib/*` is in
   agency-lang's public `exports`, so moving a file there is a breaking API
   change for packages. When the shim is one re-export line, as
   `contained.js` → `fs.js` would have been, keep the shim for a release
   instead of adding a list entry. Save the list for breaks a shim can't
   cover.
2. **Daily run:** Yes. Only the daily run catches a broken package published
   to npm, and point 2 adds a second reason for it: the run against the
   released agency-lang.
3. **PR order:** 1, 2, 3 is right, with one change. Build PR 2's script
   before publishing lora 0.0.2, and use it (pointed at
   `agency-lang@0.52.1`) as the pre-publish check in point 2. Then PR 2 does
   not need to start with a lora entry. Keep 2 and 3 as separate PRs: they
   touch unrelated code and fail for unrelated reasons.
