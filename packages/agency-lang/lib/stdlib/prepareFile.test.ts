import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "fs";
import os from "os";
import path from "path";
import { NO_FILE_LIMITS } from "./fileLimits.js";
import { _prepareFile } from "./fs.js";

// `baseDir` is a link to the fixture folder, so a `./...` entry in a limit
// list is spelled with the real path, as it is when `.` is substituted.
describe("_prepareFile", () => {
  let fixture: string;
  let base: string;

  beforeEach(() => {
    fixture = realpathSync(mkdtempSync(path.join(os.tmpdir(), "prepare-file-")));
    const linkParent = mkdtempSync(path.join(os.tmpdir(), "prepare-file-link-"));
    base = path.join(linkParent, "base");
    symlinkSync(fixture, base);
  });

  afterEach(() => {
    rmSync(fixture, { recursive: true, force: true });
    rmSync(path.dirname(base), { recursive: true, force: true });
  });

  it("refuses a file under a disallowed folder", async () => {
    mkdirSync(path.join(fixture, "repo", ".git"), { recursive: true });
    writeFileSync(path.join(fixture, "repo", ".git", "config"), "x");
    const limits = { ...NO_FILE_LIMITS, disallowedDirs: ["**/.git"] };
    await expect(_prepareFile("repo/.git/config", "read", false, limits, base)).rejects.toThrow(
      "disallowedDirs",
    );
  });

  it("judges a link by where it lands", async () => {
    const elsewhere = realpathSync(mkdtempSync(path.join(os.tmpdir(), "prepare-file-out-")));
    try {
      writeFileSync(path.join(elsewhere, "x"), "x");
      mkdirSync(path.join(fixture, "repo"));
      symlinkSync(elsewhere, path.join(fixture, "repo", "out"));
      const limits = { ...NO_FILE_LIMITS, allowedDirs: [path.join(fixture, "repo")] };
      await expect(_prepareFile("repo/out/x", "read", false, limits, base)).rejects.toThrow(
        "allowedDirs",
      );
    } finally {
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  it("returns the real folder and name when nothing is limited", async () => {
    writeFileSync(path.join(fixture, "a.txt"), "x");
    const found = await _prepareFile("a.txt", "read", false, NO_FILE_LIMITS, base);
    expect(found).toEqual({ dir: fixture, filename: "a.txt" });
  });
});
