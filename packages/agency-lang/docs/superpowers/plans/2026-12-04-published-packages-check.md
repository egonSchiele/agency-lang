# Catching breaks between agency-lang and the packages built on it

Revised after the review in `2026-12-04-published-packages-check-review.md`.
What changed is listed at the end.

## Why

Upgrading Chisel from 0.26.1 to 0.52.1 hit three bugs that agency-lang's CI
did not catch.

1. **A published package stopped loading.** `@agency-lang/kokoro` 0.1.1
   imports `agency-lang/stdlib-lib/contained.js`. A later agency-lang change
   moved `_realTarget` to `stdlib-lib/fs.js` and deleted `contained.js`. Any
   program that imports `pkg::@agency-lang/kokoro` then failed at load time:

   ```
   Error [ERR_MODULE_NOT_FOUND]: Cannot find module '.../agency-lang/dist/lib/stdlib/contained.js'
   ```

   `kokoro.yml` only runs when `packages/kokoro/**` changes, so the change
   that deleted the file never ran it. Even when it runs, it builds kokoro
   from source, which had been fixed. Nothing tests the copy on npm, which
   is the one users install.

2. **`agency local serve` broke every local image request.** The front door
   added `max_tokens` to every request, and the image server refuses fields
   it does not take. Fixed in #1616. The tests used a fake upstream that
   accepts anything, so nothing compared what the door forwards with what
   the real Python servers accept.

3. **Chisel still passed `--image` to `agency local serve`.** The flag was
   removed on purpose in 0.29, and the changelog says so. This was Chisel's
   bug, and no agency-lang test should catch it. It is out of scope here.

While planning this I ran check 1 below by hand. It already finds another
broken package: **`@agency-lang/lora` 0.0.1 on npm fails to load on 0.52.1,
for the same reason as kokoro**. Its `dist/src/agency.js` imports
`stdlib-lib/contained.js`. Every other published package loads:

| package | on npm | loads on 0.52.1 |
| --- | --- | --- |
| email | 0.0.1 | yes |
| eval-daytona | 0.0.1 | yes |
| github | 0.1.1 | yes |
| kokoro | 0.1.2 | yes (0.1.1 did not) |
| lora | 0.0.1 | **no** |
| mcp | 0.0.6 | yes |
| web-fetch | 0.0.2 | yes |
| whisper-local | 0.0.5 | yes |
| tesseract-local | not published | skipped |

## The plan: three PRs

### Merge order

1. **PR A: the published-packages check** (script and CI). It starts with
   one entry in the known-broken list, `@agency-lang/lora@0.0.1`, so it is
   green and can merge first.
2. **PR B: lora 0.0.2**, branched from main after A merges. Its
   `make publish` runs A's script, so it needs A on main. After B merges, you
   run `make -C packages/lora publish` from main. Nothing is published from
   an unmerged branch.
3. **A one-line follow-up** removes the lora entry, as the last step of
   publishing: publish, then open the PR at once (tell me it's out and I'll
   open it). From the publish until it merges, every push to main and every
   daily run fails on the stale entry, so it should not wait.
4. **PR C: the front-door contract test.** Independent of A and B; it can
   merge any time.

The review suggested the opposite order (B merged first, then publish, then
A turns green). That doesn't work once lora's `make publish` calls A's
script: B would merge a publish target that calls a script not yet on
main. The one-entry list costs a one-line follow-up, and no PR sits red
waiting for npm.

### PR A: load every published package with a given agency-lang

**What it checks.** For each package in `packages/` that is published on
npm, install its latest version from npm next to a given agency-lang, and
load every entry the package exports:

- `import("@agency-lang/<name>")`, the `"."` export. For kokoro, lora,
  whisper-local and tesseract-local that is the TypeScript entry
  (`dist/src/...`). For eval-daytona it is the only entry. Resolving by name
  means no special case for packages without `main`.
- `import("@agency-lang/<name>/index.js")` when the package exports it. This
  is the file a program loads for `import { speak } from "pkg::@agency-lang/kokoro"`.

It needs no models. It would have failed on the PR that deleted
`contained.js`.

**The script.** `packages/agency-lang/scripts/check-published-packages.mjs`,
next to `generate-version.mjs`, Node built-ins only. The known-broken list
sits beside it, at
`packages/agency-lang/scripts/published-packages-known-broken.json`. There
is no `scripts/` at the repo root. The workflow steps run with
`working-directory: packages/agency-lang`.

