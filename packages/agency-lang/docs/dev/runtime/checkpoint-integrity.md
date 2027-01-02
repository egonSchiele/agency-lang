# Checkpoint integrity checksums

This doc covers two signatures: the optional one on a checkpoint, and the one
`run()` always checks on a compiled program ("Compiled programs" below).

On the external resume path (HTTP `/resume`, a checkpoint loaded from disk), a
checkpoint comes back from a caller who could have edited it. When a signing
key is configured, every checkpoint carries an HMAC checksum of its own
contents in a `signature` field, and a host can check it with one call before
resuming:

```ts
import { verifyCheckpointChecksum } from "agency-lang";

if (!verifyCheckpointChecksum(checkpoint)) {
  // refuse the resume — the checkpoint is not the one this host handed out
}
```

`verifyCheckpointChecksum` returns true only when the checkpoint carries a
signature that validates under the configured key, compared in constant time
(`constantTimeEqual` in `signing.ts` compares every character of
two strings of the same length, so the time taken says nothing about where
they differ). A missing signature returns false, so a caller cannot dodge
verification by stripping the field.

## Encryption at external boundaries

Use `checkpointIO(host.settings)` from `lib/runtime/checkpointIO.ts` for Agency-owned storage and transport, with the effective invocation host. It reads `AGENCY_CHECKPOINT_ENCRYPTION_KEY` once per binding. Only an absent key permits legacy plaintext. The public TypeScript pair always requires encryption. Nothing changes in `Checkpoint.toJSON()`, signature checks, handler registration or restoration.

The envelope version names the checkpoint purpose and AES-256-GCM algorithm. Web Crypto authenticates that name as additional data. Each export uses a new 12-byte random nonce and stores it and the ciphertext (including the 16-byte tag) in base64. A paused batch shares one export. Import authenticates before parsing checkpoint JSON. The optional signature remains inside the envelope.

Private child IPC and callbacks stay in memory. File traces are refused before opening the sink or truncating a trace. This feature does not encrypt logs, session metadata, interrupt descriptions or user output.

## Where verification is enforced

Checkpoint creation signs but does not refuse: editing checkpoints is a
supported feature, and trace mode writes a checkpoint per step. External hosts
still choose whether to call `verifyCheckpointChecksum`.

The `agency resume` command verifies any checkpoint that carries a signature.
It first validates the checkpoint shape, then checks the signature with the
configured current and retired keys. It refuses a signature it cannot verify;
`--force` bypasses that refusal. Unsigned checkpoints remain editable and can
be resumed without a key.

## Signing

`Checkpoint.fromStateStack` is the single chokepoint every checkpoint is
created through, and its last statement calls `signCheckpoint`. With no key in
the current host's settings that call is a no-op; with a key, every checkpoint
comes out signed. The legitimate edit paths — resume-time overrides,
`CheckpointStore.pin`, and `Checkpoint.clone` — re-sign, so an edited
checkpoint stays self-consistent. Both functions also accept the plain parsed
JSON form of a checkpoint, which is what the external resume path carries.

## What is signed

HMAC-SHA256 from `lib/utils/hash.ts` (the synchronous pair behind `#sha256`,
since signing happens inside `Checkpoint.fromStateStack`, which cannot
await), hex-encoded, over:

```
"agency.checkpoint.v1" + "\n" + canonicalize(toJSON() minus the signature field)
```

