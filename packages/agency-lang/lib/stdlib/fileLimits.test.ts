import { describe, it, expect } from "vitest";
import {
  accessesRefusal,
  fileLimitsRefusal,
  NO_FILE_LIMITS,
  type FileLimits,
} from "./fileLimits.js";

function limits(partial: Partial<FileLimits>): FileLimits {
  return { ...NO_FILE_LIMITS, ...partial };
}

type Row = [string, string, FileLimits, string, string | null | "refused"];

const rows: Row[] = [
  ["empty", "/r/a.ts", NO_FILE_LIMITS, "/r", null],
  [
    "dir-at-depth",
    "/r/.git/hooks/pre-commit",
    limits({ disallowedDirs: ["**/.git"] }),
    "/r",
    "disallowedDirs",
  ],
  [
    "dir-entry-matches-the-path-itself",
    "/r/.git",
    limits({ disallowedDirs: ["**/.git"] }),
    "/r",
    "refused",
  ],
  [
    "worktree-git-file",
    "/r/.worktrees/x/.git",
    limits({ disallowedFiles: ["**/.git"] }),
    "/r",
    "disallowedFiles",
  ],
  [
    "worktree-git-file-by-dirs",
    "/r/.worktrees/x/.git",
    limits({ disallowedDirs: ["**/.git"] }),
    "/r",
    "refused",
  ],
  [
    "dir-entry-not-a-file-match",
    "/r/.gitignore",
    limits({ disallowedDirs: ["**/.git"] }),
    "/r",
    null,
  ],
  ["dot-relative", "/r/secrets/k", limits({ disallowedDirs: ["./secrets"] }), "/r", "refused"],
  ["dot-slash", "/r/sub/x.txt", limits({ disallowedDirs: ["./"] }), "/r/sub", "refused"],
  ["trailing-slash", "/r/out/x", limits({ disallowedDirs: ["/r/out/"] }), "/r", "refused"],
  ["allowed-dir ok", "/s/a.md", limits({ allowedDirs: ["/s"] }), "/r", null],
  ["allowed-dir miss", "/t/a.md", limits({ allowedDirs: ["/s"] }), "/r", "allowedDirs"],
  ["allowed-file", "/t/a.md", limits({ allowedFiles: ["/t/a.md"] }), "/r", null],
  ["outside-allowed-files", "/t/b.md", limits({ allowedFiles: ["/t/a.md"] }), "/r", "allowedFiles"],
  [
    "allowed-dirs-and-files-intersect",
    "/s/a.md",
    limits({ allowedDirs: ["/s"], allowedFiles: ["**/*.md"] }),
    "/r",
    null,
  ],
  [
    "allowed-dirs-and-files-intersect miss",
    "/s/a.ts",
    limits({ allowedDirs: ["/s"], allowedFiles: ["**/*.md"] }),
    "/r",
    "allowedFiles",
  ],
  [
    "allowed-files-cannot-widen-dirs",
    "/etc/passwd",
    limits({ allowedDirs: ["/s"], allowedFiles: ["**"] }),
    "/r",
    "allowedDirs",
  ],
  [
    "disallowed-beats-allowed",
    "/s/.git/x",
    limits({ allowedDirs: ["/s"], disallowedDirs: ["**/.git"] }),
    "/r",
    "refused",
  ],
  [
    "missing-parents-under-disallowed",
    "/r/.git/hooks/new/x",
    limits({ disallowedDirs: ["**/.git"] }),
    "/r",
    "refused",
  ],
  ["file-glob", "/r/k.pem", limits({ disallowedFiles: ["**/*.pem"] }), "/r", "refused"],
  ["root-disallowed", "/r/a.ts", limits({ disallowedDirs: ["/"] }), "/r", "disallowedDirs"],
  ["root-allowed", "/r/a.ts", limits({ allowedDirs: ["/"] }), "/r", null],
  ["root-allowed top-level", "/a.ts", limits({ allowedDirs: ["/"] }), "/r", null],
  ["top-level-dir", "/etc/x", limits({ disallowedDirs: ["/etc"] }), "/r", "refused"],
  [
    "disallowed-dir ignores case",
    "/r/norepo/.GIT/hooks/x",
    limits({ disallowedDirs: ["**/.git"] }),
    "/r",
    "disallowedDirs",
  ],
  [
    "disallowed-dir ignores case, mixed",
    "/r/.Git/config",
    limits({ disallowedDirs: ["**/.git"] }),
    "/r",
    "disallowedDirs",
  ],
  [
    "disallowed-file ignores case",
    "/r/K.PEM",
    limits({ disallowedFiles: ["**/*.pem"] }),
    "/r",
    "disallowedFiles",
  ],
  ["allowed-dir keeps case", "/S/a.md", limits({ allowedDirs: ["/s"] }), "/r", "allowedDirs"],
];

