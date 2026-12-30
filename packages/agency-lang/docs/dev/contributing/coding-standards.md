# Coding Standards

Rules for writing code in the Agency codebase. Some are enforced by the structural linter (`pnpm run lint:structure`, which runs ESLint over `lib/` using `eslint.config.js`). The rest are conventions we follow by hand. Each rule below says which it is.

---

### Use `type`, not `interface`

```ts
// Bad
interface Foo { name: string }

// Good
type Foo = { name: string }
```

**Rationale:** Consistency. The codebase uses `type` everywhere, and `interface` introduces a second way to do the same thing.

**Enforcement:** convention only. The `consistent-type-definitions` rule sits commented out in `eslint.config.js`, waiting on a cleanup pass over the existing `interface` declarations.

---

### Use plain objects instead of `Map`

```ts
// Bad
const lookup = new Map<string, number>();

// Good
const lookup: Record<string, number> = {};
```

**Rationale:** Plain objects serialize cleanly, which matters for checkpointing and interrupts, and they are simpler to work with.

**Enforcement:** convention only. The linter has no rule for `Map`.

---

### No dynamic imports

```ts
// Bad
const module = await import("./foo.js");

// Good
import { foo } from "./foo.js";
```

**Rationale:** Dynamic imports break static analysis and make the dependency graph harder to reason about.

**Enforcement:** linted. `no-restricted-syntax` bans `ImportExpression`.

---

### Prefer `const` over `let`

```ts
// Bad
let name = "Alice";
// name is never reassigned

// Good
const name = "Alice";
```

**Rationale:** `const` signals that a value will not change, so there is less to track while reading.

**Enforcement:** linted, via `prefer-const`.

---

### Keep functions short

The linter caps a function at 150 lines, but aim well below that. If a function is getting long, break it into smaller, focused functions. Blank lines and comments don't count toward the limit.

**Rationale:** Long functions are hard to understand, test, and modify. Smaller functions with clear names serve as documentation.

**Enforcement:** linted, via `max-lines-per-function`. Test files are exempt.

---

### Keep files short

The linter caps a file at 1250 lines. If a file is approaching that, split it into smaller modules. Blank lines and comments don't count toward the limit.

`lib/backends/agencyGenerator.ts` is exempt, and so are test files. Both exemptions live in `eslint.config.js`.

**Rationale:** Large files are hard to navigate and often indicate that a module has too many responsibilities.

**Enforcement:** linted, via `max-lines`.

---

### Keep nesting shallow

```ts
// Bad
if (a) {
  for (x in items) {
    if (b) {
      for (y in things) {
        if (c) {
          while (d) { // 6 levels deep, over the limit
```

```ts
// Good: use early returns and extracted functions
if (!a) return;
for (x in items) {
  if (!b) continue;
  processThings(x);
}
```

**Rationale:** Deeply nested code is hard to follow. Extract inner logic into functions or use early returns to flatten the structure.

**Enforcement:** linted. `max-depth` allows 5 levels. Test files are exempt.

---

### Push functionality into runtime libs, not the builder

When adding new features, put as much logic as possible in `lib/runtime/`, where it is testable and type-safe. The builder should generate calls to runtime functions rather than inline complex logic as code strings.

**Rationale:** Runtime code is easier to read, test, refactor, and debug than generated code. See [anti-patterns.md](anti-patterns.md).

**Enforcement:** convention only.

---

### Never force push or amend commits

Always create new commits. Never use `git push --force` or `git commit --amend`.

**Rationale:** Force-pushing and amending can destroy work and make history hard to follow.

**Enforcement:** convention only.

---

### Touch files through `host.files`

Any stdlib function in `lib/stdlib/` that reads, writes, lists, or probes a path an Agency value chose calls the file part of the run's host with the approved directory as its root. A directory plus a relative target uses `root(dir)` and the operation:

```ts
// Bad
const text = fs.readFileSync(path.resolve(dir, filename), "utf8");

// Good
const { files } = run.ctx.host;
const text = await files.readText(await files.root(dir), filename);
```

A whole path the interrupt named, such as the target of `remove`, goes through `wholePath(p)`, which splits it into a real parent and a final name that is never followed. Resolve the caller's spelling with `root` or `wholePath` before raising the interrupt, and hold it with `fixedRoot` or `fixedPath` after approval, so a link planted at the approved path during the prompt is refused rather than followed. `resolveDir` remains for the `allowedPaths` guardrail and for anchoring a relative path to the cwd. A function Agency calls as a plain helper reads `currentHost()` on its first line, before any `await`, and a helper below it takes the host as an argument. The reasoning and the API are in [`docs/dev/stdlib/contained-files.md`](../stdlib/contained-files.md).

**Rationale:** A symlink below an approved directory must never be followed, and that rule has to hold at every call site. One module enforces it, so a new function cannot forget.

**Enforcement:** linted. `no-restricted-imports` in `eslint.config.js` refuses `fs` and `fs/promises` under `lib/stdlib/` except for the files in `FS_IMPORTERS`, each of which carries a reason, and `no-restricted-syntax` refuses `.real` on a `Root` outside `lib/host`.

### Reach the platform through the host

A file the browser can reach does not import a Node module or use a Node global (`process`, `Buffer`, `__dirname`, `__filename`, `require`, `setImmediate`). It reads the platform through the host on the run it was handed, `run.ctx.host`, which has the terminal, environment variables, the clock, and the other parts in [`docs/dev/runtime/host.md`](../runtime/host.md).

```ts
// Bad
const home = process.env.HOME;
console.log(result);

// Good
const home = run.ctx.host.settings.read("HOME");
run.ctx.host.terminal.print([result]);
```

A file that cannot leave Node goes in `eslint.node-exceptions.mjs`. `NODE_ONLY` is for good, with the reason beside each file. `WAITING` is for a file whose Node use has not moved into the host yet; that list only gets shorter.

**Rationale:** The same compiled program runs on Node and in a browser. One `process.env` read in a file the browser bundle contains is a crash at load time there, and the bundle contains most of the runtime and the stdlib.

**Enforcement:** linted. `no-restricted-imports` and `no-restricted-globals` in `eslint.config.js` cover the files in `BROWSER_FILES`, except those on either list. `scripts/lint-browser-reach.mjs`, which `lint:structure` runs, bundles the runtime and the stdlib with esbuild and fails when the bundle reaches a file `BROWSER_FILES` does not cover, or when a reached file imports one on `NODE_ONLY`.

### Call Agency functions through `__call`

A TypeScript file that calls an Agency function uses `__call` from `lib/runtime/call.ts`. When the function pauses, `__call` stops the statement the call is in. `callForOutcome` in the same file makes the call and returns the interrupts as a value, and stops nothing.

```ts
// Bad: a list of interrupts counts as true, so the files are deleted with nobody asked
if (await callForOutcome(run, confirmDelete, { type: "positional", args: [] })) {
  await deleteFiles();
}

// Good
if (await __call(run, confirmDelete, { type: "positional", args: [] })) {
  await deleteFiles();
}
```

**Rationale:** This is issue #1763. Only code that does something with the interrupts of a call needs `callForOutcome`: the REPL prints that a turn stopped, and the agent session saves them.

**Enforcement:** linted. `@typescript-eslint/no-restricted-imports` in `eslint.config.js` refuses an import of `callForOutcome` except in the files in `CALL_FOR_OUTCOME_IMPORTERS`, each of which carries a reason.
