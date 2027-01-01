# Checkpoint encryption — v1

When `AGENCY_CHECKPOINT_ENCRYPTION_KEY` is set, Agency encrypts checkpoints before saving or sending them and refuses plaintext on external input. Keep execution, signing, and the in-memory checkpoint format unchanged. Build from main, independent of #1789 and #1790.

## Implementation order

- **Shared import/export and key protection (1–1½ days, high impact).** Implement once in `lib/runtime/checkpointIO.ts`. Export the pair from `lib/runtime/portable.ts` through the existing package entry points.
- **Files, sessions and trace guard (1–1½ days, high impact).** Cover the CLI, agent and debugger paths below. Test the actual saved bytes and resume in a fresh process.
- **External transports (1–2 days, required for coverage).** Use the same pair for debugger attach and HTTP. Preserve the protocols. No server redesign or size work.
- **Finish (½ day).** Check for missed first-party checkpoint writers, run focused tests, and document configuration, key loss and plaintext boundaries. Save test output. No full local Agency suite.

## One shared boundary

```ts
const saved = await exportCheckpoint(checkpoint)
const restored = await importCheckpoint(JSON.parse(JSON.stringify(saved)))
```

Public calls require encryption by default. Give built-in callers one shared binding of the same pair to the effective host settings, with legacy plaintext behavior only when the setting is absent. Keep all key resolution and policy checks inside checkpoint I/O, including the shared trace compatibility check. Consumers supply only trusted host settings; never make them read a key or select a mode. Capture trusted settings from the invocation host or its runtime fallback before awaiting; supply them again on resume. Never take keys or modes from request data, program config or the checkpoint. No process-wide cache.

- Accept a live checkpoint or its ordinary JSON form. Return a JSON-compatible envelope. Import validates unknown input with the existing `Checkpoint.fromJSON` after decryption. Leave `toJSON`, `JSON.stringify`, callbacks, clone, patch, rewind and private parent-child IPC plaintext. The outer checkpoint protects embedded child state. No compiler, handler or restore changes.
- Use platform Web Crypto AES-256-GCM, a separate random 32-byte key encoded as exactly 64 hex characters, fresh 12-byte nonce per export and 16-byte authentication tag. Authenticate a fixed checkpoint purpose and envelope version. Store only the versioned format identifier, base64 nonce and base64 ciphertext including tag. No new dependencies. Reuse the existing protections for host-only key names in `lib/constants.ts` and `lib/stdlib/system.ts` so Agency cannot read or change the setting. Never log the key or input document.
- Missing key on encrypted input: “This checkpoint is encrypted. Set AGENCY_CHECKPOINT_ENCRYPTION_KEY to decrypt it.” Empty or malformed keys, unknown versions, malformed envelopes, failed authentication and configured plaintext input are errors. Never retry as plaintext, even with `--force`. Finish export before touching the destination. Keep the CLI's existing format and signature checks after import. Import alone does not verify the optional signature.

## Call sites and acceptance checks

1. **Files.** Export in `lib/runtime/heldCheckpoint.ts` and interactive debugger `lib/debugger/driver.ts` save. Import in `lib/runtime/cliEntry.ts`, `lib/cli/debug.ts` and interactive load. Preserve permissions and cleanup. Remove the diagnostic that prints the invalid document. Verify debugger save → CLI resume; failed load must not rewind.
2. **Sessions.** In `lib/stdlib/agentSessions.ts`, use the existing record format when saving and loading, including search and fork. Use `_recordRunFormat(record)` on save and mixed-format search. Keep `_readCheckpointFile(dir, id)` as the dedicated Agency checkpoint reader; route Perry `savedRun` reads separately before decoding. Never infer format from the payload or retry a failed Agency import as a saved run. Decrypt outside the generic JSON reader's catch-all. Resume must report a key error before displaying a transcript or replacing a file. Search can skip locked sessions with a count. Check mixed formats and missing keys.
3. **Traces.** Refuse file tracing with encryption before `lib/runtime/node.ts` truncates or `lib/runtime/state/context.ts` opens a writer on resume. Guard the shared `resolveTraceFilePath` in `lib/runtime/trace/traceWriter.ts` using the effective host settings at both calls. Verify an existing file remains untouched on both paths. Trusted in-process callbacks remain unchanged.
4. **Debugger attach.** Await export in `lib/debugger/attach/channelIO.ts` for render and checkpoint lists. Await import in `serveIO.ts` and both `lib/cli/debugSession/visit.ts` and `commands.ts`. Preserve render order and reconnect behavior. Reject a failed list as a unit so indices cannot shift. Never retry in plaintext.
5. **HTTP.** In `lib/serve/http/adapter.ts`, export the shared checkpoint once per paused batch before deriving both `interrupts` and `state` from the same copy, including a second pause. Preserve usage, status and the original live batch. On encrypted `/resume`, retain batch validation and require matching encrypted copies on every interrupt. Reject missing, ID-only, plaintext or inconsistent copies. Import once and reattach to all entries before any edit or execution. Keep existing edit authorization and `respondToInterrupts`. Test the entire response for plaintext. Leave internal MCP and routes that already omit checkpoints alone.

6. **Paused connections.** `lib/serve/agent/connectionStore.ts` persists a complete interrupt batch even though its network reply omits checkpoints. Export on save and import on both read and take. Preserve the one-taker rule.

## Release checks and limits

Test the signing/encryption combinations once at the shared boundary, plus missing, invalid and wrong keys, tampering, plaintext refusal and concurrent hosts. Use a fake secret in a nested header, message and derived string. Check saved files and wire payloads, unchanged in-memory state, and a resumed outer handler rejecting an operation despite inner approval. Any skipped handler blocks release. Check enclosing result objects as well as direct checkpoint writes; an unsupported external writer must refuse rather than emit plaintext.

Update `docs/dev/runtime/checkpoint-integrity.md` and the CLI/TypeScript usage docs. Explain that losing the key loses access, old plaintext files require trusted offline migration, and encryption does not cover logs, separate interrupt data, session summaries, program output or manual serialization. No compression, size optimization, HTTP cleanup, key rotation, encrypted traces or shadow metadata in v1.
