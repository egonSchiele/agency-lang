# Third review: Catching breaks between agency-lang and the packages built on it

This reviews the plan as revised after `...-review-2.md`, checked against the
worktree at `0e7ab6d8c`.

## Verdict

Nearly there. PR A is ready to build. The merge-order pushback is right
(see below). PR B's new `make publish` is the right idea but has two gaps:
it doesn't build `dist/` any more, and nothing stops it publishing an
`index.js` that tests rewrote. PR C's switch to a real `agency run` is
right, but the child will hit interrupts with no policy to answer them,
and two of the fake replies need correcting. Each fix is a few lines in
the plan.

## Accepted: the merge order

You're right. Once lora's `make publish` calls A's script, B can't merge
before A, and an A that is green from the start (one known-broken entry)
is better than an A that waits on npm. The cost is the follow-up PR, and
that's small.

One suggestion: make the follow-up part of the publish steps ("publish,
then open the one-line PR"), not something to remember later. From
publish until it merges, every push to main and every daily run fails on
the stale entry.

## Must fix

### 1. PR C: the child process raises interrupts, and nothing answers them

`agency run` uses the real `std::` wrappers, so the effects they raise
come with them:

- all five vision functions raise `std::vision` (`stdlib/vision.agency`,
  lines 169–292);
- `speakLocal` raises `std::localSpeech` (`stdlib/speech.agency:288`);
- the controlnet case reads `controlImage` from disk, so expect a file-read
  effect there too.

With no policy, the child either waits for an answer on stdin or refuses.
If it refuses, step 5 ("exactly one request per call") catches it and the
test fails for an unrelated reason. If it waits, the test hangs until the
60-second timeout.

Give the child `AGENCY_RUN_POLICY`, the same way Chisel's server does and
`budgetRun.spawn.test.ts` already does in this repo:

- approve exactly the effects the program raises (`std::vision`,
  `std::localSpeech`, and whatever the control-image read raises);
- add a `"*": reject` rule, so a new effect added later fails the test
  clearly instead of hanging it.

To find the full list, run the program once with only the `"*": reject`
rule and read the rejections.

### 2. PR B: `make publish` packs whatever `dist/` happens to be on disk

The new target is `rm`, `pnpm pack`, check, `npm publish <tarball>`. It
never builds. The plan says `prepublishOnly` (`tsc`) covers "someone
publishes from the folder", but `npm publish <tarball>` runs no lifecycle
scripts (that's why the tarball approach was chosen), so `prepublishOnly`
never runs on this path either.

The plan says "After B merges, you run `make -C packages/lora publish`
from main." If you have pulled main but not rebuilt, this ships an old
`dist/`. The load check won't catch it if the old `dist/` still loads. That
is the lora 0.0.1 bug again, in a form the check can't see.

Run `tsc` (only `tsc`, not the `index.agency` compile) at the start of the
target:

```make
publish:
	pnpm exec tsc
	git diff --exit-code -- index.js
	rm -f *.tgz
	pnpm pack
	...
```

### 3. PR B: nothing stops it publishing an `index.js` that tests rewrote

Step 4 of "Before you publish" checks, by hand and once, that the tests
left `index.js` alone. But `make publish` runs later, from main, maybe
after you've run the tests again. Kokoro's tests rewrite `index.js`, and
`pnpm pack` packs the working copy, not the committed file.

The `git diff --exit-code -- index.js` line above turns that check into a
guard. The target refuses to publish an `index.js` that differs from the
committed one. It's one line, and it covers the actual kokoro mistake.

## Should fix

### 4. PR C: speech's fake reply should be PCM, not a WAV

`_speakLocal` asks the server for `format: "pcm"` (`speech.ts`, around line
723), then wraps or encodes the result itself. So the fake upstream should
answer with a few raw PCM bytes. A WAV file would end up as a WAV header
inside the output.

Also, call `speakLocal` with `format: "wav"` and the default speed of 1.
`needsFfmpeg` is true for mp3, m4a, or any speed other than 1, and the unit
test job has no ffmpeg (that's `speech-ffmpeg.yml`).

### 5. PR C: the temp project's config can't be empty, because controlnet needs one setting

The plan isolates the child with a temp `cwd` and `HOME`, which is right.
But the controlnet case depends on `client.controlnetsDir`. The stdlib
reads it from config (`configuredFolder("controlnetsDir", ...)` in
`localModels.ts`), and the Python check needs the same folder as
`controlnets_dir`. So the temp project gets a config with exactly
`client.controlnetsDir` set to the test's ControlNet fixture, and no
`baseUrl`. Say that, so nobody "fixes" the config to empty and loses the
controlnet case.

### 6. PR A / PR B: say what `--package` checks, and where the script lives

- **Scope.** With `--package <tarball>`, does the script check only that
  package, or every package with that one swapped in? For `make publish`
  it should be only that one, with the stale-entry rule off. Otherwise
  publishing lora can fail because of some other package's problem, or a
  stale entry that has nothing to do with lora.
- **Location.** There is no `scripts/` at the repo root. The commands
  (`node scripts/...` next to `--package ../lora/...`, and
  `../agency-lang/scripts/...` from `packages/lora`) only make sense if the
  script, and the known-broken JSON, live in `packages/agency-lang/scripts/`
  next to `generate-version.mjs` and friends. Write the full path once, so
  the workflow steps get the right `working-directory`.

### 7. PR B: the publish target can't actually be dry-run, and it leaves a tarball behind

- Step 5 calls for "a dry run of the new publish target (with
  `npm publish --dry-run`)", but the target runs plain `npm publish`. Add
  `NPM_PUBLISH_FLAGS ?=` to the target and use
  `make publish NPM_PUBLISH_FLAGS=--dry-run`, so the dry run is the real
  target and not a hand-typed copy of it.
- `*.tgz` isn't in `.gitignore`. After a publish, `packages/lora/*.tgz` is
  an untracked file waiting to be committed by `git add -A`. Delete it at
  the end of the target, or add `packages/*/*.tgz` to `.gitignore`. Better
  to do both.

## Small

- Kokoro's current target is `publish: all`, so it builds first. The new
  target drops that. Fixing point 2 covers it. Just make sure kokoro's
  rewrite gets the `tsc` line, and not a copy of the old `all` dependency,
  which would recompile `index.js`.
- tesseract-local has no `publish` target today. The plan adds one, which
  is fine. Note that it doesn't publish until someone decides to.
- PR C: reuse `runAgency` and `makeTempDir` / `removeTempDir` from
  `lib/cli/cliSpawnTestHelpers.ts`. They already run `agency run` in a temp
  folder with a custom env, and set a 60-second timeout.
- The "What changed after the review" list still says "`prepublishOnly`
  added to the five packages that ship `dist/`", which the later section
  changes to `tsc` only. It reads as if both are true. Adding "(now `tsc`
  only, see below)" fixes it.
