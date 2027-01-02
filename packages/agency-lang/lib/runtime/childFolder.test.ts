import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "fs";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deleteChildFolder, deleteOpenChildFolders, makeChildFolder } from "./childFolder.js";

let root: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "child-folder-")));
  vi.stubEnv("TMPDIR", root);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe("a contained child's folder", () => {
  it("is deleted once its child has ended", () => {
    const folder = makeChildFolder();
    mkdirSync(path.join(folder, "deep"));
    deleteChildFolder(folder);
    expect(existsSync(folder)).toBe(false);
    // The child may have deleted it already.
    deleteChildFolder(folder);
  });

  it("is left alone when a link has taken its place", () => {
    const victim = path.join(root, "victim");
    mkdirSync(victim);
    const folder = makeChildFolder();
    rmSync(folder, { recursive: true });
    symlinkSync(victim, folder);
    deleteChildFolder(folder);
    expect(existsSync(victim)).toBe(true);
  });

  it("is deleted when the process exits before its child has ended", () => {
    const folder = makeChildFolder();
    expect(process.listeners("exit")).toContain(deleteOpenChildFolders);
    deleteOpenChildFolders();
    expect(existsSync(folder)).toBe(false);
  });
});
