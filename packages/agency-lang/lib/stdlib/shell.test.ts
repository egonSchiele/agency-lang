import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  __internal_exec,
  __internal_bash,
  _exists,
  _glob,
  _globIncludingIgnored,
  _grep,
  _ls,
  globFixedPrefix,
  type LsEntry,
  _searchTarget,
  _searchTargetIn,
  _stat,
} from "./shell.js";
import { _leaveSandboxRefusal } from "./shell.js";
import { setSubprocessRunInfo } from "../runtime/subprocessRunInfo.js";
import { RuntimeContext } from "../runtime/state/context.js";
import { StateStack } from "../runtime/state/stateStack.js";
import { ThreadStore } from "../runtime/state/threadStore.js";
import { _realDir } from "./fs.js";
import { safeDeleteDirectory } from "../utils.js";
import { findPackageRoot } from "../importPaths.js";

/**
 * Focused tests for the `~`-expansion + allow-list behavior on the
 * `cwd` argument of `_exec`/`_bash`. Uses the ctx-injected
 * `__internal_*` wrappers (same pattern as
 * lib/stdlib/abortable.test.ts) so the tests run without needing an
 * ALS frame installed.
 *
 * Regression target: before PR #222 the `cwd` was passed through to
 * `spawn()` literally — `cwd: "~/proj"` would fail with ENOENT.
 * After, `execImpl`/`bashImpl` route the cwd through
 * `resolveDir(cwd, allowed, "cwd")` which expands and
 * allow-list-checks before spawn.
 */

function makeMockCtx(): RuntimeContext<any> {
  return new RuntimeContext({
    statelogConfig: {
      host: "https://example.com",
      apiKey: "test-api-key",
      projectId: "test-project",
      debugMode: false,
    },
    smoltalkDefaults: {},
    dirname: "/tmp",
  });
}

describe("_exec / _bash cwd ~ expansion", () => {
  let fakeHome: string;
  let homedirSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    fakeHome = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "shell-home-"));
    homedirSpy = vi.spyOn(os, "homedir").mockReturnValue(fakeHome);
  });

  afterEach(() => {
    homedirSpy.mockRestore();
    fs.rmSync(fakeHome, { recursive: true, force: true });
  });

  it("_exec spawns inside the expanded ~ cwd", async () => {
    // `pwd` prints the cwd the child was launched in. If `~` wasn't
    // expanded, spawn() would throw ENOENT before pwd ever ran.
    const ctx = makeMockCtx();
    const result = await __internal_exec(
      ctx,
      new StateStack(),
      new ThreadStore(),
      "pwd",
      [],
      "~",
      0,
      "",
    );
    expect(result.exitCode).toBe(0);
    // realpath because /var/folders → /private/var/folders on macOS,
    // and the child's pwd reflects the realpath.
    expect(result.stdout.trim()).toBe(fs.realpathSync(fakeHome));
  });

  it("_bash spawns inside the expanded ~ cwd", async () => {
    const ctx = makeMockCtx();
    const result = await __internal_bash(
      ctx,
      new StateStack(),
      new ThreadStore(),
      "pwd",
      "~",
      0,
      "",
    );
    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe(fs.realpathSync(fakeHome));
  });

  it("_exec passes allow-list check when cwd is ~ and allowlist allows ~", async () => {
    // Cross product: tilde in cwd AND tilde in allowlist. `resolveDir`
    // expands both and `assertContained` should accept.
    const ctx = makeMockCtx();
    const result = await __internal_exec(
      ctx,
      new StateStack(),
      new ThreadStore(),
      "pwd",
      [],
      "~",
      0,
      "",
      { allowedPaths: ["~"] },
    );
    expect(result.exitCode).toBe(0);
  });

  it("_exec rejects ~ cwd when allowlist excludes home", async () => {
    // Sanity: the allow-list still enforces correctly under expansion.
    const ctx = makeMockCtx();
    await expect(
      __internal_exec(ctx, new StateStack(), new ThreadStore(), "pwd", [], "~", 0, "", {
        allowedPaths: ["/tmp/agency-disallowed-root-xyz"],
      }),
    ).rejects.toThrow(/not under/);
  });

  it("_exec with empty cwd inherits the parent process cwd (no migration regression)", async () => {
    // Before the migration, empty `cwd` meant "use spawn's default
    // (inherit parent cwd)". The migration introduced a `cwd ? ... : ""`
    // ternary; this test pins that empty-string sentinel still works.
    const ctx = makeMockCtx();
    const result = await __internal_exec(
      ctx,
      new StateStack(),
      new ThreadStore(),
      "pwd",
      [],
      "",
      0,
      "",
    );
    expect(result.exitCode).toBe(0);
    // Reflects process.cwd(), not fakeHome.
    expect(result.stdout.trim()).not.toBe(fs.realpathSync(fakeHome));
  });
});

