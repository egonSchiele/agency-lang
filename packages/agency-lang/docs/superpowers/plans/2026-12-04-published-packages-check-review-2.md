# Re-review: Catching breaks between agency-lang and the packages built on it

This reviews the revised plan, checked against the worktree at `0e7ab6d8c`.
The first review is in `2026-12-04-published-packages-check-review.md`.

## Verdict

Every point from the first review is addressed, and the changes are good.
PR A is ready to build as written. PR B needs one change in how it
publishes. PR C has the right idea, but its table names the wrong speech
functions. The test also needs more setup than the plan says, because the
existing stdlib tests mock the very layer that puts the request on the
wire. Neither problem changes the overall plan.

## Checked and correct

- `test.yml` has a `node-build` job that runs the full `make` (line 128
  onward), so adding two steps after it works.
- The build scripts are as described. kokoro, lora and tesseract-local have
  `build: tsc && agency compile index.agency`. eval-daytona has `build: tsc`.
  whisper-local splits its build into `build:native` and `build:ts`. None of
  them has a `prepublishOnly` yet.
- `planTarget` is exported from `localServe.ts`. `modelPlanOf` (line 1353)
  isn't exported yet, as the plan says.
- Vision's tasks are `detections`, `tags`, `captions`, `embeddings`,
  `regions`. The plan's short names match one to one.
- `docs/dev/stdlib/` exists, so the "breaking a package" section has a home.

## Must fix

### 1. PR C: the speech row names the cloud functions

`_synthesizeSpeech` and `_transcribe` in `lib/stdlib/speech.ts` back the
**cloud** `std::speech.speak` and `transcribe` (their doc comments say so,
and they go through `ctx.llmClient` to a hosted provider). The function that
sends to the local speech server is **`_speakLocal`** (line 699, backing
`std::speech.speakLocal`). It reaches the door through `mlxBaseUrl()` with
`provider: "mlx"`.

`mlxSpeechRules.check_request` checks text-to-speech bodies only (text,
format, speed, voice, instructions). Local transcription doesn't go through
the speech server at all. So the speech row should be `_speakLocal` only,
and drop `_transcribe`.

### 2. PR C: "call the real stdlib function" needs a real client in the run, and the existing helpers mock it

`_generateImageLocal` and `_speakLocal` both call `currentRun()` and send
through `run.ctx.llmClient`:

- Image: `generateOne(run, ...)` → the client → the `mlx` image provider
  that `registerMlxImageProvider` installs into smoltalk → `mlxImage` in
  `mlxImage.ts`, which builds `localImageBody` and posts it.
- Speech: `speakClient(run)` → `client.speak(...)`.

The run-context helpers in `image.test.ts` and `speech.test.ts` set
`llmClient` to a mock (`{ image: imageImpl }`, `client`). Copy them and
nothing reaches the door: the test passes and checks nothing.

So PR C needs a run whose `llmClient` is the real default client, with the
mlx providers registered the way `runtime/providerModules.ts` does it, and
whose host is `nodeHost()`. The plan should name how it gets one. Two
options:

- **Build the context the runtime builds.** Use whatever `RuntimeContext`
  (`runtime/state/context.ts`) uses for `_llmClient`, plus
  `registerMlxImageProvider`, inside `withRun`. It's fast, but it repeats a
  little of the runtime's wiring.
- **Compile and run a tiny `.agency` program per kind**, with
  `generateImageLocal(...)`, `speakLocal(...)` and so on. That's the path
  users take, with no wiring to copy. It's slower (a compile per program),
  but there are only five.

I'd lean toward the second. It also covers the `std::` wrapper's own
argument handling, and it can't quietly drift to a mock. Either way, add
one sanity check: the fake upstream received exactly one request. That
catches a test that silently stopped reaching the door.

The same applies to embedding. `_embedTexts` sends through the run's client
with `baseUrlForEveryProvider(baseUrl)`. It takes the base URL as an
argument, not from `mlxBaseUrl()`, so the embedding case has to pass the
door's URL explicitly.

