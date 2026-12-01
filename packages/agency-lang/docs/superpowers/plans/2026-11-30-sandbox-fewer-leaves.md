# Shell sandbox: pnpm and Swift run inside

**Goal:** `pnpm` and `swift build` run inside the shell sandbox from agency-lang 0.49.0. Today both fail there. The model reruns them outside, where a person's rule that approves `pnpm test` runs whatever the agent wrote, with network. About a third of the shell commands in a Perry chat are `pnpm`.

**Branch:** `adit/sandbox-fewer-leaves`. **Worktree:** `/Users/adityabhargava/agency-lang/.worktrees/sandbox-fewer-leaves`. One PR.

In this plan `AL/` means `packages/agency-lang/` in that worktree.

## Background

Perry's review of the sandbox (egonSchiele/perry#119) measured both failures with `dist/scripts/sandboxRun.js`:

- `pnpm --version` in agency-lang hung until it was killed. agency-lang pins `pnpm@12.4.2`, the installed pnpm is 12.6.0, and pnpm switches to the pinned version. The switch checks the version's signature against the npm registry, which the sandbox cannot reach. With `pnpm_config_manage_package_manager_versions=false`, pnpm answers in under a second. With it, `pnpm run lint:structure` in agency-lang and a vitest file and `pnpm run typecheck:ts` in Perry passed in the sandbox. npm ignores the `pnpm_config_` name, so it prints no warning.
- `swift build` failed twice. `swiftc` writes its module cache to `~/.cache/clang/ModuleCache`, which the sandbox cannot write. `CLANG_MODULE_CACHE_PATH` pointed at the user cache folder fixes that. And SwiftPM builds `Package.swift` inside its own `sandbox-exec`, which cannot run inside ours. `swift build --disable-sandbox` fixes that, and no environment variable does. With both, a new package built and ran.

An earlier version of this plan also protected git history in the sandbox. The owner dropped it: it was the most complex part, and it protected against an accident that rarely happens.

The PR's review added one change. Since 0.49.0 the whole user cache folder was writable, and programs outside the sandbox load code from it, such as clang's module cache. Now only `agency-sandbox` in it is writable, and the clang variable points there.

## What changes

### 1. `ShellSandbox.environment`

`ShellSandbox` (`AL/lib/host/host.ts`) gets a field:

```ts
/** Variables a sandboxed command runs with, on top of its own. */
environment: Record<string, string>;
```

`shellSandboxFor` (`AL/lib/host/node/shellSandbox.ts`) fills it:

| Variable | Value | Why |
| --- | --- | --- |
| `pnpm_config_manage_package_manager_versions` | `false` | pnpm runs the installed version and does not switch to the pinned one, which needs the registry. |
| `CLANG_MODULE_CACHE_PATH` | `<cache folder>/agency-sandbox/ModuleCache` | `swiftc` and `clang` write their module cache where the sandbox can write. `agency-sandbox` is the only part of the user cache folder the sandbox can write. With no cache folder it goes in the temp folder. Clang's own `clang/ModuleCache` there is shared with builds outside the sandbox, which spell its path `/var/...` where the sandbox spells it `/private/var/...`; clang refuses a module built under the other spelling, so the sandbox gets its own folder. |

`spawnTargetFor` (`AL/lib/host/node/nodeSubprocess.ts`): a sandboxed command's environment is `sandboxedEnvironment(env)` with `sandbox.environment` laid over it. These two win over the person's own values, because the person's value cannot work inside the sandbox.

`ShellSandbox` is exported from `AL/lib/runtime/index.ts`, so the new field changes a public type. These files build one by hand and get `environment: {}`:

- `AL/lib/host/node/seatbelt.test.ts`
- `AL/lib/host/node/nodeHost.sandbox.test.ts`
- `AL/tests/agency-js/tools-sandboxed/test.js`
- `AL/tests/agency-js/safe-bash-sandboxed/test.js`

### 2. One sentence in the note

`sandboxNote` (`AL/lib/stdlib/shell.ts`), the note every failed sandboxed command gets, ends with one more sentence:

> A program that makes its own sandbox, such as `swift build` or `swift test`, fails here; pass it `--disable-sandbox`.

## What this costs

- Inside the sandbox, a project pinned to another pnpm version runs the installed one.
- A pnpm that reads only `npm_config_` names ignores the setting. Measured only with pnpm 12.6.0.
- `pnpm install` needs the network and still runs outside.
- A model running Swift for the first time in a chat sees one failure before it uses the flag.

## Tests

- `AL/lib/host/node/shellSandbox.test.ts`: `environment` holds both variables, with the cache folder when there is one and the temp folder when there is none.
- `AL/lib/host/node/nodeHost.sandbox.test.ts`, beside the secret filter's test: `sandboxedEnvironment` lays the sandbox's variables over the caller's, and a variable with a secret-looking name is still removed. A Mac row (it skips in CI) runs a real command: a sandboxed one sees the sandbox's variable, and one outside does not.
- By hand, recorded in the PR: `pnpm --version` in agency-lang returns in the sandbox, and a new Swift package builds with `swift build --disable-sandbox`.

## Docs

- `AL/docs/dev/runtime/host.md`, "The shell sandbox": a paragraph on `environment` and the two variables.
- `AL/docs/dev/stdlib/safe-bash.md`, "The sandbox": the `--disable-sandbox` sentence in the note.

## After the release, in Perry

- Bump agency-lang.
- `docs/dev/sandbox.md`: the pitfalls list drops pnpm and `swift build`.
- Hand check: in a Perry chat, `pnpm run test:ts <file>` and `swift build --disable-sandbox` run with no question.
