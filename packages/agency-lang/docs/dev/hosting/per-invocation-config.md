# Per-invocation config overrides and injectable trace id

A single invocation can carry a **config override** and an optional **root trace
id** that apply to that call only. An invocation here means a node called from
TypeScript, a served function or node, or a serve resume. This is how a host such
as statelog runs one hosted agent under a caller-supplied credential and a
pre-chosen trace id, instead of freezing the import-time config for every call.
The design spec is `2026-08-07-per-invocation-config-override-spec.md`, at the
root of `packages/agency-lang`.

## The one rule: agency is a mechanism, the host owns policy

Agency applies the override with **override-wins** semantics and enforces no
policy. There is no budget clamping, no bounds-checking, and no trust filtering.
The config object is **trusted input** that the host constructs. Clamping and
credential minting live in the host, never here. Treating a requested budget as a
request bounded by a platform cap is the host's job. See the spec §2.

## The shape of the flow

```
InvocationOptions   (public request: { config?, traceId? })
   → transport layers forward it unchanged (serve adapter, discovery, codegen)
      → resolveInvocation(request)            ← the ONE policy owner
         → ResolvedInvocation { runId, contextOverride }
            → createExecutionContext(resolved) applies the override
               → finishServedInvocation derives outcome.traceId from execCtx.getRunId()
```

- **`InvocationOptions`** (`lib/runtime/invocationOptions.ts`) is the only public
  type. It is re-exported from `agency-lang/runtime` (`lib/runtime/index.ts`) and
  `agency-lang/serve` (`lib/serve/public.ts`). `InvocationRequest`,
  `ResolvedInvocation`, and `PerInvocationContextOverride` are runtime-internal
  and are **not** exported from the serve package.

- **`resolveInvocation()`** is the single owner of run-id policy and the config
  allow-list. Nothing else re-implements either. It:
  - projects the caller's raw `config` down to the positive v1 allow-list (see
    below), building fresh objects — it never spreads `config.log`, so a future
    dangerous sub-field cannot leak through;
  - picks the run id. For a fresh run the precedence is: an inherited subprocess
    id, then a supplied `traceId`, then the environment's `AGENCY_TRACE_ID`
    (`TRACE_ID_ENV` in `lib/config/config.ts`, which a harness sets for a whole process
    tree), then a fresh `nanoid()`. An empty `AGENCY_TRACE_ID` is treated as
    absent, but a supplied empty `traceId` on a fresh run throws. A resume always
    keeps `interrupt.runId` and ignores any supplied `traceId`, empty or not.

- **`createExecutionContext(resolved)`** is a method on `RuntimeContext`
  (`lib/runtime/state/context.ts`). It takes a `ResolvedInvocation`, with no
  string overload, and applies `contextOverride` over the frozen parent through
  the existing `applyRuntimeConfigOverridesToContextArgs` merge
  (`lib/runtime/configOverrides.ts`). It never re-derives the allow-list, because
  its input type guarantees the projection already happened.

- **`finishServedInvocation`** (`lib/runtime/servedInvocationLifecycle.ts`) stamps
  the outcome's `traceId` from `execCtx.getRunId()`, so the serve adapter echoes
  identity without re-deriving it. `RouteResult.traceId` is present on every
  post-execution result and absent on `/list`, 404, and validation 400 (it rides
  the same presence rule as `usage`).

## The v1 config allow-list

Applied per-invocation: `observability`, `budget`, `maxCallDepth`,
`failurePropagation`, and five `log` keys: `host`, `apiKey`, `projectId`,
`requestTimeoutMs`, and `metadata`. `PerInvocationContextOverride` and
`PerInvocationLogConfig` in `lib/runtime/invocationOptions.ts` are the types, and
`selectContextOverride` / `selectLogConfig` are the projection.

Every other `AgencyConfig` field is deliberately **inert** in this channel,
because the projection never copies it. That includes `log.logFile`,
`log.debugMode`, `traceFile`, `traceDir`, and every `client.*` field such as
`defaultModel` and `providerModules`, and both `sandbox` fields. A request
that could set `sandbox.unansweredChildInterrupts` to `"pass"` would let a
caller's own run approve what its child programs do, after the host turned
that off with `hostConfig` (`docs/dev/runtime/subprocess-ipc.md`); a test
in `invocationOptions.test.ts` pins that it is dropped. `traceFile` and `traceDir` resolve before
the execution context exists and are an arbitrary-write surface.
`client.providerModules` registers process-globally and persists across calls, so
it is not invocation-local. Per-call model selection is deferred, since it has to
ship with `defaultProvider`. See spec §5.

The projection is what keeps `client.*` inert here. The runtime merge itself
applies the `client` settings when they arrive through the environment variable
or the subprocess IPC message. A served invocation's `maxCallDepth` and
`failurePropagation` are passed on to any child the invocation starts with
`run`, because the child's settings are read from the execution context after
the invocation's override is applied.

The projection returns `undefined` when the caller supplied nothing on the
allow-list, so an all-inert override adds no object at all.

## The log file a program names

`InvocationOptions.logFile` is the file one run's events are appended to, in
place of `log.logFile` from `agency.json`:

```ts
const options = { logFile: path.join(appHome, "log.jsonl") };
const result = await main({ ...options });
await respondToInterrupts(interrupts, responses, { invocation: options });
```

- **It is not `config.log.logFile`.** That field stays inert, as above.
  `config` may be built from a request, and a path a caller chose is a way to
  write any file. `logFile` sits beside `policy` and `host`: the options only
  the program that starts the run sets. A host that serves requests must never
  copy a request's field into it.