/**
 * A missing spawn `cwd` used to surface as Node's cryptic
 * `spawn <cmd> ENOENT`. `resolveSpawnCwd` now validates existence first
 * and throws a clear, actionable message so an LLM agent can recover
 * (create the directory, then retry). Regression target: the agent
 * doing `setAgentCwd("/tmp/build")` before the `mkdir`.
 */
describe("_exec / _bash reject a nonexistent cwd with a clear error", () => {
  // Create the scratch dir INSIDE the project root so `safeDeleteDirectory`'s
  // containment guard accepts it (it refuses anything outside the project, so
  // a test can never delete the wrong thing).
  const projectRoot = fs.realpathSync(findPackageRoot(__dirname));
  let tmp: string;
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(projectRoot, ".test-shell-cwd-"));
  });
  afterEach(() => {
    safeDeleteDirectory(tmp, false);
  });

  it("_bash throws 'does not exist', not 'spawn sh ENOENT'", async () => {
    const ctx = makeMockCtx();
    const missing = path.join(tmp, "not-created-yet");
    await expect(
      __internal_bash(ctx, new StateStack(), new ThreadStore(), "pwd", missing, 0, ""),
    ).rejects.toThrow(/Working directory does not exist/);
  });

  it("a corrupted cwd (leaked tool-call markup) gets the fix-the-call message, not a missing-directory one", async () => {
    const ctx = makeMockCtx();
    // The exact shape observed in the wild: the model leaked a fragment of
    // its own function-calling markup as the argument value.
    await expect(
      __internal_bash(ctx, new StateStack(), new ThreadStore(), "pwd", "</parameter>\n", 0, ""),
    ).rejects.toThrow(/corrupted tool-call argument.*working directory is unchanged/s);
  });

  it("_exec throws 'does not exist' for a missing cwd", async () => {
    const ctx = makeMockCtx();
    const missing = path.join(tmp, "nope");
    await expect(
      __internal_exec(ctx, new StateStack(), new ThreadStore(), "pwd", [], missing, 0, ""),
    ).rejects.toThrow(/Working directory does not exist/);
  });

  it("rejects a cwd that exists but is a file (not a directory)", async () => {
    const ctx = makeMockCtx();
    const file = path.join(tmp, "afile");
    fs.writeFileSync(file, "x");
    await expect(
      __internal_bash(ctx, new StateStack(), new ThreadStore(), "pwd", file, 0, ""),
    ).rejects.toThrow(/is not a directory/);
  });

  it("still runs normally when the cwd exists", async () => {
    const ctx = makeMockCtx();
    const result = await __internal_bash(
      ctx,
      new StateStack(),
      new ThreadStore(),
      "pwd",
      tmp,
      0,
      "",
    );
    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe(fs.realpathSync(tmp));
  });
});

describe("_glob and symlinks", () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "agency-glob-symlink-"));
    fs.mkdirSync(path.join(root, "real"));
    fs.writeFileSync(path.join(root, "real", "a.md"), "a");
    fs.symlinkSync(path.join(root, "real", "a.md"), path.join(root, "real", "link.md"));
  });

  afterEach(async () => {
    await safeDeleteDirectory(root);
  });

  it("leaves symlinked entries out", async () => {
    expect(await _glob(root, "real", "*.md", 100)).toEqual(["a.md"]);
    expect(await _glob(path.join(root, "real"), ".", "*.md", 100)).toEqual(["a.md"]);
  });

  it("refuses a symlinked search dir below the root", async () => {
    fs.symlinkSync(path.join(root, "real"), path.join(root, "linked"));
    await expect(_glob(root, "linked", "*.md", 100)).rejects.toThrow(/is a symlink/);
  });

  it("refuses a link in the root spelling; the wrapper resolves that before the interrupt", async () => {
    fs.symlinkSync(path.join(root, "real"), path.join(root, "linked"));
    const linked = path.join(root, "linked");
    await expect(_glob(linked, ".", "*.md", 100)).rejects.toThrow(/symlink/);
    expect(await _glob(await _realDir(linked), ".", "*.md", 100)).toEqual(["a.md"]);
  });
});

