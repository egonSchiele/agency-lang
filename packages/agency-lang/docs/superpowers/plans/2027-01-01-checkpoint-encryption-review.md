# Architecture review: checkpoint encryption

**Resolved in the approved v1 plan.** Keep key resolution and policy in checkpoint I/O. No compression, size work, HTTP cleanup, encrypted traces or private IPC encryption. Reviewed `2027-01-01-checkpoint-encryption.md` against `326871d73`. The owner confirmed that configured readers must refuse plaintext. That is a requirement, not an open compatibility question. This is a source review, not a test of implemented encryption.

Keep one import/export pair, normal in-memory checkpoints, explicit TypeScript calls, independent signing, and the v1 trace restriction. The biggest risk is a second copy that never goes through export. Below are changes to the plan, in priority order.

## Implementation checks

### 1. HTTP has two copies of every interrupt batch

`lib/serve/http/adapter.ts:111–113` emits `interrupts: data` and `state: JSON.stringify(data)`. Replacing a checkpoint on the response object after that point leaves the old copy in `state`. Both the initial node call and a subsequent pause use this helper (224, 276). `routeResultFor` currently expects a synchronous renderer.

Build one exported batch **before** rendering either field. Keep the live batch untouched. Make both pause paths await the same helper and preserve usage, status, and the `interrupted` flag. An export failure must not fall back to the original result. In a two-pause HTTP test check the complete body for a fake secret, parse `state`, and compare it to `interrupts`. Check hosted consumers that inspect fields, not just the standalone server.

### 2. Define the external resume contract separately from internal resume

`lib/runtime/interrupts.ts:890–927` validates IDs, counts and response kinds, not checkpoint presence or agreement. At 1128–1137 the runtime uses the first checkpoint or an in-memory ID. That is appropriate for trusted callers. The encrypted HTTP adapter must require the shared encrypted checkpoint on each interrupt as emitted, reject missing, ID-only, plaintext or inconsistent copies, and import it once. Reattach one validated checkpoint to all entries. Keep the existing batch validator, edit authorization and `respondToInterrupts` path. Do not change the internal ID fallback or assume that authenticating the checkpoint validates user answers or authorizes edits.

### 3. Add the debugger’s own save/load commands and both attach clients

`lib/debugger/driver.ts:817–849` writes `rolling.toJSON()` directly and loads it directly. The invalid-file diagnostic even prints the input. `lib/cli/debug.ts:117` only covers startup. Route both file readers and the writer through shared I/O, finish export before opening the destination, and never echo the document in an error. Test debugger save → CLI resume and wrong key → no rewind.

`lib/debugger/attach/channelIO.ts:165–188` sends single checkpoints and lists. `serveIO.ts:24–58` is one reader. `lib/cli/debugSession/visit.ts:143` and `commands.ts:732` also call the synchronous decoder. Preserve render order across awaits and reconnects. Reject an unreadable list as a unit: filtering entries can change which checkpoint an index selects. Keep the existing detach behavior, without falling back to plaintext. Ordinary UI clones stay unchanged.

### 4. Specify which host owns the key and which formats may use it

`lib/runtime/invocationOptions.ts:30–35` lets a caller choose a host per invocation and requires it again on resume. `lib/runtime/state/context.ts:676` prefers that host. The HTTP bind address named `host` is unrelated. Resolve settings from the effective trusted host on each leg, including at HTTP response time and before import. Pass those settings explicitly. Test two concurrent hosts and a default host with no key. Keep the key out of `AgencyConfig` and program-readable settings (`lib/constants.ts:162–181`, `lib/stdlib/system.ts:23`).

Keep the public pair strict by default. Bind the built-in optional mode once from trusted settings. Callers should never choose a fallback per file or based on incoming data. Missing is different from malformed. Require a key for encrypted input; configured readers reject plaintext even with `--force`. Use `Checkpoint.fromJSON` for structure. Preserve the CLI's existing version and signature checks; do not imply that import alone verifies a signature. Public exports should be reachable through `lib/runtime/portable.ts` and the package root. No new runtime `Checkpoint` variant or encrypted flag on live interrupts.

### 5. Distinguish unreadable sessions from absent sessions

`lib/stdlib/agentSessions.ts:95–101` catches all read/parse errors and returns null. `_readCheckpointFile(dir,id)` at 247 has no format argument. `_searchSessions` at 359–396 handles both Agency checkpoints and Perry saved runs. `lib/agents/agency-agent/lib/resume.agency:132–145` treats null as missing, then shows the transcript before restore.

Use the existing record format at the point where it is known. Keep raw file reading private, separate decryption failures from the catch-all, and leave the Perry format alone. Explicit resume must report a key problem before showing a transcript. For search, skip unreadable sessions with a non-sensitive count rather than aborting all searches or silently treating them as empty. Test mixed directories, fork, and that failed reads leave both files unchanged. The search behavior is a recommendation, not an agreed product decision.

## Scope and cost

- **Traces:** keep the guard (¼–½ day, required). `lib/runtime/node.ts:435–441` truncates before `TraceWriter.create` in `state/context.ts:711`. Both call `resolveTraceFilePath` directly or indirectly. Put one guard at shared file-path resolution with effective settings, before either side effect. Test an existing sentinel file on fresh run and resume. No file means no file guard. Defer encrypted traces (2–3 days). No speculative trace codec in v1.
- **Subprocesses:** explicitly classify the channel. `ipcChild.ts:73–85`, `ipc.ts:502,1572`, and `subprocess-bootstrap.ts:171` carry one child checkpoint separately. The parent later saves it inside its own checkpoint. Treat private IPC as trusted. Encrypt the enclosing parent checkpoint when it leaves the runtime. Leave replay and handler registration unchanged. MCP’s internal policy loop stays in-process.
- **Effort:** use the revised plan estimates. Ship one PR with no protocol redesign.

## Tests and maintenance

Run the signing/encryption matrix once on the shared pair, not once per transport. Use existing host fixtures and independent adapter tests in parallel. Keep one real cross-process round trip, one two-pause HTTP batch with an outer rejection after resume, and the trace sentinel test. Verify no handlers are skipped and invalid input never reaches resume. Retain the existing subprocess pause/handler tests. No LLM or new CI job required.

Three recent successful main Node.js CI runs lasted 15:15, 16:10 and 24:09 (median 970 seconds). Budget 5–15 seconds on the critical path, about 0.5–1.5% if all incremental work is serial. This is a target, not measured overhead. No adoption data: as a planning scenario, if 5% of sessions enable encryption, every external checkpoint in those sessions uses it; in unconfigured sessions the compatibility path still runs. Keep boundary tests even at lower adoption because a missed writer can expose the entire run. Measure the actual delta in CI.

Keep serialization centralized. Do not change `JSON.stringify` or add per-caller configuration checks.
