import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NO_FILE_LIMITS, type FileLimits } from "./fileLimits.js";
import { _refusedNamesUnder, type RealSearch } from "./refusedNames.js";
import { _skipDirNames } from "./shell.js";
import { safeDeleteDirectory } from "../utils.js";

describe("_refusedNamesUnder, the names a real grep must skip", () => {
  let root: string;

  function add(...segments: string[]): void {
    const file = path.join(root, ...segments);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "token\n");
  }

  const under = (limits: Partial<FileLimits>, more: Partial<RealSearch> = {}) =>
    _refusedNamesUnder(
      { folders: [root], globs: [], named: [root], skipped: _skipDirNames(), ...more },
      { ...NO_FILE_LIMITS, ...limits },
      root,
    );

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "agency-refused-names-"));
    add("notes.md");
    add("secret.json");
    add("serving", "key.json");
  });
  afterEach(async () => {
    await safeDeleteDirectory(root);
  });

  it("names each refused entry once, and never looks inside a refused folder", async () => {
    add("sub", "secret.json");
    const names = await under({
      disallowedDirs: ["**/serving"],
      disallowedFiles: ["**/secret.json", "**/key.json"],
    });
    expect(names.sort()).toEqual(["secret.json", "serving"]);
  });

  it("names a refused file .gitignore ignores, in any case, because a real grep reads it", async () => {
    fs.writeFileSync(path.join(root, ".gitignore"), "secret.json\n");
    expect(await under({ disallowedFiles: ["**/SECRET.json"] })).toEqual(["secret.json"]);
  });

  it("names a link a glob matches when it leads to a refused file or to a folder", async () => {
    fs.symlinkSync(path.join(root, "secret.json"), path.join(root, "link.txt"));
    fs.symlinkSync(path.join(root, "serving"), path.join(root, "linked.txt"));
    fs.symlinkSync(path.join(root, "notes.md"), path.join(root, "fine.txt"));
    fs.symlinkSync(path.join(root, "gone"), path.join(root, "dangling.txt"));
    fs.symlinkSync(path.join(root, "secret.json"), path.join(root, "other.md"));
    const limits = { disallowedFiles: ["**/secret.json"] };
    const globs = [{ folder: root, glob: "*.txt" }];
    const names = await under(limits, { folders: [], globs });
    expect(names.sort()).toEqual(["link.txt", "linked.txt"]);
  });

  it("lets a link to an allowed file share its name with a real file", async () => {
    fs.symlinkSync(path.join(root, "notes.md"), path.join(root, "CLAUDE.md"));
    add("pkg", "CLAUDE.md");
    const limits = { disallowedFiles: ["**/secret.json"] };
    const globs = [{ folder: root, glob: "*" }];
    expect(await under(limits, { globs })).toEqual(["secret.json"]);
  });

  it("is not stopped by many links to allowed files", async () => {
    for (let index = 0; index < 120; index += 1) {
      fs.symlinkSync(path.join(root, "notes.md"), path.join(root, `link${index}.txt`));
    }
    const limits = { disallowedFiles: ["**/secret.json"] };
    const globs = [{ folder: root, glob: "*" }];
    expect(await under(limits, { folders: [], globs })).toEqual(["secret.json"]);
  });

  it("says it is a link when a refused link shares its name with an allowed file", async () => {
    fs.symlinkSync(path.join(root, "secret.json"), path.join(root, "CLAUDE.md"));
    add("pkg", "CLAUDE.md");
    const limits = { disallowedFiles: ["**/secret.json"] };
    const globs = [{ folder: root, glob: "*.md" }];
    await expect(under(limits, { globs })).rejects.toThrow(/`CLAUDE.md` here is a link/);
  });

  it("names nothing with no limits, or when nothing here is refused", async () => {
    expect(await under({})).toEqual([]);
    expect(await under({ disallowedDirs: ["**/private/serving"] })).toEqual([]);
  });

  it("looks in a folder the command does not skip", async () => {
    add("dist", "built.key");
    const limits = { disallowedFiles: ["**/*.key"] };
    expect(await under(limits)).toEqual([]);
    const skipped = _skipDirNames().filter((name) => name !== "dist");
    expect(await under(limits, { skipped })).toEqual(["built.key"]);
  });

  it("names only the files a glob matches, and none below its folder", async () => {
    add("other.pem");
    add("sub", "deep.json");
    const limits = {
      disallowedFiles: [path.join(root, "secret.json"), "**/*.pem", "**/deep.json"],
    };
    const glob = (text: string) => ({ folders: [], globs: [{ folder: root, glob: text }] });
    expect(await under(limits, glob("*.json"))).toEqual(["secret.json"]);
    // An allowed file of the same name further down is not searched.
    add("docs", "secret.json");
    expect(await under(limits, glob("*.json"))).toEqual(["secret.json"]);
    expect(await under(limits, glob("*.md"))).toEqual([]);
  });

  it("fails when an allowed entry has a refused entry's name", async () => {
    add("docs", "secret.json");
    const limits = { disallowedFiles: [path.join(root, "secret.json")] };
    await expect(under(limits)).rejects.toThrow(/skip every `secret.json`/);
  });

  it("fails when a path the command names has a refused entry's name", async () => {
    const limits = { disallowedFiles: ["**/secret.json"] };
    const named = [root, path.join(root, "docs", "secret.json")];
    await expect(under(limits, { named })).rejects.toThrow(/skip every `secret.json`/);
  });

  it("fails for more names than a command line should hold", async () => {
    for (let i = 0; i <= 100; i++) add(`k${i}.pem`);
    await expect(under({ disallowedFiles: ["**/*.pem"] })).rejects.toThrow(/over 100 names/);
  });
});