describe("_glob honours .gitignore", () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "agency-glob-ignore-"));
    fs.mkdirSync(path.join(root, ".git"));
    fs.writeFileSync(path.join(root, ".gitignore"), "*.js\nout/\n.*\n");
    fs.writeFileSync(path.join(root, "a.md"), "a");
    fs.writeFileSync(path.join(root, "a.js"), "a");
    fs.mkdirSync(path.join(root, "out"));
    fs.writeFileSync(path.join(root, "out", "b.md"), "b");
    fs.mkdirSync(path.join(root, "keep", "sub"), { recursive: true });
    fs.writeFileSync(path.join(root, "keep", ".gitignore"), "!*.js\n");
    fs.writeFileSync(path.join(root, "keep", "c.js"), "c");
    fs.writeFileSync(path.join(root, "keep", "sub", "x.js"), "x");
    fs.mkdirSync(path.join(root, ".hidden"));
    fs.writeFileSync(path.join(root, ".hidden", "d.md"), "d");
    fs.mkdirSync(path.join(root, "node_modules", "pkg"), { recursive: true });
    fs.writeFileSync(path.join(root, "node_modules", "pkg", "package.json"), "{}");
    fs.symlinkSync(path.join(root, "out"), path.join(root, "linked"));
  });

  afterEach(async () => {
    await safeDeleteDirectory(root);
  });

  it("skips ignored files and folders, and lets a nested .gitignore un-ignore", async () => {
    expect((await _glob(root, ".", "**/*.{md,js}", 100)).sort()).toEqual([
      "a.md",
      "keep/c.js",
      "keep/sub/x.js",
    ]);
  });

  it("returns everything with the option off", async () => {
    expect((await _glob(root, ".", "**/*.{md,js}", 100, [], false)).sort()).toEqual([
      ".hidden/d.md",
      "a.js",
      "a.md",
      "keep/c.js",
      "keep/sub/x.js",
      "out/b.md",
    ]);
  });

  it("searches a folder named as the root, in both shapes", async () => {
    expect(await _glob(root, "out", "**/*.md", 100)).toEqual(["b.md"]);
    expect(await _glob(path.join(root, "out"), ".", "**/*.md", 100)).toEqual(["b.md"]);
    expect(await _glob(path.join(root, ".hidden"), ".", "*.md", 100)).toEqual(["d.md"]);
  });

  it("searches a folder named at the start of the pattern", async () => {
    expect(await _glob(root, ".", "out/*.md", 100)).toEqual(["out/b.md"]);
    expect(await _glob(root, ".", ".hidden/**/*.md", 100)).toEqual([".hidden/d.md"]);
    // SKIP_DIRS applies below the start of the walk, so a name in the prefix is searched.
    expect(await _glob(root, ".", "node_modules/pkg/*.json", 100)).toEqual([
      "node_modules/pkg/package.json",
    ]);
    // The walk starts inside keep and never visits keep itself.
    expect(await _glob(root, ".", "keep/**", 100, [], false)).not.toContain("keep");
  });

  it.each([
    [".claude/**/*.md", ".claude"],
    ["src/lib/*.ts", "src/lib"],
    ["src/app.ts", "src"],
    ["**/*.md", ""],
    ["{src,lib}/*.ts", ""],
    ["../other/*.md", ""],
    ["./src/*.ts", ""],
    ["{src/lib,test}/*.ts", ""],
  ])("globFixedPrefix(%s) is %j", (pattern, prefix) => {
    expect(globFixedPrefix(pattern)).toBe(prefix);
  });

  it("keeps results relative to dir when dir and a prefix are both given", async () => {
    expect(await _glob(root, "keep", "sub/*.js", 100)).toEqual(["sub/x.js"]);
  });

  it("matches nothing for a prefix that is not a folder under the root", async () => {
    expect(await _glob(root, ".", "missing/*.md", 100)).toEqual([]);
    expect(await _glob(root, ".", "../out/*.md", 100)).toEqual([]);
    expect(await _glob(root, ".", "a.md/*", 100)).toEqual([]);
    expect(await _glob(root, ".", "linked/*.md", 100)).toEqual([]);
    expect(await _glob(root, ".", "linked/sub/*.md", 100)).toEqual([]);
    // stat throws for these two, with ENOTDIR and with "outside dir".
    expect(await _glob(root, ".", "a.md/sub/*.md", 100)).toEqual([]);
    expect(await _glob(root, ".", "~/out/*.md", 100)).toEqual([]);
  });

  it("_globIncludingIgnored lists ignored files", async () => {
    expect(await _globIncludingIgnored(root, ".", "out/*.md", 100)).toEqual(["out/b.md"]);
    expect(await _globIncludingIgnored(root, ".", "*.js", 100)).toEqual(["a.js"]);
  });
});