- **A host's override of `log.logFile` beats the program's own.** The host's
  override is the `log.logFile` in `AGENCY_CONFIG_OVERRIDES`, or in the
  overrides a parent run sends its subprocess. The eval harness is the
  example: it names the file it reads a command agent's record from, and a
  program that keeps its own log must still write there. One consequence:
  a subprocess that names a `logFile` for a run loses it to its parent's
  file, because a parent always sends its log settings.
- **`observability` still decides whether anything is logged.** With it off,
  naming a file writes nothing.
- **A resume does not remember it.** The caller passes it again, like the
  host and the policy. A resume with none logs to the config's file.
- **It becomes one absolute path** in `createExecutionContext`
  (`absoluteLogFile`): a leading `~` is the host's home directory, and any
  other relative path is under the host's working directory. The writer,
  `logTraces()` and a subprocess (through `getStatelogSink`) then open the
  same file, also when the run's host has its own `cwd`.

## Config from the program that starts the run

`InvocationOptions.hostConfig` is runtime config a program hands a run it
starts in its own process, such as a file named on the program's command
line:

```ts
const options = {
  hostConfig: { client: { openRouter: { provider: { only: ["alibaba"] } } } },
};
const result = await main({ ...options });
await respondToInterrupts(interrupts, responses, { invocation: options });
```

It exists because `config` cannot carry these fields. `config` may be built
from a request, so it keeps only its allow-list and drops every `client.*`
field.

- **It applies the fields in `HOST_CONFIG_PATHS`**
  (`lib/runtime/hostConfigPaths.ts`): the fields the runtime merge applies,
  except `traceFile` and `traceDir`. A run truncates its trace file before
  its execution context exists, so a `hostConfig` cannot move it. Any other
  field is ignored.
- **Where it sits.** Lowest first: the compiled config, the environment's
  overrides, the overrides a parent run sent, `hostConfig`, then `config`.
- **Its `budget` is the starting program's own, and beats an inherited
  limit.** The root budget takes each dimension from the first of these
  that names it (`resolveRootLimits` in `lib/runtime/rootBudget.ts`):

  1. `hostConfig.budget`;
  2. the `AGENCY_MAX_COST` / `AGENCY_MAX_TIME` variables;
  3. every other budget: `config.budget`, the environment's overrides, the
     compiled config.

  A program run from inside another run's shell inherits that run's
  variables. Its own `--max-cost` must still decide its limit, as
  `agency run --max-cost` decides its child's, so the flag travels in
  `hostConfig`. `config.budget` stays below the variables, because a served
  request may have built it and a request must not raise the operator's
  cap. A dimension `hostConfig.budget` leaves out is left to the variable.
- **Its `log.logFile` is the last choice** after a host's override and the
  run's own `logFile` option. Like that option, it is made absolute against
  the run's host.
- **It changes one run.** `createExecutionContext` merges it into that
  run's execution context and leaves the global context alone. A subprocess
  of the run gets the run's model settings and tool caps, since
  `parentConfigOverrides` reads them from the execution context.
- **A resume does not remember it.** The caller passes it again.
- **It is trusted, like `logFile`.** Nothing is filtered out for safety. A
  host that serves requests must never copy a request's field into it.
- **The node wrapper forwards it by name.** Generated code hands `runNode`
  each option it knows (`invocationFromWrapperOptions` in
  `lib/backends/typescriptBuilder.ts`), so a new option needs a line there
  and in `nodeWrapperParams.ts`.

## Being told of each job a run starts

`InvocationOptions.onJobStarted` is a function the run calls with each
background job it starts (`_launchJob` in `lib/stdlib/jobs.ts`), right after
it adds the job to its held jobs. A front-end that runs each turn as a run
of its own uses it, since a run that is aborted gives back nothing else
(see "What stops a job" in `docs/dev/stdlib/jobs.md`).

- **It is TypeScript, never an Agency callback.** The job it is given
  carries the job's token, which Agency code never sees.
- **A resume does not remember it.** The caller passes it again on every
  leg, like the policy and the host.
- **A listener that throws does not fail the start.** The job is running by
  then; the error is logged.

## Host responsibilities (not enforced here)

- **Budget is a request.** A host clamps a caller's budget to its platform cap
  before passing it down; agency applies whatever number it receives.
- **Trusted construction.** A host builds the `config` object server-side and
  never forwards untrusted request fields into it (the excluded fields above are
  inert regardless, but the honored ones still carry credentials/limits).
- **Trace-id uniqueness.** Agency stamps the supplied id verbatim. statelog
  ingest is append-only and never overwrites. Reusing an id within a project
  commingles events under one trace and corrupts its span tree. Reusing one across
  projects is rejected. A retry that should be a fresh trace must mint a fresh id.
  See spec §6.1.

## Tests that guard the contract

- `lib/runtime/invocationOptions.test.ts` — the resolver: run-id precedence,
  empty-id rejection, resume-keeps-id, and the positive projection.
- `lib/runtime/state/context.perInvocationOverride.test.ts` — the override is
  applied per child and does not mutate the parent.
- `lib/runtime/invocationOutcome.test.ts` — outcome `traceId` derives from the
  execution context.
- `lib/backends/typescriptBuilder/nodeWrapperParams.test.ts` — the generated node
  wrapper uses collision-safe aliases and forwards the invocation.
- `lib/serve/http/adapter.perInvocation.test.ts` — the adapter forwards the exact
  options by identity and echoes `traceId` only on post-execution results.
- `lib/serve/http/perInvocation.integration.test.ts` — real cores + StatelogClient
  with a mocked fetch: injection, per-call credential, and concurrent
  no-cross-attribution.
