# Roadmap: what has to change before untrusted Agency code is safe to run

Read `goal.md` first; this document is the list of gaps between the code
today and that goal. Each entry says what is wrong, how to see it, and what
the fix looks like. Tick entries off here as they merge, and add new ones
when a fresh hole is found. Every entry that has a GitHub issue links it.

The entries are grouped by which part of the argument in `goal.md` they
break. Within a group they are in the order to do them.

## A. The only door is the standard library

### A1. Pure Agency code can reach any JavaScript global (#971)

**Layer 1 (the bind-check) DONE** — `jsGlobals: "sandbox"`, `SANDBOX_JS_GLOBALS`,
and `checkSandboxNames` refuse free identifiers, `new` callees, the
constructor/prototype walk (best-effort), tag arguments, and default values;
see `docs/dev/compiler/agency-only-bound-names.md`.

**Layer 2 (disable code-generation-from-strings) — shipped.**
`agency run --agency-only` spawns the child Node process with
`--disallow-code-generation-from-strings` (`agencyOnlyNodeFlags` in
`lib/runtime/agencyOnly.ts`), so `eval`, the `Function` constructor, and a
constructor walk through a runtime-computed key (`m[a + b]` where `a + b` is
`"constructor"`, which layer 1's syntactic check cannot see) all throw
`EvalError`. `agency test --agency-only` and the children of `std::agency.run`
(`buildForkOptions`, `lib/runtime/childStart.ts`) carry the flag too. The program that
`agency debug` runs does not: it shares the CLI's process, which has already
started.

Child programs get the same checks as their parent, in both layers (#974). A
program cannot get around them by editing the compiled record: `compile`
signs it, and `run()` refuses one that changed (#1366; see "Compiled
programs" in `docs/dev/runtime/checkpoint-integrity.md`). `setEnv` refuses
the variables that load code into a child, such as `NODE_OPTIONS`
(`PROTECTED_VARIABLES` in `lib/constants.ts`).

The flag is not a full ban on generating code: `vm.runInThisContext` and
`vm.Script` still run under it. Reaching `vm` needs `require` or
`getBuiltinModule`, which layer 1 refuses by name, so there is no path today —
but layer 3 should not assume the flag alone closes every route to new code.

Layer 3 (freeze intrinsics) partly shipped. The attack was: a program replaces
a built-in method, such as an array's `some`, for the whole process, by
building the name `__proto__` at run time, and every check that runs in that
process — the policy and the signature check included — could then be affected.
An `--agency-only` child now runs with Node's `--frozen-intrinsics`
(`agencyOnlyNodeFlags`), which freezes the language's own objects and
prototypes, and the runtime freezes the `AgencyFunction` class and its
prototype as well, since every function a program holds walks to both. Still
open under this item, so do NOT mark it done: freezing each `AgencyFunction`
instance (a program can still swap the `_fn` of any function it holds, the
stdlib's included, and write to nested fields such as `markers`), Node's own
classes and the global bindings (`Buffer`, `process`, `globalThis.Array = …`
stay writable; no route to them is known), and the Compartment facade that would also stop a program *reading* a
capability off a runtime object. See `docs/dev/security/hardening/README.md`,
Layer 3. The freeze design is `docs/superpowers/plans/2026-12-25-freeze-intrinsics-layer3.md`.

<https://github.com/egonSchiele/agency-lang/issues/971>. An identifier the compiler does not know is emitted verbatim, so
`process.env.HOME`, `process.getBuiltinModule("fs")`, `fetch(...)`,
`eval("...")`, and `globalThis` all work from pure Agency, with no interrupt,
under `--agency-only --reject '*'`. The typechecker's AG4004 is a warning,
`run` ignores warnings, and it only inspects calls, so `process.env` gets no
diagnostic at all.

Fix, in three layers, cheapest first:

1. **Bind-check under `--agency-only`.** Every free identifier must resolve
   to an Agency declaration, an import, the `std::index` prelude, or a
   short reviewed allowlist of pure intrinsics (`Math`, `JSON`, `Number`,
   `String`, `Array`, `Object`, `Set`, `Map`, `Date`, `parseInt`, ...).
   Anything else is a compile error, for value accesses as well as calls.
   This also covers every name the import template puts in scope
   (`readFileSync`, `writeFileSync`, `__process`, `path`, `os`, `z`,
   `smoltalk`), since none of them is Agency-bound. Two positions a plain
   bind-check misses, both found by review and both in scope for this layer:
   the callee of a `new` expression (`new Function(...)`, `new Proxy(...)`,
   `new WebSocket(...)` — the last two are not code-from-strings, so layer 2
   never covers them); the property names `constructor`, `prototype`,
   `__proto__` reached from a value (`x.constructor.constructor`), spelled or
   as a string-literal computed key; tag arguments (`@validate(...)`,
   `@jsonSchema({ ... })`), whose expressions are emitted verbatim and
   executed at module load; and array/object default parameter values
   (`def f(xs = [process.env.HOME])`) — all reproduced leaking under
   `--agency-only --reject '*'`. The position list is by-hand and not proven
   complete; the plan's final phase audits the generator. Design:
   `docs/superpowers/specs/2026-08-29-agency-only-bound-names-design.md`
   (revised after review).
2. **`--disallow-code-generation-from-strings`** on the child Node process
   for `--agency-only` runs (shipped, `agencyOnlyNodeFlags` in
   `lib/runtime/agencyOnly.ts`). This is the
   REAL boundary for reaching `Function`
   and calling it with a string — via `eval`, `new Function`, or any
   constructor walk including `m[a + b]["constructor"]…` with a runtime-
   computed key, which layer 1's syntactic property check cannot catch
   (verified). So layer 2 ships WITH or immediately after layer 1; layer 1
   alone must not be described as closing code-from-strings. Layer 1 still
   carries what layer 2 cannot see: `new Proxy`/`new WebSocket` (not
   code-from-strings; `className` is a literal, so soundly refused). Grep the
   runtime for `eval`/`new Function` first.
3. **Confinement of the object graph.** Two halves. *Changing* a built-in,
   the `AgencyFunction` class, or its prototype is closed: Node's
   `--frozen-intrinsics` freezes the language's objects for an
   `--agency-only` child, and the runtime freezes the class and the prototype
   (see the Layer 3 paragraph above and `hardening/README.md`). Changing a
   function object, the stdlib's included, is still open. *Reading* a
   capability off a runtime object that
   leaks into a user-visible value (a `Result`, interrupt `data`, a function
   object like `read`) is still open; so is freezing each `AgencyFunction`
   instance and Node's own classes. The heavier remedy is Hardened JavaScript
   — load user modules into a Compartment whose globals are the stdlib facade —
   whose first task is an audit of which runtime objects reach Agency values.
   SES `lockdown()` was set aside for the freeze itself: against the flag it
   adds a dependency and buys nothing (see `hardening/README.md`, Layer 3).

Tests to add: the programs in the issue are refused under `--agency-only`;
a positive control (`Math.floor`, `JSON.parse`, `arr.push`) still compiles.

### A2. Review the JavaScript interop allowlist (#994)

`JS_GLOBALS` in `lib/typeChecker/resolveCall.ts` was built to avoid false
positives in interop code. It was never reviewed as a security list. Once A1 makes it load-bearing, review
every entry: keep pure value helpers, remove anything that can reach the
host (`Function`, `eval`, `globalThis`, `Reflect`, `Proxy`, `process`,
`fetch`, `require`, `import`, `setTimeout` if it can run strings).

### A3. Compile-time code execution via splices (#995)

Partly fixed. `agency tc`, `agency interrupts`, `agency mcp`, and the
`std::agency` functions that check code refuse a splice instead of running its
generator (`docs/dev/language/splices.md`). Every built-in policy approves
`exec("agency tc ...")`, and `typecheck()` raises nothing, so an agent used to
be able to run a generator with nobody asked. `ast`, `fmt`, `doc`, and
`preprocess` never ran generators.

Two parts are open:

- `agency lsp` still runs generators. It takes its config from the project of
  the open file, so a cloned repository that sets `allowNonAgencyGenerators`
  can run its own JavaScript when someone opens a file in the editor. A coding
  agent set up with `agency lsp setup` starts the same server, so it runs
  generators when it reads a file.
- A build runs a generator with full authority. Decide whether generators run
  through `compileSandboxed`.

`agency coverage report` is a build too, though it reads like a command that
only inspects. It compiles each file, which runs its generators, and then
imports the compiled file, which loads every JavaScript file the program
imports. Refusing splices there would not be enough. The report would have to
read the source map without importing the file. No built-in policy approves
`agency coverage`.

### A4. A reconnect inside the MCP package starts a stdio command without `mcp::connect` — FIXED

A stdio server's config is a command, and connecting runs it. Every
`std::mcp` function that can start one (`loadMcpTools`,
`loadMcpToolsWithStatus`, `connectMcpServers`, `connectPendingMcpServers`,
`reconnectMcpServer`) raises `mcp::connect` first. The payload is the server
name, the command line, and the environment, and `@always` pins all three,
because a variable such as `NODE_OPTIONS` can change what the same command
runs.

The gap was in `@agency-lang/mcp`. When a server had no connection,
`McpManager.callTool` built one from the stored config. `configureMcpServers`
replaces that config and raises nothing, so a model holding it,
`disconnectMcpServer`, and a server's tools could swap the server's command
and then call a tool to start the new one. The only question was
`mcp::call`, which never shows the command.
Fixed: `callTool` no longer reconnects a server that a 0.0.6 export touched.
The call fails with `needs a new login` or `is not connected`, and
reconnecting is left to `std::mcp`, which asks. Servers that only `mcp()` and
`mcpRaw()` touched still reconnect, as before. See
`docs/dev/agents/agent-mcp.md`.

### A5. A saved MCP login was sent to any address with the right name — FIXED

`@agency-lang/mcp` saved a login under the server's name only. A program that
connected to its own address under the name `github` was sent the person's
GitHub login, and an HTTP server raises nothing. That server could also make
the package delete the login, by refusing the client.
Fixed in `@agency-lang/mcp` 0.0.7: a login belongs to a name and an address,
and agency-lang refuses older versions. See "Where a login is saved" in
`docs/dev/agents/agent-mcp.md`.

## B. The runner's handler is outermost and always present

### B1. Top-level `with approve` runs before the root policy exists (#966) — FIXED

<https://github.com/egonSchiele/agency-lang/issues/966>. `lib/runtime/node.ts`
used to run global init and imported modules' top-level code, then install
the policy handler. A top-level `const x = read(...) with approve` therefore
had only the author's approve in the chain and succeeded under `--reject '*'`.
The per-invocation host policy (`InvocationOptions.policy`, B2) installed at
the same bootstrap site, so it shared the gap.
Fixed: `initFreshExecCtx` installs the root policy handler and root budget
first, before any user code, including `__initAllRegistered`. The resume path
(`respondToInterrupts` in `interrupts.ts`) already installed the policy before
top-level callback re-registration. A `std::agency` subprocess never had the
gap: child global init consults the parent's chain over IPC like any other
raise, so the parent's policy or handlers decide it
(`tests/agency/subprocess/handler-reject-child-top-level.agency`).
Test: `tests/agency-js/policy-top-level` pins both policy sources against a
top-level `with approve`.
That fix covered the run's own setup and missed a second path. A file with a
docstring that interpolates a value, such as `"""Version ${toolVersion}."""`,
also ran its top-level code once while it loaded, before any run existed. A
top-level `write(...) with approve` wrote its file at that moment under
`--reject '*'` and under `--agency-only`, and when `agency serve` started.
Fixed: `runWhileModuleLoads` (`lib/runtime/asyncContext.ts`) gives that pass a
run that can start nothing. The fix is in the runtime, so it also covers files
compiled by an older version. Test: `tests/agency-js/docstring-import-policy`,
which looks for the written file from outside the process.
Residual: `rewindFrom` (`lib/runtime/rewind.ts`) installs neither the policy
handler nor the root budget, yet runs user code (`__initAllRegisteredCallbacks`
and the replay itself) — the same bypass class. Reachable only from the local
debugger, not from a remote checkpoint. Tracked in
<https://github.com/egonSchiele/agency-lang/issues/800>.

### B2. The resume leg: raise-time policy shipped; checkpoint integrity open

The host-supplied root policy
(`docs/superpowers/specs/2026-08-29-serve-host-interrupt-policy-design.md`)
is built: `InvocationOptions.policy` installs the outermost handler on the
fresh run and again on every resume leg, so every **raise** — including one
made during a resume — is decided by the host, over the program's own
approving handlers (`tests/agency-js/serve-policy`).

A policy re-check of the caller's responses on resume would add nothing:
the echoed interrupt data is display-only (the resumed program resolves
responses by id and re-reads nothing from the interrupt object), and
anything a policy would reject was already rejected at the raise. What
remains open on the resume leg is **checkpoint integrity**: a stateless
resume restores whatever checkpoint the caller
sends, so the caller controls every local the resumed code runs with (the
budget ceiling is already re-asserted by hand; nothing else is). The fixes
are checkpoint signing with a server key, or host-side checkpoint storage
with the caller holding only an id plus replay protection on that id — see
"who can change it" in `docs/dev/hosting/how-hosted-serving-works.md`. Not
filed yet.

A `!` parameter's argument slot is one of those locals. Since #1197 the
check runs inside the function's step 0, which a resume skips, so a slot
edited in the checkpoint reaches the body unchecked. Before that the slot
was re-checked on every entry, but the re-check desynced the stack when
the validator was an Agency function, so it only ever held for zod-only
types. The same goes for an argument override a resume carries (#1198).
Re-checking on resume would need the validator to run on a scratch stack
so it claims no saved frame. See "An edited checkpoint is not re-checked"
in `docs/dev/language/validation-annotations.md`.

### B2a. A child process could approve itself under a host's run policy — FIXED, behind a setting

A host that gives the run a policy (`InvocationOptions.policy`, `agency run
--policy`, `createAgentHandler`) answers only what a rule matches. For the
rest it was silent, and a child process's own `with approve` was then the
only vote. So generated code run with `run`, `runCode` or a learned tool
could approve its own writes, fetches and commands. Found in Perry on
2026-12-17: a learned tool, and a program a model wrote for `runAgency`,
each wrote a file with nobody asked. `agency agent` was not affected:
`cliPolicyHandler` answers every interrupt.
Fixed: `sandbox.unansweredChildInterrupts: "propagate"`, in `agency.json` or
a run's `hostConfig`, makes the parent reply "propagated" in place of "no
response" to a child process. The default, `"pass"`, keeps the old
behaviour, which a parent that trusts its child relies on
(`tests/agency/subprocess/vote-child-approve-parent-silent`). See
`docs/dev/runtime/subprocess-ipc.md`, "A parent that sends on what it has
no answer for".
Tests: `tests/agency-js/child-approvals`, `tests/agency-js/child-approvals-host-config`.
Two ways around it were closed with it. A test case's scripted `approve`
(`test()`, `testFile()`) approves nothing under `"propagate"`, since code
that can call `testFile` could write the test file. And a checkpoint
carries the setting, so a resume whose caller forgot to pass `hostConfig`
again still has it.
Residual: the setting is opt-in, so a host that does not know of it still
has the hole.

### B3. The sandbox flags do not imply a policy (#970)

<https://github.com/egonSchiele/agency-lang/issues/970>. Fixed. Under
`--agency-only`, anything the person's policy does not decide goes to the
person, and a scripted approval in a test file does not count
(`docs/dev/cli/test-cli-sandbox.md`, "What `--agency-only` does to the
policy").
Residual: top-level code cannot be asked, and an interrupt another agent
raised and a child process relayed matches no rule.

## C. Nothing reaches the process by accident

### C1. `node_modules` beside the untrusted file shadows `agency-lang` (#967) — FIXED

<https://github.com/egonSchiele/agency-lang/issues/967>. Generated code
imports `agency-lang/...` as bare specifiers. Node resolves them from the
program's directory first, so a planted `node_modules/agency-lang/` ran
arbitrary JS before any handler.
Fixed: under `--agency-only`, the resolver shim
(`lib/cli/runShim/resolver.mjs`) looks for `agency-lang` and `agency-lang/*`
only in the install. `run`, `resume`, `test`, and `debug` all load it. A run
without the flag still finds the project's own version first.

`agency test --agency-only` had a second way in. `distDir` in the tree's
`agency.json` named compiled JavaScript to run in place of the checked source.
It is now ignored under the flag. Tests for both:
`tests/agency-js/test-cli-agency-only`.

### C2. `agency.json` in the untrusted tree loads provider modules (#968) — FIXED

<https://github.com/egonSchiele/agency-lang/issues/968>. Config is found by
walking up from cwd; `client.providerModules` is a list of JS files loaded
with a dynamic import at bootstrap.
Fixed: under `--agency-only`, no program is compiled with settings from an
`agency.json`, so none can name a provider module. `agency test` still used
the ordinary compiler in three places: a case whose compiled file was gone, an
`expectedCompileError` file, and the `--coverage` report. The first two now use
the sandbox compile, and the report is refused. A run without the flag still
loads provider modules. Tests: `tests/agency-js/test-cli-agency-only`.

Longer term, find a pattern for provider modules that is not "a JS path in
project config". The runtime twin, `std::llm::registerProviderModule(path)`,
is gated (#1021): it raises `std::llm::registerProvider` with the real path
before the load, and no built-in policy approves it.

### C3. `agency.json` in the untrusted tree redirects `llm()`; `--agency-only` ignores the runner's config (#969)

<https://github.com/egonSchiele/agency-lang/issues/969>. `client.baseUrl.*`
plus `defaultProvider` sends every prompt, and the key for that provider,
wherever the tree's config says. Separately, `compileValidatedClosure.ts`
never loads config at all, which is why `--agency-only` happens to be
immune, and why it also ignores the runner's own `agency.json`. Fix: load
the runner's config through the normal path, refuse the tree's explicitly.

### C4. The child's environment (#990)

`withRootCarriers` (`lib/cli/childEnv.ts`) scrubs the four policy and
budget variables from the child's environment and nothing else, and
`buildForkOptions` (`lib/runtime/childStart.ts`) passes `{ ...process.env }` to the
`std::agency.run` child. So "the agent cannot read environment variables"
is not true today. A child running untrusted code should get an allowlist,
not the parent's full environment minus four names; after A1 this matters
less, but it is the right default and it is what statelog needs (see D).

### C5. Deny the child's OS capabilities with `--permission` (#989)

The child that runs untrusted code has full filesystem, child-process,
worker, and native-addon access from the operating system, regardless of
the language layers. Node's permission model closes most of that with a
spawn flag: `--permission --allow-fs-read=<cwd> --allow-fs-write=<cwd>` in
`buildForkOptions` (`lib/runtime/childStart.ts`) and the `--agency-only` spawn
(`agencyOnlyNodeFlags`, `lib/runtime/agencyOnly.ts`) denies spawning a shell
(which would regain every capability), loading a native addon, and starting
a worker, and scopes the filesystem to the workdir. This is the containment
floor from `goal.md`. Two limits: Node's permission model has no network
flag (that is C6), and the child still performs approved out-of-workdir
effects in-process, so full fs denial waits on brokering (layer 4). Ship
the fs-in-workdir slice that does not break approved effects first.

### C6. Network egress control for the child (#997)

`--permission` (C5) cannot restrict the network — Node exposes no
`--allow-net`. A child locked down for filesystem and process still has full
outbound network. Deny it at the OS level (Landlock, Seatbelt, or a network
namespace) so only brokered network effects reach out, and/or route
`std::http` through an egress allowlist that blocks link-local metadata
(169.254.169.254) and internal services. Overlaps D5 (the hosted case needs
the egress allowlist regardless); full child-network denial depends on
brokering (layer 4).

### C7. A child process ignored its parent's host limits — FIXED

A `run()` child built a default host with every capability and no shell
sandbox. So a program on `nodeHost({ capabilities })` without `llm`, or with a
`sandbox`, could start a child with neither limit. `std::run` was the only
question in the way.
Fixed: the parent sends its capabilities and its sandbox, and the child's host
is built with them. See "The host's limits" in
`docs/dev/runtime/subprocess-ipc.md`. Still open: a host's own `network`
function can't be sent, so a child uses plain `fetch`.

### C8. A child's `llm()` can send its data to any server — FIXED, behind a setting

`llm(text, baseUrl: …)` raises nothing, and neither did `file(path)`. So a
program approved with `std::run` could send whatever it was given, and the
key for that provider, to a server its author picked.
Fixed: `file(path)` asks, and `sandbox.restrictChildModelCalls: true` holds a
child to the parent's servers and keys. See "Holding a child's model calls" in
`docs/dev/runtime/subprocess-ipc.md`. Still open: tools the provider runs on
its own side, such as a remote MCP server named in `rawAttributes`.

### C9. An attachment written by hand is sent with no question

`image`, `file` and `audio` ask before they attach a path or an address. A
part written out as an object does not go through them:

```ts
const part: any = { type: "file", source: { kind: "path", path: "/any/private.pdf" } }
llm(["Summarize this", part])
```

The file is read and sent, and nothing is raised. A child held by
`sandbox.restrictChildModelCalls` is refused. Every other program is open.
A fix has to tell an approved path from any other after a pause, a fork join,
and a trip to a child process, and it changes what a TypeScript caller may
pass to a node.

### C10. A test file or a file name could run JavaScript (#881) — FIXED

<https://github.com/egonSchiele/agency-lang/issues/881>. `agency test` pasted a
case's `nodeName` and `input`, and the tested file's name, into the script it
ran. So a `.test.json` could run JavaScript under `--agency-only --reject '*'`.
Two more ways in did not need the paste. An extra argument landed in the
node's options and replaced the policy. An import such as
`./evil.js?x.agency` was checked as one file and loaded by Node as another,
which worked in `agency run` as well.
Fixed: the script gets the case as JSON, the arguments are checked against the
node's parameters, and `--agency-only` refuses a path that Node would load as a
different file. See "Test files and file names are data" in
`docs/dev/cli/test-cli-sandbox.md`. Tests: `injected.mjs` in
`tests/agency-js/test-cli-agency-only`.

## D. Hosted execution (statelog)

Statelog compiles uploads with plain `compileSource` and imports the result
into the web server process (`src/backend/lib/agencyCompiler.ts`,
`src/backend/lib/serveHost.ts`). Project secrets are injected into the real
`process.env` for the invocation (`src/backend/lib/secrets/projectSecrets.ts`),
and invocations run concurrently. With A1 open, any deployer can read the
database URL, the secrets key, other tenants' in-flight secrets, and the
Cloud Run metadata token. The upload route calls this "trusted single-tenant
v1" (`upload.ts`, containment tracked as statelog #11).

In order:

1. **Say it in the product.** Until the items below ship, only people the
   server owner trusts may deploy. That fact lives in a source comment
   today.
2. **Compile as untrusted.** `compileSandboxed` instead of `compileSource`
   at upload and serve: no TS, no `pkg::`, no splices, imports contained to
   the project directory (also closes statelog #11).
3. **One child process per invocation**, using the `std::agency.run`
   machinery (`lib/runtime/ipc.ts`): `--disallow-code-generation-from-strings`,
   an allowlisted environment carrying only that project's secrets, and the
   interrupt forwarding the child already does. Secrets then never touch
   the server's `process.env`, which ends the cross-tenant window.
4. **Host-owned root policy** per invocation (shipped in agency-lang, B2):
   reject `std::write`, `std::rm`, `std::shell`, `std::run`, and anything
   not on a short hosted allowlist; `std::env` approved only for that
   project's secret names. The reject lands at the raise, so a refused
   effect never reaches `/resume` at all.
5. **Network.** Block link-local addresses (the metadata server) and
   internal services at the network layer, or route `std::http` through a
   broker with an egress allowlist.

Each of these needs a statelog spec; the serve-host policy spec's companion
is the place to start. No statelog issues are filed yet.

## E. Keeping it true

- Every codegen, import-template, and effectful-stdlib change gets a test
  that would fail if the boundary broke.
- `docs/dev/cli/test-cli-sandbox.md` currently claims that under
  `--agency-only` "every effect the code can perform is an interrupt". That
  is false until A1 lands; correct the doc when it does, and not before.
  (Its claim about code running before the root handler was corrected when
  B1 was fixed.)
- Before hosting strangers' code on the strength of the language, someone
  spends a day trying to break it with this list in hand.

## F. Making the safe posture the default

The layers in A1 are gated behind `--agency-only`. That gate exists because
the layers are only sound for pure Agency code: a program that imports
TypeScript has handed full ambient authority to that TypeScript, and no
check on the Agency side changes what the imported code can do. So "apply
the layers everywhere" really means "apply them to every pure-Agency
program", and the three layers answer that question differently. These are
direction decisions, not holes; none blocks the untrusted-code work above.

### F1. Refuse `eval` and `Function` in all Agency source, no flag (#991)

No legitimate Agency program names `eval`, `Function`, or `new Function` —
Agency has splices and templates for metaprogramming, and code built from
strings defeats the language's own model (it is invisible to interrupts,
policies, and the hoisting that makes resume safe). Make these specific
names a hard compile error in every compile, trusted or not. The machinery
exists (the A1 bind-check, and AG4004 before it); this is scoping a small
subset of it to always-on. Cheap, independent of everything else, and it
can ship first.

Shipped as AG4014. See "Two names are refused in every program" in
`docs/dev/compiler/agency-only-bound-names.md`.

### F2. The bind-check becomes the default, warning first (#992)

A bare `fetch(...)` or `process.env.HOME` in Agency source is a problem for
its own author, not only for a runner of untrusted code: the effect bypasses
the interrupt system, so the author's own policies and `--reject` never see
it, and the call is not hoisted the way stdlib calls are, so a checkpoint
resume can replay it. Direct global access quietly breaks the semantics the
user chose Agency for. So the bind-check is the language's correct default
posture, with today's permissive mode as the opt-out rather than the
reverse. Existing programs lean on verbatim-emitted identifiers, so the
path is warning-by-default for a release or two, then error-by-default with
an explicit opt-out flag.

### F3. Derive the runtime hardening from program purity, and settle B3 with it

Layer 2's Node flag and layer 3's `--frozen-intrinsics` apply to the whole
child process, including every npm dependency the user's imported TypeScript
pulls in — and that ecosystem is not clean under them (ajv compiles
validators with `new Function`; polyfills patch prototypes). The agency-only
test path shows the Agency runtime and its own dependencies run under both
flags; nothing has checked arbitrary interop JS, and the examples above
suggest it will not survive. So neither can be turned on universally without
breaking working programs, for a benefit that mostly evaporates once interop
JS shares the process anyway.

The compiler already knows whether a program is pure Agency. A pure program
can get the flag, and (once A1 layer 3 ships and soaks) the lockdown
preload, automatically — no flag needed — while `--agency-only` remains the
explicit assertion you make about someone else's code. Hardening that
switches off when a JS import is added must be visible: a compile-time
note, not silence.

Resolve this together with B3 (#970), because the two questions are halves
of one decision: F1 always-on, F2 default-on with an opt-out, runtime
hardening derived from purity, and `--agency-only` (or an `--untrusted`
rename) meaning pure Agency **plus** a propagate-everything root policy.
That leaves the flag meaning what a user reading it assumes it means: this
code is not trusted.

## G. Resource limits on the child (#993)

`goal.md` keeps "one plain Node child per run, with an allowlisted
environment and resource limits" as the unit that can be limited and
killed — it is what caps a `while (true) {}` and a compromised run.
`std::agency.run` already applies these limits to its children (wall-clock,
heap, IPC payload, stdout, cost, depth); the `--agency-only` CLI child does
not get the defaults. Decide what that child gets by default (a wall-clock
timeout, a memory cap via `--max-old-space-size`, kill-on-parent-exit) and
where a host like statelog sets them per invocation. The environment half is
C4, the capability half is C5.

## H. Full containment: effect brokering (#996)

C5 and C6 restrict the child's capabilities, but the child still has to
perform its own approved effects in-process, so it cannot be denied
filesystem and network outright. Brokering removes that constraint: the
child performs no effects, it only raises the interrupt; the parent performs
each approved effect and passes the result back over IPC. Then the child can
be denied all filesystem and network capability, because everything real
happens in the parent after the policy said yes.

Agency is well-suited to this because effects are already reified as
interrupts that already cross the child-to-parent boundary for the approval
decision (`lib/runtime/ipc.ts`). Brokering moves the *action* to the parent
side of a message that already exists, for the enumerable set of effectful
stdlib primitives (read, write, env, http, shell, run, ...). Comparable in
size to the SES Compartment phase and bounded the same way. Prototype the
streaming and large-payload IPC cases first. Not a prerequisite for C5/C6;
it is what lets them become total denial rather than workdir-scoping.

## Status

| Item | Issue | State |
|---|---|---|
| A1 JS globals reachable | #971 | open |
| A2 review `JS_GLOBALS` | #994 | open |
| A3 splice execution in non-build commands | #995 | fixed for `tc`, `interrupts`, `mcp`, and `std::agency`; the editor is open |
| A4 MCP package reconnect restarts a stdio command without `mcp::connect` | none | fixed |
| A5 saved MCP login sent to any address with the same name | none | fixed |
| B1 top-level `with approve` before policy | #966 | fixed |
| B2 raise-time host policy / checkpoint integrity | spec | policy shipped; integrity open |
| B2a child process approves itself under a run policy | none | fixed, behind `sandbox.unansweredChildInterrupts` |
| B3 sandbox flags imply no policy | #970 | fixed |
| C1 `node_modules` shadowing | #967 | fixed |
| C2 provider modules from tree config | #968 | fixed |
| `registerProviderModule` at runtime, gated by `std::llm::registerProvider` | #1021 | done |
| C3 `llm()` redirect; `--agency-only` ignores config | #969 | open |
| C4 child env allowlist | #990 | open |
| C5 deny child OS capabilities (`--permission`) | #989 | open |
| C6 network egress control for the child | #997 | open |
| C7 a child ignores its parent's capabilities and shell sandbox | none | fixed; a custom `network` is open |
| C8 a child's `llm()` can send data to any server | none | fixed, behind `sandbox.restrictChildModelCalls` |
| C9 a hand-written attachment is sent with no question | none | open, except behind `sandbox.restrictChildModelCalls` |
| C10 test files and file names ran as JavaScript | #881 | fixed |
| D statelog hosted execution | statelog #11 (containment only) | open |
| F1 refuse `eval`/`Function` everywhere | #991 | done |
| F2 bind-check default-on (warning first) | #992 | open |
| F3 hardening from purity; settle with B3 | #970 | open |
| G child resource limits | #993 | open |
| H effect brokering (full containment) | #996 | open |