### 3. PR C: `MLX_BASE_URL` loses to a config file on a developer's machine

`mlxBaseUrl()` checks the client config's `baseUrl.mlx` **before**
`MLX_BASE_URL`. That config comes from `defaultAliasTarget()`, which looks in
the project root found from `cwd`, else `~/agency.local.json`.

In CI there is no such file, so the env var wins. But on a machine whose
config sets `client.baseUrl.mlx` to a real local server, the test would send
its requests there instead of to the door. That's a confusing failure, or
worse, a pass against real models.

Run the test with `cwd` set to a temp project (with an empty config), or
`HOME` set to a temp dir, so the env var is the only thing that applies.
Image and speech take no explicit base URL, so isolating the config is the
only fix.

### 4. PR B: `prepublishOnly` rebuilds `index.js` at publish time, so you'd publish a file you didn't check

The new `prepublishOnly` runs `pnpm run build`. For lora, kokoro and
tesseract-local (and `build:ts` for whisper-local), that also runs
`agency compile index.agency`. That rewrites `index.js` when you publish,
after steps 2 to 4 checked the committed one. Two problems:

- What ships is a fresh compile, made by whatever compiler is on main at
  publish time. If main has moved since step 4, the checked file and the
  published file differ. That is the exact gap step 4 exists to close.
- The plan's "Not doing" section says the compiled module id depends on
  where the build ran. A publish-time compile reopens that question for
  every future publish.

Pick one:

- **Publish the tarball step 4 checked:** `pnpm publish <tarball>` (or
  `npm publish <tarball>`). npm doesn't run lifecycle scripts when
  publishing a tarball, so what you checked is byte-for-byte what ships.
  Change lora's `make publish` to do that. This is my recommendation: it
  turns "check, then publish" into one fixed sequence.
- **Or have `prepublishOnly` run `tsc` only.** It builds `dist/`, which is
  gitignored and the real failure in lora 0.0.1, and leaves the committed,
  checked `index.js` alone. The plan's own guard ("commit `index.js` from
  step 1") then also holds for what ships.

The second is the minimum. The first is better.

## Should fix

### 5. PR order: say which PR merges when

"A, then B" is the order you write them, but not the order they merge:

- PR A's CI is red until lora 0.0.2 is on npm.
- Publishing lora 0.0.2 comes from PR B.
- PR B's step 4 runs PR A's script, which isn't on main yet.

So B is either stacked on A or run with the script from A's worktree, and
lora is published from B's branch or after B merges. Write down the order
you mean. I'd suggest: open A; build B on A's branch; merge B; publish lora
0.0.2; A turns green; merge A. That way nothing is published from an
unmerged branch. Also mention it in A's description, so a red A is
expected, not alarming.

### 6. PR A: don't hand-roll semver for the peer-range message

The example output, `peer range >=0.53.0 does not include 0.52.1`, reads as
if the script evaluates the range itself. With Node built-ins only, that
means writing a semver matcher. There's no need: npm has already decided.
When `npm install` fails with ERESOLVE, print the package's
`peerDependencies.agency-lang` (from `npm view <pkg>@<ver>
peerDependencies --json`, or the installed tarball's `package.json`) next
to the chosen agency-lang version, and say npm refused it. Same line, no
semver code.

## Small

- The image function is `_generateImageLocal` in TypeScript and
  `generateImageLocal` in `std::image`. The table says `generateImageLocal`,
  which is fine if PR C goes the `.agency`-program route from point 2.
  Otherwise use the TypeScript name.
- `lib/local/calls.ts` also builds `localImageBody` (line 142), a second way
  image requests reach the door, used by the `agency local` CLI. If that's a
  path users hit, add a row for it, or say why it's covered.
- Daily run: the second invocation installs the released agency-lang from
  npm, so it doesn't need main's build. Running both in the same job is
  still simplest. Just don't read the `make` step as being for both.
- Stale entries warn on PRs and fail on main. Spell out how the script tells
  the two apart: a `--stale=warn|fail` flag that the workflow sets from
  `github.event_name`, instead of the script reading GitHub env vars itself.