describe("_ls honours .gitignore on a recursive listing", () => {
  let root: string;
  const paths = (entries: LsEntry[]) => entries.map((entry) => entry.path).sort();

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "agency-ls-ignore-"));
    fs.mkdirSync(path.join(root, ".git"));
    fs.writeFileSync(path.join(root, ".gitignore"), "*.js\nout/\n");
    fs.writeFileSync(path.join(root, "a.agency"), "a");
    fs.writeFileSync(path.join(root, "a.js"), "a");
    fs.mkdirSync(path.join(root, "out"));
    fs.writeFileSync(path.join(root, "out", "b.txt"), "b");
  });

  afterEach(async () => {
    await safeDeleteDirectory(root);
  });

  it("skips ignored entries on a recursive listing", async () => {
    expect(paths(await _ls(root, ".", true))).toEqual([".gitignore", "a.agency"]);
  });

  it("lists everything with the option off", async () => {
    expect(paths(await _ls(root, ".", true, 1000, [], false))).toEqual([
      ".gitignore",
      "a.agency",
      "a.js",
      "out",
      "out/b.txt",
    ]);
  });

  it("shows every entry on a plain listing, SKIP_DIRS and ignored ones included", async () => {
    expect(paths(await _ls(root, ".", false))).toEqual([
      ".git",
      ".gitignore",
      "a.agency",
      "a.js",
      "out",
    ]);
  });

  it("lists a folder named as the root, in both shapes", async () => {
    expect(paths(await _ls(root, "out", true))).toEqual(["b.txt"]);
    expect(paths(await _ls(path.join(root, "out"), ".", true))).toEqual(["b.txt"]);
  });

  it("returns nothing for a maxResults of 0 or less, and stops at maxResults", async () => {
    expect(await _ls(root, ".", true, 0)).toEqual([]);
    expect(await _ls(root, ".", true, -3)).toEqual([]);
    expect(await _ls(root, ".", false, 0)).toEqual([]);
    expect(await _ls(root, ".", true, 1, [], false)).toHaveLength(1);
  });

  it("fails when it cannot read the folder it was given", async () => {
    // A file stands in for an unreadable folder. With the option on, the
    // call fails in the .gitignore setup before the walk lists anything.
    await expect(_ls(root, "a.agency", true)).rejects.toThrow();
    await expect(_ls(root, "a.agency", false)).rejects.toThrow();
    // With the option off the walk reaches the listing, so this one needs
    // failOnUnreadableStart.
    await expect(_ls(root, "a.agency", true, 1000, [], false)).rejects.toThrow();
  });
});

describe("_exists and _stat report a symlink below the root as missing", () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "agency-probe-symlink-"));
    fs.writeFileSync(path.join(root, "CLAUDE.md"), "rules");
    fs.symlinkSync(path.join(root, "CLAUDE.md"), path.join(root, "AGENTS.md"));
  });

  afterEach(async () => {
    await safeDeleteDirectory(root);
  });

  it("returns false and missing for the link, and still sees the real file", async () => {
    expect(await _exists(root, "AGENTS.md")).toBe(false);
    expect((await _stat(root, "AGENTS.md")).type).toBe("missing");
    expect(await _exists(root, "CLAUDE.md")).toBe(true);
  });

  it("still applies allowedPaths to a link", async () => {
    const other = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "agency-probe-other-"));
    try {
      await expect(_exists(root, "AGENTS.md", [other])).rejects.toThrow(
        /not under any of the allowed paths/,
      );
    } finally {
      await safeDeleteDirectory(other);
    }
  });

  it("still refuses an upward escape", async () => {
    await expect(_exists(root, "../x")).rejects.toThrow(/outside dir/);
  });
});

describe("symlinked search dirs are refused by every walker", () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "agency-walk-symlink-"));
    fs.mkdirSync(path.join(root, "real"));
    fs.writeFileSync(path.join(root, "real", "a.md"), "needle");
    fs.symlinkSync(path.join(root, "real"), path.join(root, "linked"));
  });

  afterEach(async () => {
    await safeDeleteDirectory(root);
  });

  const needle = {
    pattern: "needle",
    flags: "",
    ignoreCase: false,
    wholeWord: false,
    filesOnly: false,
    invert: false,
  };

  it("_grep refuses a symlinked search dir below the root", async () => {
    await expect(_grep(root, "linked", needle, 10)).rejects.toThrow(/is a symlink/);
    const real = await _grep(root, "real", needle, 10);
    expect(real.length).toBe(1);
  });

  it("_glob returns nothing for a non-positive maxResults", async () => {
    expect(await _glob(root, "real", "*.md", 0)).toEqual([]);
    expect(await _glob(root, "real", "*.md", -3)).toEqual([]);
  });
});