describe("fileLimitsRefusal", () => {
  it.each(rows)("%s", (_name, path, fileLimits, base, expected) => {
    const result = fileLimitsRefusal({ realPath: path }, fileLimits, base);
    if (expected === null) {
      expect(result).toBeNull();
      return;
    }
    expect(result).not.toBeNull();
    expect(result).toContain(path);
    if (expected !== "refused") expect(result).toContain(expected);
  });

  // A link's own name counts for the disallowed lists; only its target
  // counts for the allowed ones.
  it("refuses by the disallowed lists when the path as written matches", () => {
    const envLink = { realPath: "/shared/env.production", lexicalPath: "/repo/.env" };
    expect(fileLimitsRefusal(envLink, limits({ disallowedFiles: ["**/.env"] }), "/repo")).toContain(
      "disallowedFiles",
    );
    const gitLink = {
      realPath: "/repo/gitdir/hooks/pre-commit",
      lexicalPath: "/repo/.git/hooks/pre-commit",
    };
    expect(fileLimitsRefusal(gitLink, limits({ disallowedDirs: ["**/.git"] }), "/repo")).toContain(
      "disallowedDirs",
    );
  });

  it("judges the allowed lists by the real path only", () => {
    const outLink = { realPath: "/elsewhere/x", lexicalPath: "/repo/out/x" };
    expect(fileLimitsRefusal(outLink, limits({ allowedDirs: ["/repo"] }), "/repo")).toContain(
      "allowedDirs",
    );
  });

  // A search starts in a folder and walks past others: the file lists say
  // nothing about a folder, the folder lists still do.
  it("checks a folder against the folder lists only", () => {
    const docs = { realPath: "/repo/docs" };
    const onlyMarkdown = limits({ allowedFiles: ["**/*.md"], disallowedFiles: ["**/docs"] });
    expect(fileLimitsRefusal(docs, onlyMarkdown, "/repo", "folder")).toBeNull();
    expect(fileLimitsRefusal(docs, onlyMarkdown, "/repo")).toContain("disallowedFiles");
    expect(
      fileLimitsRefusal(docs, limits({ disallowedDirs: ["**/docs"] }), "/repo", "folder"),
    ).toContain("disallowedDirs");
    expect(
      fileLimitsRefusal(docs, limits({ allowedDirs: ["/repo/src"] }), "/repo", "folder"),
    ).toContain("allowedDirs");
  });
});

describe("accessesRefusal", () => {
  const perry = limits({ disallowedDirs: ["**/.git"] });
  const base = "/r";
  const one = (mode: string, path: string, fileLimits = perry) =>
    accessesRefusal([{ mode, path }], fileLimits, base);

  it("refuses a write into .git", () =>
    expect(one("write", "/r/.git/hooks/pre-commit")).not.toBeNull());
  it("refuses a worktree's .git file", () =>
    expect(one("write", "/r/.worktrees/x/.git")).not.toBeNull());
  it("refuses listing .git itself", () => expect(one("list", "/r/.git")).not.toBeNull());
  it("passes the repo root, a search of it, and look-alike names", () =>
    expect(
      accessesRefusal(
        [
          { mode: "list", path: "/r" },
          { mode: "search", path: "/r" },
          { mode: "read", path: "/r/.gitignore" },
          { mode: "write", path: "/r/.github/workflows/ci.yml" },
        ],
        perry,
        base,
      ),
    ).toBeNull());
  it("refuses a glob that could name .git", () =>
    expect(one("read", "/r/.gi*/config")).not.toBeNull());
  it("refuses a glob that could name .GIT", () =>
    expect(one("read", "/r/.G?T/config")).not.toBeNull());
  it("passes a glob that cannot", () => expect(one("read", "/r/src/*.ts")).toBeNull());
  it("refuses a glob that could name an anchored disallowed folder", () =>
    expect(one("read", "/r/sec*/k", limits({ disallowedDirs: ["/r/secrets"] }))).not.toBeNull());
  it("refuses a glob that could name a disallowed file", () =>
    expect(one("read", "/r/certs/*", limits({ disallowedFiles: ["**/*.pem"] }))).not.toBeNull());
  it("refuses a glob that could name an entry with a folder, at any depth", () => {
    const keys = limits({ disallowedFiles: ["**/.app/key.json"], disallowedDirs: ["**/.app/k"] });
    expect(one("read", "/r/x/.app/*.json", keys)).not.toBeNull();
    expect(one("read", "/r/.app/k/*.json", keys)).not.toBeNull();
    expect(one("read", "/r/other/*.json", keys)).toBeNull();
    expect(one("read", "/r/.app/*.md", keys)).toBeNull();
  });
  it("passes a glob inside an allowed folder", () =>
    expect(one("read", "/s/src/*.ts", limits({ allowedDirs: ["/s"] }))).toBeNull());
  it("refuses a glob whose folders leave an allowed folder", () =>
    expect(one("read", "/*/a.ts", limits({ allowedDirs: ["/s"] }))).not.toBeNull());
  it("refuses a glob when allowed files are set, since it can't be checked", () =>
    expect(one("read", "/s/*.md", limits({ allowedFiles: ["/s/a.md"] }))).not.toBeNull());
  it("returns the first refusal among several accesses", () =>
    expect(
      accessesRefusal(
        [
          { mode: "read", path: "/r/a.ts" },
          { mode: "write", path: "/r/.git/config" },
        ],
        perry,
        base,
      ),
    ).toContain("/r/.git/config"));
});
