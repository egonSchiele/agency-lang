import fs from "fs";
import os from "os";
import path from "path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  _worktreeTarget,
  WORKTREE_EXISTS,
  WORKTREE_IN_GIT,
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
  fs.mkdirSync(path.join(repo, "existing"));
  fs.mkdirSync(path.join(root, "elsewhere"));
  fs.symlinkSync(path.join(repo, ".git", "hooks"), path.join(repo, "h"));
  fs.symlinkSync(path.join(root, "elsewhere"), path.join(repo, "o"));
  fs.symlinkSync(path.join(root, "nowhere"), path.join(repo, "d"));
  hooks = path.join(repo, ".husky");
});

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe("_worktreeTarget", () => {
  it("takes a path that does not exist yet, inside the folder, under its real spelling", async () => {
    expect(await _worktreeTarget(".worktrees/new", repo, "")).toEqual({
      path: path.join(repo, ".worktrees", "new"),
      problem: "",
    });
  });

  it.each([
    ["existing", WORKTREE_EXISTS],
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
});