describe("_grep honours .gitignore", () => {
  let root: string;
  const query = {
    pattern: "needle",
    flags: "",
    ignoreCase: false,
    wholeWord: false,
    filesOnly: true,
    invert: false,
  };

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "agency-grep-ignore-"));
    fs.writeFileSync(path.join(root, ".gitignore"), "*.js\nout/\n");
    fs.writeFileSync(path.join(root, "a.agency"), "needle\n");
    fs.writeFileSync(path.join(root, "a.js"), "needle\n");
    fs.mkdirSync(path.join(root, "out"));
    fs.writeFileSync(path.join(root, "out", "b.txt"), "needle\n");
    fs.mkdirSync(path.join(root, "keep"));
    fs.writeFileSync(path.join(root, "keep", ".gitignore"), "!*.js\n");
    fs.writeFileSync(path.join(root, "keep", "c.js"), "needle\n");
  });

  afterEach(async () => {
    await safeDeleteDirectory(root);
  });

  it("skips ignored files and directories, and lets a nested .gitignore un-ignore", async () => {
    const hits = (await _grep(root, ".", query, 100)) as string[];
    expect(hits.sort()).toEqual(["a.agency", "keep/c.js"]);
  });

  it("applies a .gitignore above the search root, up to the repository root", async () => {
    // The root .gitignore ignores *.js; the search starts in `keep`, whose
    // own .gitignore un-ignores it, and in `sub`, which has none.
    fs.mkdirSync(path.join(root, ".git"));
    fs.mkdirSync(path.join(root, "sub"));
    fs.writeFileSync(path.join(root, "sub", "d.js"), "needle\n");
    fs.writeFileSync(path.join(root, "sub", "d.txt"), "needle\n");
    const inSub = (await _grep(root, "sub", query, 100)) as string[];
    expect(inSub.sort()).toEqual(["d.txt"]);
    const inKeep = (await _grep(root, "keep", query, 100)) as string[];
    expect(inKeep.sort()).toEqual(["c.js"]);
  });

  it("does not follow a symlinked .gitignore below the root", async () => {
    // A link named .gitignore inside `sub` points at rules outside the root
    // that would ignore *.txt. It is a link below the root, so it is not read.
    fs.mkdirSync(path.join(root, "sub"));
    fs.writeFileSync(path.join(root, "sub", "e.txt"), "needle\n");
    const outside = fs.mkdtempSync(
      path.join(fs.realpathSync(os.tmpdir()), "agency-gitignore-outside-"),
    );
    try {
      fs.writeFileSync(path.join(outside, "rules"), "*.txt\n");
      fs.symlinkSync(path.join(outside, "rules"), path.join(root, "sub", ".gitignore"));
      const hits = (await _grep(root, "sub", query, 100)) as string[];
      expect(hits).toEqual(["e.txt"]);
    } finally {
      await safeDeleteDirectory(outside);
    }
  });

  it("searches everything when respectGitignore is false", async () => {
    const hits = (await _grep(root, ".", query, 100, [], false)) as string[];
    expect(hits.sort()).toEqual(["a.agency", "a.js", "keep/c.js", "out/b.txt"]);
  });
});