```
# from packages/agency-lang
node scripts/check-published-packages.mjs                         # the agency-lang in this checkout
node scripts/check-published-packages.mjs --agency-lang 0.52.1    # a released version from npm
node scripts/check-published-packages.mjs --agency-lang 0.52.1 --package ../lora/agency-lang-lora-0.0.2.tgz
```

1. **Which agency-lang.** By default it runs `pnpm pack` on the built
   `packages/agency-lang`. With `--agency-lang <version>` it uses that
   version from npm. (Packing works today: the stale
   `./scripts/hooks/postinstall.js` entry in `files` causes no warning.)
2. **Which packages.** Every `packages/*/package.json` that is not
   `private`, at its latest version on npm (`npm view <name> version`). A
   package npm has never seen (tesseract-local) is skipped, with a line
   saying so. `--package <tarball>` checks **only** that tarball, with the
   stale-entry rule off. That is how `make publish` checks a package before
   it ships, and it means publishing lora cannot fail because of another
   package's problem or an unrelated stale entry.
3. **One temp project per package**, holding that package at its exact
   version and the chosen agency-lang, installed with
   `npm install --ignore-scripts`. Separate projects keep one package's
   failure on one line. If a package's peer range leaves out the chosen
   agency-lang, npm refuses the install (ERESOLVE), and the script reports
   it as that package's failure. The script does not evaluate the range
   itself, so there is no semver code. It prints the package's
   `peerDependencies["agency-lang"]` (from the package's `package.json`)
   next to the chosen agency-lang version, and says npm refused it:

   ```
   @agency-lang/foo 1.0.0    FAILS  npm refused the install: peer agency-lang ">=0.53.0", installing 0.52.1
   ```

   npm still installs peers itself, so mcp gets its `zod ^4`. Exact versions
   matter: pnpm's release-age gate quietly picked kokoro 0.1.1 and
   whisper-local 0.0.4 when I tried this a few hours after their releases.
   The npm cache makes the repeated installs cheap.
4. **Load each entry** in its own `node` process and print one line per
   package:

   ```
   @agency-lang/email 0.0.1          loads
   @agency-lang/lora 0.0.1           FAILS  Cannot find module '.../stdlib/contained.js'
   @agency-lang/tesseract-local      not on npm, skipped
   ```

   Install scripts stay blocked, as in `kokoro.yml`. This is safe today
   because whisper-local loads its native addon only inside `transcribe()`,
   not on import. A comment in the script says so: a future package that
   loads a native addon on import would fail here for reasons that have
   nothing to do with agency-lang.

**When a change breaks a package on purpose.** `stdlib-lib/*` is in
agency-lang's public `exports`, so moving a file there is a breaking change
for packages.

- **When one re-export line fixes it, keep the shim.** `contained.js`
  re-exporting from `fs.js` would have been one line. Remove the shim
  after a release, once the packages are republished.
- **For breaks a shim can't cover, use a known-broken list.** The
  new package cannot be published until agency-lang is released, so without
  a way out that PR could never pass. The list is
  `scripts/published-packages-known-broken.json`:

  ```json
  {
    "@agency-lang/foo@1.0.0": "uses bar(), removed in 0.53. Republish after 0.53 is out."
  }
  ```

  A listed version that fails is reported but does not fail the job. The
  breaking PR adds the entry, so the break shows up in review.

This guidance goes in the script's failure message and in a short section
in `docs/dev/stdlib/`.

**Stale entries.** An entry is stale when its version now loads or is no
longer the latest. On pull requests a stale entry is a warning, so a
package someone just published does not turn every open PR red. On pushes
to main and in the daily run it is a failure, so the list gets cleaned up.
A real break still fails pull requests. The script takes
`--stale=warn|fail` (default `fail`), and the workflow sets it from
`github.event_name`. The script reads no GitHub variables itself.

**Where it runs.**

- **Pull requests and pushes to main:** two steps added to the existing
  `node-build` job in `test.yml`, after its `make`, so agency-lang is not
  built twice. No path filter: the change that breaks a package is usually
  outside `packages/<name>`.
- **Daily:** a small `published-packages.yml` with only a `schedule`
  trigger. One job builds main (`make`, needed only by the first run) and
  runs the script twice:
  - against main's agency-lang, which catches a broken package published
    to npm (that changes nothing in the repo, so no PR would catch it);
  - against the latest released agency-lang (`--agency-lang $(npm view
    agency-lang version)`), which catches a package whose peer range promises
    a release it does not work with. An example: built against main, using a
    `stdlib-lib` export added after the release.

  A comment on the `cron` line says that GitHub emails failures to whoever
  last edited that line.

### PR B: lora 0.0.2, rebuilt for agency-lang 0.52

The broken file is `dist/src/agency.js`, built from `src/agency.ts` by
`tsc`. `dist/` is gitignored, and nothing runs the build before
`make publish`. lora's source on main is already fixed, so this is a
rebuild, a version bump, and a publish step that ships exactly what was
checked.

**The PR:**

- lora's version becomes 0.0.2, and its peer dependency `agency-lang
  >=0.52.1`.
- `index.js` is rebuilt from `packages/lora` and committed as built, not as
  lora's tests may rewrite it (the kokoro mistake).
- **`make publish` builds, checks, and publishes one tarball.** For lora,
  and the same for the other Agency libraries that publish a `dist/`
  (kokoro, whisper-local, tesseract-local):

  ```make
  NPM_PUBLISH_FLAGS ?=

  publish:
  	pnpm exec tsc
  	git diff --exit-code -- index.js
  	rm -f *.tgz
  	pnpm pack
  	node ../agency-lang/scripts/check-published-packages.mjs \
  	  --agency-lang $$(npm view agency-lang version) --package $$(ls *.tgz)
  	npm publish $$(ls *.tgz) --access public $(NPM_PUBLISH_FLAGS)
  	rm -f *.tgz
  ```

  Line by line:

  - `tsc` rebuilds `dist/`, the part that was stale in lora 0.0.1. Only
    `tsc`: the `index.agency` compile is not run, so `index.js` stays the
    committed, checked file.
  - `git diff --exit-code -- index.js` refuses to publish an `index.js`
    that differs from the committed one, such as one a test run rewrote.
    That is the kokoro mistake, turned into a guard.
  - The check loads the tarball against the latest **released**
    agency-lang, because that is what the peer range promises. A package
    that needs an unreleased agency-lang fails here, which is right:
    publish it after the release.
  - `npm publish <tarball>` runs no lifecycle scripts (checked with a dry
    run: publishing a tarball ran none, publishing the folder ran
    `prepublishOnly`, `prepack` and `publish`). So what ships is byte for
    byte what the check loaded.
  - `make publish NPM_PUBLISH_FLAGS=--dry-run` runs the real target
    without publishing.
  - The tarball is deleted at the end, and `packages/*/*.tgz` goes into
    `.gitignore`, so a failed run leaves nothing to commit by accident.

  kokoro's target today is `publish: all`, which recompiles `index.js`;
  the new target drops the `all` dependency. tesseract-local gets a
  `publish` target for the first time; that does not publish it until
  someone decides to.
- **`prepublishOnly` runs `tsc` only**, in those four packages and in
  eval-daytona, for anyone who publishes from the folder instead of
  through `make publish`. It never recompiles `index.js`.

**Before you publish**, in the PR:

1. `make -C packages/agency-lang`, then `make -C packages/lora` (`tsc`, and
   recompile `index.js`).
2. `grep -rc contained packages/lora/dist packages/lora/index.js` counts 0;
   `index.js` has no `Users/`; its module id is `index.agency`.
3. `pnpm pack --dry-run` lists `dist/src/agency.js`.
4. lora's tests pass, and `index.js` is unchanged after them.
5. `make -C packages/lora publish NPM_PUBLISH_FLAGS=--dry-run` passes:
   lora 0.0.2 loads against the released 0.52.1, and npm would ship the
   tarball.

After B merges: `git pull`, `pnpm install`, then
`make -C packages/lora publish` from main. Then the follow-up PR.

### PR C: the front door forwards what the Python servers accept

**What it checks.** For each kind of local model other than chat, the
request users send arrives at the door, the door forwards it, and the real
Python server would accept it:

| kind | request sent by | Python check |
| --- | --- | --- |
| image | `std::image` `generateImageLocal` | `diffusersImageRules.check_request(rules, body, adapters_dir, controlnets_dir)` |
| controlnet | `generateImageLocal` with `controlnet` and `controlImage` | the same, with a `controlnets_dir` fixture |
| image (TypeScript API) | `generateImage` from `agency-lang/local` (`lib/local/calls.ts`), called with `baseUrl` set to the door | the same as image |
| vision | `std::vision` `detectObjects`, `tagImage`, `captionImage`, `embedImage`, `findRegions` | `visionRules.check_request(rules, route, body)` |
| speech | `std::speech` `speakLocal` | `mlxSpeechRules.check_request(family, speakers, body)` |
| embedding | `std::embedding` `embed`, with `baseUrl` set to the door | none; the body must arrive unchanged |

Local transcription does not go through the speech server, so it is not in
the table. `speak` and `transcribe` in `std::speech` are the hosted
versions.

**How.**

1. **Serve the models the way `agency local serve` does.** Temp model
   folders hold the `model_index.json` fixtures the tests already have.
   They go through serve's own planning: `planTarget`, then
   `modelPlanOf`, which this PR exports. So the `kind` that decided
   #1616's bug comes from the real planning code, not from the test.
2. **Start the real front door** with 16384 as the token limit, as serve
   uses, over a fake upstream. It records each request, and answers with
   the smallest reply the stdlib accepts for that route: a 1x1 PNG for
   images, a few bytes of raw PCM for speech (`_speakLocal` asks for
   `format: "pcm"` and wraps it itself), and the JSON shapes vision and
   embedding return.
3. **Send the requests the way users do.** The test compiles and runs one
   small `.agency` program with `agency run`, in a child process, that
   calls each `std::` function in the table and prints each result. This
   goes through the real runtime: the run's real LLM client, the mlx
   providers it registers, and the `std::` wrappers' own argument handling.
   The existing helpers in `image.test.ts` and `speech.test.ts` swap in a
   mock client, so a test built on them would never reach the door. One
   program means one compile. The `agency-lang/local` case is a direct
   TypeScript call in the test itself. `speakLocal` is called with
   `format: "wav"` and speed 1: mp3, m4a, or any other speed needs ffmpeg,
   which the unit-test job does not have (`speech-ffmpeg.yml` covers that).
   The child runs through `runAgency`, `makeTempDir` and `removeTempDir`
   from `lib/cli/cliSpawnTestHelpers.ts`, which already run `agency run` in
   a temp folder with a custom env and a 60-second timeout.
4. **Point the program at the door, and at nothing else.**
   `mlxBaseUrl()` reads the config file's `client.baseUrl.mlx` before
   `MLX_BASE_URL`, and the config comes from the project root found from
   `cwd`, else `~/agency.json`. On a developer's machine that could
   send the test's requests to a real server. So the child runs with `cwd`
   set to a temp project, `HOME` set to a temp folder, and `MLX_BASE_URL`
   set to the door. `embed` and the TypeScript API take the door's URL as
   an argument.

   The temp project's `agency.json` is not empty: it sets exactly
   `client.controlnetsDir`, to the test's ControlNet fixture folder, and no
   `baseUrl`. The stdlib finds ControlNets through that setting, and the
   Python check gets the same folder as `controlnets_dir`. Without it the
   controlnet case has nothing to load.
5. **Answer the program's interrupts with a policy.** The real `std::`
   wrappers raise their effects: `std::vision` for all five vision calls,
   `std::localSpeech` for `speakLocal`, and a file read for the control
   image. With nothing to answer them, the child would wait on stdin until
   the timeout. So it runs with `AGENCY_RUN_POLICY`, as Chisel's server
   does and `budgetRun.spawn.test.ts` already does here: approve exactly
   the effects the program raises, then `"*": reject`, so an effect added
   later fails the test with a clear rejection instead of hanging it. The
   list is found by running the program once with only the reject rule and
   reading the rejections.
6. **Check that each call reached the door:** the fake upstream got exactly
   one request per call, on the expected route. A test that silently stops
   reaching the door fails here instead of passing with nothing checked.
7. **Give each recorded body to the real Python check**, through a small
   adapter per kind, since the three `check_request` functions take
   different arguments. Expect it to accept the body.

The requirement is that the server accepts what arrives, not that the
door changes nothing. So "arrives unchanged" is checked only for embedding,
which has no Python check. A later rule that legitimately reshapes image
requests will not break the test.

**Where it lives.** `lib/cli/localServeContract.test.ts`, in the normal
unit tests. It calls `python3` the way `diffusersImageServer.test.ts`
does, and skips the Python half when there is none. CI already installs
Python for the unit tests. Expect a few seconds, most of it the one
compile.

## Not doing

- **Running real models in CI** (image, Kokoro, Whisper) on every PR. They
  are gigabytes, diffusers needs a Mac GPU, and the checks above catch
  these bugs without them.
- **Checking that `index.js` matches a fresh build.** Worth adding, but not
  until the compiler stops putting the current folder into the module id
  (the `module-id-root` work). Until then the result depends on where the
  build ran, and kokoro's own tests rewrite `index.js` when they run.
- **Compiling a program that imports each package through `pkg::`.** That
  would catch a published `index.agency` the new compiler can't read, but
  it needs one exported name per package to maintain. Loading catches the
  bugs seen so far.

## Decisions (settled in review)

1. A one-line shim when one fixes the break, and the known-broken list
   otherwise.
2. A daily run, against main and against the latest release.
3. A, then B, then a one-line follow-up after lora is published; C
   separate and independent. See "Merge order" for why this differs from
   the second review's suggestion.

## What changed after the review

- PR order: the check comes first and is used to check lora before it is
  published.
- lora: the broken file is `dist/`, not `index.js`. The PR spells out the
  build and checks it before publishing. `prepublishOnly` added to the
  five packages that ship `dist/` (now `tsc` only; see the later lists).
- The script takes `--agency-lang` and `--package`. The daily run also
  checks against the latest release, for packages whose peer range promises
  too much.
- One temp project per package, so a peer conflict is one package's failure.
- Loads the `"."` export and `index.js`, both by package name.
- Stale list entries warn on pull requests and fail on main and daily.
- The PR job reuses `test.yml`'s build. The daily run is its own small
  workflow.
- PR C calls the real stdlib functions through `MLX_BASE_URL`, plans
  models with serve's own planning code, and requires the Python check
  to pass rather than an unchanged body. Controlnet goes through the
  diffusers check with a `controlnets_dir`.
- eval-daytona checked: it loads.

## What changed after the second review

- Merge order written out. A merges first with one known-broken entry, so
  B's publish target can call A's script from main.
- PR B publishes the tarball it checked (`make publish`: pack, check
  against the released agency-lang, `npm publish <tarball>`).
  `prepublishOnly` runs `tsc` only and never recompiles `index.js`.
- PR A: no semver code. On a refused install it prints the peer range
  next to the version and says npm refused it. `--stale=warn|fail` is a
  flag the workflow sets.
- PR C: speech is `speakLocal`; transcription is out. Requests go through
  one `.agency` program run with `agency run`, so the real client and
  providers are used, not the mocks from the existing tests. The child runs
  in a temp project with a temp `HOME`, so no config file can redirect it.
  Each call must reach the door exactly once. Added rows for
  `agency-lang/local`'s `generateImage` and for `embed`, which take the
  door's URL as an argument.

## What changed after the third review

- PR C: the child gets `AGENCY_RUN_POLICY`, approving exactly the effects
  the program raises, with `"*": reject` so a new effect fails instead of
  hanging. Speech's fake reply is raw PCM, and `speakLocal` is called with
  `wav` at speed 1 so no ffmpeg is needed. The temp project's `agency.json`
  sets `client.controlnetsDir` and nothing else. The child runs through the
  helpers in `cliSpawnTestHelpers.ts`.
- PR B: `make publish` runs `tsc` first, refuses an `index.js` that differs
  from the committed one, takes `NPM_PUBLISH_FLAGS` so the dry run is the
  real target, and deletes its tarball. `packages/*/*.tgz` is gitignored.
- PR A: the script and the known-broken list live in
  `packages/agency-lang/scripts/`. `--package` checks only that tarball,
  with the stale-entry rule off.
- The lora follow-up is the last step of publishing, not a later chore.

## As built

Where the code differs from the plan above:

- **The policy goes in with `--policy <file>`, not `AGENCY_RUN_POLICY`.**
  `agency run` clears an inherited `AGENCY_RUN_POLICY` and sets its own, so
  the variable never reaches the program.
- **The child's `agency.json` is empty.** `generateImageLocal` sends only
  the ControlNet's name and never reads `client.controlnetsDir`; only the
  Python check needs the folder, and it checks the name, not the folder.
- **The test is `lib/cli/localServeContract.spawn.test.ts`**, after the
  other tests that run the built CLI.
- **What it catches, checked by undoing #1616:** the image requests and all
  five vision routes are refused for `max_tokens`. The speech check does
  not refuse unknown fields, so for speech the no-length assertion is the
  guard.
- **One PR instead of three**, at your request. lora 0.0.1 is in the
  known-broken list, and the follow-up that removes it comes after 0.0.2
  is published.
