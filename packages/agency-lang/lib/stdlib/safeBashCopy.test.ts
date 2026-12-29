import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { safeDeleteDirectoryWithin } from "../utils.js";
import { _copyPaths, type CopySource, type EarlierChanges } from "./safeBashCopy.js";

let root: string;

/** `docs` holds a file and a folder, `out` is an empty folder, `linked`
 *  holds a link to a file outside it, and `repo` holds a `.GIT`. */
beforeEach(() => {
  root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "safe-copy-"));
  for (const folder of ["docs/deep", "out", "linked", "repo/.GIT", "taken/docs"]) {
    fs.mkdirSync(path.join(root, folder), { recursive: true });
  }
  for (const file of ["a.md", "b.md", "c.txt", "docs/x.md", "docs/deep/y.md", "repo/.GIT/hook"]) {
    fs.writeFileSync(path.join(root, file), file);
  }
  fs.symlinkSync(path.join(root, "a.md"), path.join(root, "linked", "link.md"));
  fs.symlinkSync(path.join(root, "a.md"), path.join(root, "taken", "c.txt"));
  fs.symlinkSync(path.join(root, "out"), path.join(root, "taken", "docs", "deep"));
  fs.symlinkSync(path.join(root, "out"), path.join(root, "outlink"));
});

afterEach(() => {
  safeDeleteDirectoryWithin(root, os.tmpdir());
});

const NOTHING: EarlierChanges = { made: [], removed: [], landed: [] };

function sourceOf(text: string): CopySource {
  if (!text.includes("*")) return { kind: "path", text, tildeMode: "expand" };
  const dir = path.join(root, path.dirname(text));
  return { kind: "glob", text, dir, pattern: path.basename(text) };
}

/** The questions a command written without quotes asks, each as
 *  `source > destination` under the fixture, or why it has none. */
async function asks(line: string, earlier: Partial<EarlierChanges> = {}): Promise<string[]> {
  const [verb, ...words] = line.split(" ");
  const flags = words.filter((word) => word.startsWith("-")).flatMap((word) => [...word.slice(1)]);
  const paths = words.filter((word) => !word.startsWith("-"));
  const under = (list: string[] = []): string[] => list.map((name) => path.join(root, name));
  const questions = await _copyPaths({
    verb: verb === "mv" ? "mv" : "cp",
    flags,
    sources: paths.slice(0, -1).map(sourceOf),
    dest: { text: paths[paths.length - 1], tildeMode: "expand" },
    cwd: root,
    earlier: {
      ...NOTHING,
      made: under(earlier.made),
      removed: under(earlier.removed),
      landed: under(earlier.landed),
    },
  });
  return questions.map(
    ({ src, dest }) => `${path.relative(root, src)} > ${path.relative(root, dest)}`,
  );
}

describe("_copyPaths", () => {
  it.each([
    // A folder takes things by name, and any other destination is the path.
    ["cp a.md out", ["a.md > out/a.md"]],
    ["cp a.md out/", ["a.md > out/a.md"]],
    ["cp a.md new.md", ["a.md > new.md"]],
    ["cp a.md b.md", ["a.md > b.md"]],
    ["cp a.md b.md out", ["a.md > out/a.md", "b.md > out/b.md"]],
    ["cp a.md docs/x.md out", ["a.md > out/a.md", "docs/x.md > out/x.md"]],
    ["cp -R docs out", ["docs > out/docs"]],
    ["cp -R docs new", ["docs > new"]],
    ["mv docs new", ["docs > new"]],
    ["mv linked docs out", ["linked > out/linked", "docs > out/docs"]],
    ["mv -f a.md docs/x.md", ["a.md > docs/x.md"]],
    // What a folder holds, straight into the destination.
    ["cp -R docs/. out", ["docs/* > out/*"]],
    ["cp -R docs/. new", ["docs/* > new/*"]],
    // A glob names its folder and pattern at both ends.
    ["cp *.md out", ["*.md > out/*.md"]],
    ["mv docs/*.md out", ["docs/*.md > out/*.md"]],
    // A link to a folder as the destination: the place it leads to.
    ["cp a.md outlink", ["a.md > out/a.md"]],
    // A move takes the link itself, and `-R` copies it.
    ["mv linked/link.md out", ["linked/link.md > out/link.md"]],
    ["cp -R linked out", ["linked > out/linked"]],
    // Not there yet: an earlier command may make it.
    ["cp build/app.js out", ["build/app.js > out/app.js"]],
  ])("%s", async (line, expected) => {
    expect(await asks(line)).toEqual(expected);
  });

  it.each([
    // Where these land depends on the system or on what is there.
    ["cp -R docs/ out", "depends on the system"],
    ["cp -R docs/.. out", "depends on the system"],
    ["cp -R docs new/", "is not a folder"],
    ["cp a.md b.md new", "needs a folder"],
    ["cp *.md new", "needs a folder"],
    // A link would send the bytes, or fetch them, somewhere else.
    ["cp c.txt taken", "leads to"],
    ["cp c.txt taken/c.txt", "leads to"],
    ["cp linked/link.md out", "leads to"],
    ["cp linked/*.md out", "matches the link"],
    ["cp -r linked out", "holds the link"],
    ["cp -R docs taken", "holds the link"],
    ["cp -R linked docs out", "holds the link"],
    ["cp -a linked/. docs/. out", "holds the link"],
    // A repository, in any letter case.
    ["cp -R repo out", "git's own folder"],
    ["cp -R repo/. out", "git's own folder"],
    ["mv repo out", "git's own folder"],
    ["cp -R repo/.GIT out", "git's own folder"],
    ["cp -R docs out/.git", "git's own folder"],
    ["mv docs out/.git", "git's own folder"],
    // `rm` would refuse these too.
    ["mv ~ out", "may not be moved"],
    ["mv . out", "may not be moved"],
    ["mv * out", "may not be moved"],
  ])("has no question for %s", async (line, why) => {
    await expect(asks(line)).rejects.toThrow(why);
  });

  it("reads the destination as earlier commands leave it", async () => {
    expect(await asks("cp a.md new/", { made: ["new"] })).toEqual(["a.md > new/a.md"]);
    expect(await asks("cp a.md new", { made: ["new/deep"] })).toEqual(["a.md > new/a.md"]);
    expect(await asks("cp a.md new", { landed: ["new/*"] })).toEqual(["a.md > new/a.md"]);
    // `rm -rf out && cp -R docs out` makes `out`, not `out/docs`.
    expect(await asks("cp -R docs out", { removed: ["out"] })).toEqual(["docs > out"]);
    expect(await asks("cp -R docs out", { removed: ["out"], made: ["out"] })).toEqual([
      "docs > out/docs",
    ]);
    await expect(asks("cp a.md new", { landed: ["new"] })).rejects.toThrow("an earlier command");
  });

  it("stops at a folder that holds too much", async () => {
    const big = path.join(root, "big");
    fs.mkdirSync(big);
    for (let index = 0; index <= 5_000; index++) fs.writeFileSync(path.join(big, `${index}`), "");
    await expect(asks("cp -R big out")).rejects.toThrow("too much to check");
  });
});