describe("a folder named as the search root is searched whatever the .gitignore files above it say", () => {
  let root: string;
  const query = {
    pattern: "needle",
    flags: "",
    ignoreCase: false,
    wholeWord: false,
    filesOnly: true,
    invert: false,
  };

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "agency-named-folder-"));
    // Without the .git folder, no .gitignore above a search folder applies.
    fs.mkdirSync(path.join(root, ".git"));
    fs.writeFileSync(path.join(root, ".gitignore"), "*.js\nout/\n.*\n");
    fs.mkdirSync(path.join(root, "out"));
    fs.writeFileSync(path.join(root, "out", "b.txt"), "needle\n");
    fs.writeFileSync(path.join(root, "out", "c.js"), "needle\n");
    fs.writeFileSync(path.join(root, "out", "f.log"), "needle\n");
    fs.writeFileSync(path.join(root, "out", ".gitignore"), "*.log\n");
    fs.mkdirSync(path.join(root, ".hidden"));
    fs.writeFileSync(path.join(root, ".hidden", "d.txt"), "needle\n");
    fs.mkdirSync(path.join(root, "src"));
    fs.writeFileSync(path.join(root, "src", "e.js"), "needle\n");
    fs.writeFileSync(path.join(root, "src", "e.txt"), "needle\n");
    // A folder of repositories, laid out like .worktrees: each holds a .git
    // file and its own .gitignore.
    const worktree = path.join(root, ".worktrees", "wt");
    fs.mkdirSync(worktree, { recursive: true });
    fs.writeFileSync(path.join(worktree, ".git"), "gitdir: elsewhere\n");
    fs.writeFileSync(path.join(worktree, ".gitignore"), "*.log\n");
    fs.writeFileSync(path.join(worktree, "a.txt"), "needle\n");
    fs.writeFileSync(path.join(worktree, "a.log"), "needle\n");
    // A folder that ignores itself, as uv and `python -m venv` write it.
    fs.mkdirSync(path.join(root, "venv", "lib"), { recursive: true });
    fs.writeFileSync(path.join(root, "venv", ".gitignore"), "*\n");
    fs.writeFileSync(path.join(root, "venv", "a.txt"), "needle\n");
    fs.writeFileSync(path.join(root, "venv", "lib", ".gitignore"), "*.log\n");
    fs.writeFileSync(path.join(root, "venv", "lib", "b.txt"), "needle\n");
    fs.writeFileSync(path.join(root, "venv", "lib", "c.log"), "needle\n");
    // Like .venv-laya: ignored from above by `.*`, and by its own `*`.
    fs.mkdirSync(path.join(root, ".venv"));
    fs.writeFileSync(path.join(root, ".venv", ".gitignore"), "*\n");
    fs.writeFileSync(path.join(root, ".venv", "x.txt"), "needle\n");
    // An allow-list .gitignore, which keeps its folders.
    fs.mkdirSync(path.join(root, "allow"));
    fs.writeFileSync(path.join(root, "allow", ".gitignore"), "*\n!*/\n!*.txt\n");
    fs.writeFileSync(path.join(root, "allow", "a.txt"), "needle\n");
    fs.writeFileSync(path.join(root, "allow", "b.md"), "needle\n");
  });

  afterEach(async () => {
    await safeDeleteDirectory(root);
  });

  /** The files holding "needle", searched the way the public tools call _grep. */
  async function foundAsRoot(folder: string): Promise<string[]> {
    const hits = (await _grep(path.join(root, folder), ".", query, 100)) as string[];
    return hits.sort();
  }

  /** The same search, with the folder as `dir` below the root. */
  async function foundBelowRoot(folder: string): Promise<string[]> {
    const hits = (await _grep(root, folder, query, 100)) as string[];
    return hits.sort();
  }

  it("searches a folder a rule above it ignores, and keeps that folder's own .gitignore", async () => {
    expect(await foundAsRoot("out")).toEqual(["b.txt", "c.js"]);
    expect(await foundBelowRoot("out")).toEqual(["b.txt", "c.js"]);
  });

  it("searches a dot folder under a .* rule", async () => {
    expect(await foundAsRoot(".hidden")).toEqual(["d.txt"]);
    expect(await foundBelowRoot(".hidden")).toEqual(["d.txt"]);
  });

  it("keeps the rules above a folder they ignore only part of", async () => {
    expect(await foundAsRoot("src")).toEqual(["e.txt"]);
    expect(await foundBelowRoot("src")).toEqual(["e.txt"]);
  });

  it("applies each repository's own .gitignore inside an ignored folder of repositories", async () => {
    expect(await foundAsRoot(".worktrees")).toEqual(["wt/a.txt"]);
  });

  it("searches a folder whose own .gitignore ignores everything in it, and keeps the files below it", async () => {
    expect(await foundAsRoot("venv")).toEqual(["a.txt", "lib/b.txt"]);
    expect(await foundBelowRoot("venv")).toEqual(["a.txt", "lib/b.txt"]);
    expect((await _glob(root, ".", "venv/**/*.txt", 100)).sort()).toEqual([
      "venv/a.txt",
      "venv/lib/b.txt",
    ]);
  });

  it("searches a folder ignored both from above and by its own .gitignore", async () => {
    expect(await foundAsRoot(".venv")).toEqual(["x.txt"]);
    expect(await foundBelowRoot(".venv")).toEqual(["x.txt"]);
  });

  it("still skips that folder in a search that starts above it", async () => {
    const fromRoot = await foundAsRoot(".");
    expect(fromRoot.filter((hit) => hit.startsWith("venv/"))).toEqual([]);
    expect(fromRoot).toContain("src/e.txt");
  });

  it("keeps a folder's own allow-list .gitignore", async () => {
    expect(await foundAsRoot("allow")).toEqual(["a.txt"]);
  });
});

describe("_grep stops at maxResults inside one file", () => {
  let root: string;
  const query = {
    pattern: "needle",
    flags: "",
    ignoreCase: false,
    wholeWord: false,
    filesOnly: false,
    invert: false,
  };
  const MATCHING_LINES = 5000;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "agency-grep-cap-"));
    const lines = Array.from({ length: MATCHING_LINES }, (_, index) => `needle ${index}`);
    fs.writeFileSync(path.join(root, "big.txt"), lines.join("\n") + "\n");
    fs.writeFileSync(path.join(root, "other.txt"), "needle here\nnothing\n");
  });

  afterEach(async () => {
    await safeDeleteDirectory(root);
  });

  it("returns exactly maxResults matches from a file with far more", async () => {
    const hits = await _grep(root, ".", query, 3);
    expect(hits.length).toBe(3);
  });

  it("with filesOnly returns each file once and never more files than maxResults", async () => {
    const all = (await _grep(root, ".", { ...query, filesOnly: true }, 10)) as string[];
    expect(all.sort()).toEqual(["big.txt", "other.txt"]);
    const one = await _grep(root, ".", { ...query, filesOnly: true }, 1);
    expect(one.length).toBe(1);
  });

  it("with invert does not report the line after the final newline", async () => {
    const hits = await _grep(root, ".", { ...query, invert: true }, 100);
    expect(hits).toEqual([{ file: "other.txt", line: 2, text: "nothing" }]);
  });
});