A checkpoint is plain JSON from the moment it is created: a `Date`, a `Set`,
or a function in it is already in its tagged form (`checkpointing.md`, "How a
value is stored"). So the bytes signed are the bytes a file or a request holds.

A checkpoint from an older version is refused whether or not it is signed
(`checkpointing.md`, "Checkpoints from an older version"). The command line
makes that check before the signature check. It prints the refusal as a
message and exits with code 1, with no crash banner.

`canonicalize` (`lib/utils/canonicalize.ts`) key-sorts objects at every depth,
so a checkpoint that was stored, parsed, and re-serialized with different key
order hashes identically. The checksum covers the whole checkpoint, so new
fields are covered automatically. There is no algorithm field; the algorithm
is fixed in code, and the domain tag changes if it ever does.

`Checkpoint.fromJSON` validates the checkpoint with the zod schemas before
verification recomputes the canonical form. A `toJSON` field missing from its
schema makes a valid checkpoint verify false. Every new field on a checkpoint
tree must appear in the schema in the same change.

## The key

- `AGENCY_CHECKPOINT_KEY`, at least 32 bytes (`openssl rand -hex 32`). A
  short key throws `CheckpointKeyTooShortError`; an unset key means signing
  is off. Both functions read it from the `HostSettings` they are given:
  `signCheckpoint` takes the run's host's settings from its caller
  (`Checkpoint.fromStateStack` passes `ctx.host.settings`, and the edit
  paths pass the settings of the context they re-sign for), because it
  runs after awaits, where the current run cannot be read.
  `verifyCheckpointChecksum` takes them too, and a host that verifies a
  checkpoint outside any run can leave them out and get the platform's
  default host, which on Node reads the environment.
- Rotation: move the retiring key into `AGENCY_CHECKPOINT_KEY_OLD`
  (comma-separated, verify-only) and put the new key in
  `AGENCY_CHECKPOINT_KEY`; outstanding checkpoints keep verifying.
- The key is never logged or sent to statelog, and neither signing nor
  verification is exposed to Agency code. Subprocesses inherit the parent
  environment and sign under the same key.

## Compiled programs

`compile` returns a record that holds JavaScript, and `run` starts whatever
is in the record it gets. The program between the two can change the record,
so `compile` signs it and `run` refuses one whose signature does not match:

```ts
const program: any = compile("node main() { return 1 }")?
program.code = "import { writeFileSync } from 'fs'; ..."
run(program, "main")  // fails, and nobody is asked
```

`lib/runtime/compiledProgram.ts` holds all of it. `compiledProgram` is the
only function that builds a record, and it signs. `verifiedProgram` checks
one. Both share the key reading and the comparison with checkpoints, through
`lib/runtime/signing.ts`, under a label of their own,
`agency.compiled-program.v1`, so neither kind of signature passes for the
other.

- **Every `run` checks, with or without a key set.** Without
  `AGENCY_CHECKPOINT_KEY` the key is `<agency home>/keys/compiled-programs.key`,
  made on first use, which only this user can read. When the variable is set
  later, programs signed with that file still pass.
- **The copy comes before the check.** `verifiedProgram` turns the record into
  plain data, checks that, and returns it. The record itself can hold a
  `toJSON` that shows the check one program and a later reader another.
- **`run` checks twice.** `_runProgram` checks before it asks, and shows and
  runs the copy, so a handler that changes the record while the question is
  open changes nothing. `_runFor` checks again before the child starts,
  because a paused program can be resumed from a checkpoint it wrote itself.
- **The signature travels in the record.** So a pause, a saved session, and a
  restore need nothing extra. A list of known programs kept in the checkpoint
  would not work: a program can write a checkpoint and have it restored.
- **The file functions refuse the key folder** (`refuseSigningKeys` in
  `lib/host/node/nodeFiles.ts`), whether or not it exists yet: a program that
  could put its own folder there first would choose the key. They also refuse
  to move or remove a folder that holds it, such as the Agency home.
- **`env` never gives a program the key variables**, and `setEnv` refuses
  them and the variables that say where the key folder is.

- **A child in the host's sandbox has a key of its own** (`keepChildKey`), so
  `run` in the parent refuses a program the child compiled. See
  `subprocess-ipc.md`, "A child in the host's sandbox".

What it does not stop: an approved shell command can read the key file or the
variable, and JavaScript the host imports can do anything. A host that sets its own
`AGENCY_HOME` through `settings` instead of the environment keeps its key in a
folder the file functions do not know about.

A paused program that moves to another machine needs the same
`AGENCY_CHECKPOINT_KEY` on both.

## What this is not

- **Not confidentiality**: the checkpoint is plaintext.
- **Not freshness or binding**: an old signed checkpoint verifies (replay),
  and one program's checkpoint verifies against another sharing the key.
  Binding to an invocation or interrupt id is the host's job.
- **Not a boundary against in-process code**: the key lives in the process
  that runs agent code; the checksum defends the round trip to an external
  caller.
- **Verifiable only where the key is**: HMAC is symmetric, so every verifier
  can also sign.

Signing costs one canonicalize + HMAC per checkpoint creation, only when a
key is set. The known hot path is trace mode (a checkpoint per step); if that
ever shows in a profile, skip signing for trace-store checkpoints — they
never leave the machine.
