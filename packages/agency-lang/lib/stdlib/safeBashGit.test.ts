import fs from "fs";
import os from "os";
import path from "path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  _startsWithWorktreeAdd,
  _worktreeTarget,
  WORKTREE_EMPTY,
  WORKTREE_EXISTS,
  WORKTREE_IN_GIT,
  WORKTREE_IN_GIT_DIR,
  WORKTREE_IN_HOOKS,
  WORKTREE_OUTSIDE,
} from "./safeBashGit.js";

// A repository laid out with each way past the old check: git's own
// folder, links to it and out of the folder, a dangling link, and a hooks
// folder inside the work tree (husky's `.husky`).
let root = "";
let repo = "";
let hooks = "";

beforeAll(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "safebash-worktree-")));
  repo = path.join(root, "repo");
  fs.mkdirSync(path.join(repo, ".git", "hooks"), { recursive: true });
  fs.mkdirSync(path.join(repo, ".husky"));
  fs.writeFileSync(path.join(repo, ".husky", "pre-commit"), "");
  fs.mkdirSync(path.join(repo, "existing"));
  fs.mkdirSync(path.join(repo, ".worktrees", "old", "src"), { recursive: true });
  fs.mkdirSync(path.join(root, "elsewhere"));
  fs.symlinkSync(path.join(repo, ".git", "hooks"), path.join(repo, "h"));
  fs.symlinkSync(path.join(root, "elsewhere"), path.join(repo, "o"));
  fs.symlinkSync(path.join(root, "nowhere"), path.join(repo, "d"));
  hooks = path.join(repo, ".husky");
});

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe("_startsWithWorktreeAdd", () => {
  it.each([
    "git worktree add .worktrees/x x; ls {1..3}",
    "  git worktree add -b x .worktrees/x\nls {1..3}",
    "cd repo && git worktree add x x; ls {1..3}",
    'cd "my repo" && git worktree add x x; ls {1..3}',
    "git -C '../my repo' --no-pager worktree add x x; ls {1..3}",
  ])("is true for %j", (line) => {
    expect(_startsWithWorktreeAdd(line)).toBe(true);
  });

  it.each([
    "git commit -m 'git worktree add docs'; ls {1..3}",
    "echo git worktree add x; ls {1..3}",
    "git worktree list; ls {1..3}",
    "git worktree address; ls {1..3}",
    "cat > notes <<'EOF'\ngit worktree add x\nEOF",
  ])("is false for %j", (line) => {
    expect(_startsWithWorktreeAdd(line)).toBe(false);
  });
});

describe("_worktreeTarget", () => {
  it("takes a path that does not exist yet, inside the folder, under its real spelling", async () => {
    expect(await _worktreeTarget(".worktrees/new", repo, "")).toEqual({
      path: path.join(repo, ".worktrees", "new"),
      problem: "",
    });
  });

  it.each([
    ["existing", WORKTREE_EMPTY],
    [".husky/pre-commit", WORKTREE_EXISTS],
    [".worktrees/old", WORKTREE_EXISTS],
    ["h", WORKTREE_IN_GIT],
    ["o", WORKTREE_OUTSIDE],
    ["d", WORKTREE_EXISTS],
    ["../x", WORKTREE_OUTSIDE],
    [".git/hooks", WORKTREE_IN_GIT],
    [".Git/hooks/new", WORKTREE_IN_GIT],
  ])("refuses %s", async (text, problem) => {
    expect((await _worktreeTarget(text, repo, "")).problem).toBe(problem);
  });

  it("refuses `.GIT/hooks`, however the file system spells it", async () => {
    // On a case-insensitive disk `.GIT/hooks` is git's own folder and
    // exists; elsewhere it is a new folder named `.GIT`. Both are refused.
    expect((await _worktreeTarget(".GIT/hooks", repo, "")).problem).not.toBe("");
  });

  it("refuses an absolute path elsewhere", async () => {
    expect((await _worktreeTarget(path.join(root, "elsewhere", "x"), repo, "")).problem).toBe(
      WORKTREE_OUTSIDE,
    );
  });

  it("refuses any path when the folder it runs in is inside `.git`", async () => {
    expect((await _worktreeTarget("newdir", path.join(repo, ".git"), "")).problem).toBe(
      WORKTREE_IN_GIT,
    );
  });

  it("refuses a path at or under core.hooksPath", async () => {
    expect((await _worktreeTarget(".husky/_", repo, hooks)).problem).toBe(WORKTREE_IN_HOOKS);
    expect((await _worktreeTarget(".worktrees/new", repo, hooks)).problem).toBe("");
  });

  it("refuses a path at or under the git folder, when it is not named `.git`", async () => {
    // A `.git` file pointing at `gd/`, as `git init --separate-git-dir` makes.
    const gitDir = path.join(repo, "gd");
    fs.mkdirSync(path.join(gitDir, "hooks"), { recursive: true });
    expect((await _worktreeTarget("gd/newdir", repo, "", gitDir)).problem).toBe(
      WORKTREE_IN_GIT_DIR,
    );
    expect((await _worktreeTarget("gd/hooks", repo, "", gitDir)).problem).toBe(WORKTREE_EMPTY);
    expect((await _worktreeTarget(".worktrees/new", repo, "", gitDir)).problem).toBe("");
  });
});