describe("_searchTarget resolves what a listing or search tool was given", () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "agency-search-target-"));
    fs.writeFileSync(path.join(root, "notes.md"), "needle\nhay\nneedle again\n");
    fs.mkdirSync(path.join(root, "sub"));
    fs.writeFileSync(path.join(root, "sub", "b.md"), "needle\n");
  });

  afterEach(async () => {
    await safeDeleteDirectory(root);
  });

  it("a directory is the root itself, with no file", async () => {
    expect(await _searchTarget(root, "grep")).toEqual({ dir: root, file: null });
    expect(await _searchTarget(root, "ls")).toEqual({ dir: root, file: null });
  });

  it("grep may be given a file: the parent is the root and the name is the file", async () => {
    expect(await _searchTarget(path.join(root, "notes.md"), "grep")).toEqual({
      dir: root,
      file: "notes.md",
    });
  });

  it("ls and glob refuse a file, and each says what to do instead", async () => {
    const file = path.join(root, "notes.md");
    await expect(_searchTarget(file, "ls")).rejects.toThrow(
      `"${file}" is a file, not a directory. Call read to see its contents.`,
    );
    await expect(_searchTarget(file, "glob")).rejects.toThrow(
      `"${file}" is a file, not a directory. Pass its parent directory and a pattern that matches its name.`,
    );
  });

  it("a missing path is a failure that names the path, for every tool", async () => {
    const missing = path.join(root, "nope.md");
    const message = `No file or directory at "${missing}". Check the spelling, or call ls on its parent directory to see what is there.`;
    await expect(_searchTarget(missing, "grep")).rejects.toThrow(message);
    await expect(_searchTarget(missing, "ls")).rejects.toThrow(message);
    await expect(_searchTarget(missing, "glob")).rejects.toThrow(message);
  });
});

describe("_searchTargetIn resolves a grep path against a cwd", () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "agency-search-target-in-"));
    fs.writeFileSync(path.join(root, "notes.md"), "needle\n");
    fs.mkdirSync(path.join(root, "sub"));
  });

  afterEach(async () => {
    await safeDeleteDirectory(root);
  });

  it("a relative directory resolves under the cwd, and keeps the path as written", async () => {
    expect(await _searchTargetIn("sub", root, "expand")).toEqual({
      dir: path.join(root, "sub"),
      file: null,
      argument: "sub",
    });
  });

  it("a relative file splits into its real parent and its name", async () => {
    expect(await _searchTargetIn("notes.md", root, "expand")).toEqual({
      dir: root,
      file: "notes.md",
      argument: "notes.md",
    });
  });

  it("dot is the cwd itself", async () => {
    expect(await _searchTargetIn(".", root, "expand")).toEqual({
      dir: root,
      file: null,
      argument: ".",
    });
  });

  it("a missing path rejects with the message the grep tool gives", async () => {
    await expect(_searchTargetIn("nope", root, "expand")).rejects.toThrow(
      /No file or directory at/,
    );
  });

  it("a quoted tilde stays a literal directory name under the cwd", async () => {
    fs.mkdirSync(path.join(root, "~"));
    expect(await _searchTargetIn("~", root, "literal")).toEqual({
      dir: path.join(root, "~"),
      file: null,
      argument: "~",
    });
  });

  it("an unquoted tilde is the home directory, and the argument is expanded the way bash hands it to grep", async () => {
    const target = await _searchTargetIn("~", root, "expand");
    expect(target.dir).toBe(fs.realpathSync(os.homedir()));
    expect(target.argument).toBe(os.homedir());
  });

  it("another user's home is refused", async () => {
    await expect(_searchTargetIn("~root", root, "expand")).rejects.toThrow(/not supported/);
  });

  it("an empty cwd is refused", async () => {
    await expect(_searchTargetIn("sub", "", "expand")).rejects.toThrow(
      "grep refused: cwd must not be empty.",
    );
  });
});

describe("_grep searches one file when given its name", () => {
  let root: string;
  const needle = {
    pattern: "needle",
    flags: "",
    ignoreCase: false,
    wholeWord: false,
    filesOnly: false,
    invert: false,
  };

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "agency-grep-file-"));
    fs.writeFileSync(path.join(root, "notes.md"), "needle\nhay\nneedle again\n");
    fs.writeFileSync(path.join(root, "other.md"), "needle\n");
    // An explicit file is searched even when .gitignore ignores it, the
    // way grep searches a file named on its command line.
    fs.writeFileSync(path.join(root, ".gitignore"), "notes.md\n");
  });

  afterEach(async () => {
    await safeDeleteDirectory(root);
  });

  it("reports only that file's lines, named by the file", async () => {
    const hits = await _grep(root, ".", needle, 10, undefined, true, "notes.md");
    expect(hits).toEqual([
      { file: "notes.md", line: 1, text: "needle" },
      { file: "notes.md", line: 3, text: "needle again" },
    ]);
  });

  it("stops at maxResults and honours filesOnly", async () => {
    const one = await _grep(root, ".", needle, 1, undefined, true, "notes.md");
    expect(one.length).toBe(1);
    const files = await _grep(
      root,
      ".",
      { ...needle, filesOnly: true },
      10,
      undefined,
      true,
      "notes.md",
    );
    expect(files).toEqual(["notes.md"]);
  });

  it("still applies allowedPaths to the file", async () => {
    await expect(
      _grep(root, ".", needle, 10, [path.join(root, "elsewhere")], true, "notes.md"),
    ).rejects.toThrow(/not under any of the allowed paths/);
  });

  it("resolves the file under dir, and reports it relative to dir", async () => {
    fs.mkdirSync(path.join(root, "sub"));
    fs.writeFileSync(path.join(root, "sub", "deep.md"), "needle\n");
    const hits = await _grep(root, "sub", needle, 10, undefined, true, "deep.md");
    expect(hits).toEqual([{ file: "deep.md", line: 1, text: "needle" }]);
  });
});

