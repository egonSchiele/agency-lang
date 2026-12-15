import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "fs";
import os from "os";
import path from "path";
import { NO_FILE_LIMITS } from "./fileLimits.js";
import { _accessesRefusal, _prepareFile } from "./fs.js";

/** Whether the temp folder's filesystem ignores case (APFS, by default). */
function ignoresCase(): boolean {
  const probeDir = mkdtempSync(path.join(os.tmpdir(), "prepare-file-case-"));
  try {
    writeFileSync(path.join(probeDir, "probe"), "x");
    return existsSync(path.join(probeDir, "PROBE"));
  } finally {
    rmSync(probeDir, { recursive: true, force: true });
  }
}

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

  it("refuses a link named in disallowedFiles whose target has another name", async () => {
    mkdirSync(path.join(fixture, "shared"));
    writeFileSync(path.join(fixture, "shared", "env.production"), "SECRET=1");
    mkdirSync(path.join(fixture, "repo"));
    symlinkSync("../shared/env.production", path.join(fixture, "repo", ".env"));
    const limits = { ...NO_FILE_LIMITS, disallowedFiles: ["**/.env"] };
    await expect(_prepareFile("repo/.env", "read", false, limits, base)).rejects.toThrow(
      "disallowedFiles",
    );
  });

  it("refuses a write through a .git link whose target has another name", async () => {
    mkdirSync(path.join(fixture, "repo", "gitdir", "hooks"), { recursive: true });
    symlinkSync("gitdir", path.join(fixture, "repo", ".git"));
    const limits = { ...NO_FILE_LIMITS, disallowedDirs: ["**/.git"] };
    await expect(
      _prepareFile("repo/.git/hooks/pre-commit", "write", true, limits, base),
    ).rejects.toThrow("disallowedDirs");
  });

  it("spells <home> in an entry as a policy does", async () => {
    const limits = { ...NO_FILE_LIMITS, disallowedDirs: ["<home>"] };
    await expect(
      _prepareFile(path.join(os.homedir(), "x.txt"), "write", true, limits, ""),
    ).rejects.toThrow("disallowedDirs");
  });

  it.each([["~/.ssh"], ["secrets"], ["secrets/**"], ["*.pem"], ["{**/.git,*.pem}"]])(
    "throws on an entry that can match no path: %s",
    async (entry) => {
      const limits = { ...NO_FILE_LIMITS, disallowedDirs: [entry] };
      await expect(_prepareFile("a.txt", "write", true, limits, base)).rejects.toThrow(
        `disallowedDirs entry "${entry}" is not a path this check can match`,
      );
    },
  );

  it("refuses a file a **-led file glob names", async () => {
    const limits = { ...NO_FILE_LIMITS, disallowedFiles: ["**/*.pem"] };
    await expect(_prepareFile("k.pem", "write", true, limits, base)).rejects.toThrow(
      "disallowedFiles",
    );
  });

  // `base` is a link to `fixture`, as macOS `/tmp` is to `/private/tmp`.
  it("allows a file in a folder an allowedDirs entry names through a link", async () => {
    writeFileSync(path.join(fixture, "a.txt"), "x");
    const limits = { ...NO_FILE_LIMITS, allowedDirs: [base] };
    const found = await _prepareFile(path.join(base, "a.txt"), "read", false, limits, "");
    expect(found).toEqual({ dir: fixture, filename: "a.txt" });
  });

  it("refuses a file in a folder a disallowedDirs entry names through a link", async () => {
    writeFileSync(path.join(fixture, "a.txt"), "x");
    const limits = { ...NO_FILE_LIMITS, disallowedDirs: [`${base}/`] };
    await expect(
      _prepareFile(path.join(fixture, "a.txt"), "read", false, limits, ""),
    ).rejects.toThrow(`disallowedDirs: \`${fixture}\``);
  });

  it("keeps a glob entry as written", async () => {
    mkdirSync(path.join(fixture, "repo", ".git"), { recursive: true });
    writeFileSync(path.join(fixture, "repo", ".git", "config"), "x");
    const limits = { ...NO_FILE_LIMITS, disallowedDirs: ["**/.git"] };
    await expect(
      _prepareFile(path.join(base, "repo", ".git", "config"), "read", false, limits, ""),
    ).rejects.toThrow("(disallowedDirs: `**/.git`)");
  });

  it.runIf(ignoresCase())(
    "refuses a disallowed folder spelled in another case, and names it as it is on disk",
    async () => {
      mkdirSync(path.join(fixture, "repo", ".git", "hooks"), { recursive: true });
      const limits = { ...NO_FILE_LIMITS, disallowedDirs: ["**/.git"] };
      await expect(
        _prepareFile("repo/.GIT/hooks/pre-commit", "write", true, limits, base),
      ).rejects.toThrow("disallowedDirs");
      const found = await _prepareFile(
        "REPO/.Git/hooks/pre-commit",
        "write",
        true,
        NO_FILE_LIMITS,
        base,
      );
      expect(found).toEqual({
        dir: path.join(fixture, "repo", ".git", "hooks"),
        filename: "pre-commit",
      });
    },
  );

  // A folder that does not exist yet keeps its written case, and git takes
  // `.GIT` for `.git` where case is ignored, so the disallowed lists ignore
  // case on every filesystem.
  it("refuses creating a .GIT folder that does not exist yet", async () => {
    const limits = { ...NO_FILE_LIMITS, disallowedDirs: ["**/.git"] };
    await expect(_prepareFile("norepo/.GIT/hooks/x", "write", true, limits, base)).rejects.toThrow(
      "disallowedDirs",
    );
  });

  it.runIf(ignoresCase())("matches an entry spelled in another case", async () => {
    mkdirSync(path.join(fixture, "repo"));
    writeFileSync(path.join(fixture, "repo", "a.txt"), "x");
    const limits = { ...NO_FILE_LIMITS, disallowedDirs: [path.join(base, "REPO")] };
    await expect(_prepareFile("repo/a.txt", "read", false, limits, base)).rejects.toThrow(
      "disallowedDirs",
    );
  });

  it("returns the real folder and name when nothing is limited", async () => {
    writeFileSync(path.join(fixture, "a.txt"), "x");
    const found = await _prepareFile("a.txt", "read", false, NO_FILE_LIMITS, base);
    expect(found).toEqual({ dir: fixture, filename: "a.txt" });
  });
});

