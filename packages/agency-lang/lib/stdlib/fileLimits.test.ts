import { describe, it, expect } from "vitest";
import { fileLimitsRefusal, NO_FILE_LIMITS, type FileLimits } from "./fileLimits.js";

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
});