describe("searches keep to file limits", () => {
  let root: string;
  const none = { allowedDirs: [], allowedFiles: [], disallowedDirs: [], disallowedFiles: [] };
  const query = {
    pattern: "token",
    flags: "",
    ignoreCase: false,
    wholeWord: false,
    filesOnly: true,
    invert: false,
  };
  const paths = (entries: LsEntry[]) => entries.map((entry) => entry.path).sort();

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "agency-search-limits-"));
    fs.writeFileSync(path.join(root, "notes.md"), "token\n");
    fs.writeFileSync(path.join(root, "secret.json"), "token\n");
    // A dot folder the walk does not skip by name, as it skips `.git`.
    fs.mkdirSync(path.join(root, ".secrets"));
    fs.writeFileSync(path.join(root, ".secrets", "key.txt"), "token\n");
    fs.mkdirSync(path.join(root, "serving"));
    fs.writeFileSync(path.join(root, "serving", "key.json"), "token\n");
  });

  afterEach(async () => {
    await safeDeleteDirectory(root);
  });

  it("grep finds nothing inside a disallowed folder, and still searches the rest", async () => {
    const limits = { ...none, disallowedDirs: ["**/.secrets"] };
    const hits = (await _grep(root, ".", query, 100, [], false, null, limits)) as string[];
    expect(hits.sort()).toEqual(["notes.md", "secret.json", "serving/key.json"]);
  });

  it("a recursive ls does not list a disallowed folder itself", async () => {
    const limits = { ...none, disallowedDirs: ["**/serving"] };
    expect(paths(await _ls(root, ".", true, 1000, [], false, limits))).toEqual([
      ".secrets",
      ".secrets/key.txt",
      "notes.md",
      "secret.json",
    ]);
  });

  it("a plain ls does not list a disallowed file", async () => {
    const limits = { ...none, disallowedFiles: ["**/secret.json"] };
    expect(paths(await _ls(root, ".", false, 1000, [], false, limits))).toEqual([
      ".secrets",
      "notes.md",
      "serving",
    ]);
  });

  it("reads `.` in an entry as baseDir", async () => {
    const limits = { ...none, disallowedFiles: ["./secret.json"] };
    const found = await _glob(root, ".", "*.{md,json}", 100, [], false, limits, root);
    expect(found.sort()).toEqual(["notes.md"]);
  });

  it("refuses to start in a refused folder, and to grep a refused file", async () => {
    const serving = { ...none, disallowedDirs: ["**/serving"] };
    await expect(_ls(root, "serving", false, 1000, [], false, serving)).rejects.toThrow(
      /disallowedDirs/,
    );
    await expect(_searchTarget(path.join(root, "serving"), "ls", serving)).rejects.toThrow(
      /disallowedDirs/,
    );
    const secret = { ...none, disallowedFiles: ["**/secret.json"] };
    await expect(_searchTarget(path.join(root, "secret.json"), "grep", secret)).rejects.toThrow(
      /disallowedFiles/,
    );
    await expect(_grep(root, ".", query, 100, [], false, "secret.json", secret)).rejects.toThrow(
      /disallowedFiles/,
    );
  });

  it("starts in a folder when only allowedFiles is set", async () => {
    const markdown = { ...none, allowedFiles: ["**/*.md"] };
    await expect(_searchTarget(root, "glob", markdown)).resolves.toEqual({ dir: root, file: null });
  });
});

describe("a line that would leave the sandbox", () => {
  afterEach(() => setSubprocessRunInfo({ depth: 0 }));

  it("is refused only in a program that is itself in the sandbox", () => {
    expect(_leaveSandboxRefusal("gh needs the network")).toBe("");
    setSubprocessRunInfo({ depth: 1, insideSandbox: true });
    expect(_leaveSandboxRefusal("gh needs the network")).toContain("gh needs the network");
  });
});