// Safe Bash's accesses are spelled through their links before the check,
// as a file tool's path is.
describe("_accessesRefusal", () => {
  let fixture: string;
  const git = { ...NO_FILE_LIMITS, disallowedDirs: ["**/.git"] };

  beforeEach(() => {
    fixture = realpathSync(mkdtempSync(path.join(os.tmpdir(), "accesses-")));
    mkdirSync(path.join(fixture, ".git", "hooks"), { recursive: true });
    symlinkSync(path.join(fixture, ".git"), path.join(fixture, "g"));
  });

  afterEach(() => {
    rmSync(fixture, { recursive: true, force: true });
  });

  it("refuses a write through a link into .git", async () => {
    const accesses = [{ mode: "write", path: path.join(fixture, "g", "hooks", "pre-commit") }];
    expect(await _accessesRefusal(accesses, git, fixture)).toContain("disallowedDirs");
  });

  it("refuses a read whose glob matches a link to a disallowed file", async () => {
    const secret = { ...NO_FILE_LIMITS, disallowedFiles: ["**/secret.json"] };
    writeFileSync(path.join(fixture, "secret.json"), "token\n");
    writeFileSync(path.join(fixture, "notes.md"), "token\n");
    symlinkSync(path.join(fixture, "secret.json"), path.join(fixture, "link.txt"));
    symlinkSync(path.join(fixture, "notes.md"), path.join(fixture, "fine.md"));
    const reading = (glob: string, mode = "read") =>
      _accessesRefusal([{ mode, path: path.join(fixture, glob) }], secret, fixture);
    expect(await reading("*.txt")).toContain("`link.txt`, which `*.txt` matches, is a link to it");
    expect(await reading("*.md")).toBeNull();
    expect(await reading("missing/*.txt")).toBeNull();
    // A search skips the link by name and goes on.
    expect(await reading("*.txt", "search")).toBeNull();
  });

  it("passes an ordinary file", async () => {
    const accesses = [{ mode: "read", path: path.join(fixture, "README.md") }];
    expect(await _accessesRefusal(accesses, git, fixture)).toBeNull();
  });
});
