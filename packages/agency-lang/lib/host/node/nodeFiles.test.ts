import { afterEach, beforeEach, describe, test, expect, vi } from "vitest";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import * as contained from "./nodeFiles.js";
import {
  root,
  fixedRoot,
  fixedPath,
  resolveUnder,
  wholePath,
  readText,
  readStream,
  readBytes,
  writeText,
  writeBytes,
  openForWrite,
  list,
  stat,
  mkdir,
  privateDir,
  privateDirProblem,
  remove,
  copy,
  move,
  PRIMITIVES,
  HELPERS,
  type WriteMode,
} from "./nodeFiles.js";
import { safeDeleteDirectoryWithin } from "../../utils.js";

function makeDir(prefix: string): string {
  return fs.mkdtempSync(path.join(process.cwd(), prefix));
}

function cleanup(dir: string): void {
  expect(safeDeleteDirectoryWithin(process.cwd(), dir).success).toBe(true);
}

describe("the folder of Agency's signing keys", () => {
  let home: string;

  beforeEach(() => {
    home = makeDir(".ct-keys-");
    vi.stubEnv("AGENCY_HOME", home);
    fs.mkdirSync(path.join(home, "keys"));
    fs.writeFileSync(path.join(home, "keys", "a.key"), "secret");
    fs.writeFileSync(path.join(home, "notes.txt"), "plain");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    cleanup(home);
  });

  const refused = /folder of the keys Agency signs/;

  test("a key is not read, written, copied, moved, or removed, and a file beside the folder is", () => {
    const at = { root: root(home), target: "keys/a.key" };
    const copyTo = { root: root(home), target: "copy" };
    expect(readText(root(home), "notes.txt")).toBe("plain");
    expect(() => readText(at.root, at.target)).toThrow(refused);
    expect(() => readText(root(path.join(home, "keys")), "a.key")).toThrow(refused);
    expect(() => writeText(at.root, at.target, "chosen")).toThrow(refused);
    expect(() => writeText(at.root, "keys/new.key", "chosen")).toThrow(refused);
    expect(() => copy(at, copyTo)).toThrow(refused);
    expect(() => copy({ root: root(home), target: "keys" }, copyTo)).toThrow(refused);
    expect(() => move(at, copyTo)).toThrow(refused);
    expect(() => remove(at.root, at.target)).toThrow(refused);
    expect(fs.readFileSync(path.join(home, "keys", "a.key"), "utf8")).toBe("secret");
  });

  test("the folder itself is not moved, removed, or opened up by moving what holds it", () => {
    const outside = root(path.dirname(home));
    const holder = path.basename(home);
    const key = path.join(home, "keys", "a.key");
    const moved = { root: root(home), target: "moved" };
    expect(() => move({ root: root(home), target: "keys" }, moved)).toThrow(refused);
    expect(() => remove(root(home), "keys")).toThrow(refused);
    expect(() => remove(root(path.join(home, "keys")), "")).toThrow(refused);
    const holds = /holds the keys Agency signs/;
    expect(() =>
      move({ root: outside, target: holder }, { root: outside, target: `${holder}-away` }),
    ).toThrow(holds);
    expect(() => remove(outside, holder)).toThrow(holds);
    expect(fs.readFileSync(key, "utf8")).toBe("secret");
  });

  test("a folder is not put in place as the key folder, or as the Agency home, before there is one", () => {
    const planted = path.join(home, "planted");
    fs.mkdirSync(path.join(planted, "keys"), { recursive: true, mode: 0o700 });
    vi.stubEnv("AGENCY_HOME", path.join(home, "later"));
    const at = root(home);
    expect(() => move({ root: at, target: "planted" }, { root: at, target: "later" })).toThrow(
      /holds the keys Agency signs/,
    );
    mkdir(at, "later");
    const keys = { root: at, target: "planted/keys" };
    expect(() => move(keys, { root: at, target: "later/keys" })).toThrow(refused);
    expect(() => move(keys, { root: at, target: "later/KEYS" })).toThrow(refused);
    expect(() => copy(keys, { root: at, target: "later/keys" })).toThrow(refused);
    expect(() => mkdir(at, "later/keys")).toThrow(refused);
    move(keys, { root: at, target: "later/other" });
    expect(fs.readdirSync(path.join(home, "later"))).toEqual(["other"]);
  });

  test("another spelling of the folder that reaches the same one is refused too", () => {
    // Only a file system that ignores case, as on macOS, has one.
    if (fs.existsSync(path.join(home, "KEYS"))) {
      expect(() => readText(root(home), "KEYS/a.key")).toThrow(refused);
    }
  });
});

describe("root", () => {
  test("realpaths an existing directory", () => {
    const dir = makeDir(".ct-root-");
    try {
      expect(root(dir).real).toBe(fs.realpathSync(dir));
    } finally {
      cleanup(dir);
    }
  });

  test("follows a symlink in the caller's own spelling", () => {
    const base = makeDir(".ct-spelling-");
    try {
      fs.mkdirSync(path.join(base, "real"));
      fs.symlinkSync(path.join(base, "real"), path.join(base, "link"));
      expect(root(path.join(base, "link")).real).toBe(fs.realpathSync(path.join(base, "real")));
    } finally {
      cleanup(base);
    }
  });

  test("a missing directory keeps a lexical tail under its nearest real ancestor", () => {
    const base = makeDir(".ct-missing-");
    try {
      const real = fs.realpathSync(base);
      expect(root(path.join(base, "not", "yet")).real).toBe(path.join(real, "not", "yet"));
    } finally {
      cleanup(base);
    }
  });

  test("a dangling symlink in the spelling is refused", () => {
    const base = makeDir(".ct-dangling-");
    try {
      fs.symlinkSync(path.join(base, "gone"), path.join(base, "dangle"));
      expect(() => root(path.join(base, "dangle"))).toThrow(/dangling/);
    } finally {
      cleanup(base);
    }
  });

  test("a symlink loop in the spelling is refused", () => {
    const base = makeDir(".ct-loop-");
    try {
      fs.symlinkSync(path.join(base, "b"), path.join(base, "a"));
      fs.symlinkSync(path.join(base, "a"), path.join(base, "b"));
      expect(() => root(path.join(base, "a"))).toThrow();
    } finally {
      cleanup(base);
    }
  });

  test("expands ~ and refuses an empty dir", () => {
    expect(root("~").real).toBe(fs.realpathSync(os.homedir()));
    expect(() => root("")).toThrow(/must not be empty/);
    expect(() => root("   ")).toThrow(/must not be empty/);
  });
});

describe("resolveUnder", () => {
  test("joins a relative target and normalizes ./", () => {
    const dir = makeDir(".ct-join-");
    try {
      const r = root(dir);
      expect(resolveUnder(r, "a/b.txt")).toBe(path.join(r.real, "a", "b.txt"));
      expect(resolveUnder(r, "./a/../a/b.txt")).toBe(path.join(r.real, "a", "b.txt"));
      expect(resolveUnder(r, ".")).toBe(r.real);
      expect(resolveUnder(r, "")).toBe(r.real);
    } finally {
      cleanup(dir);
    }
  });

  test("refuses an absolute path, a ~ path, and an upward escape", () => {
    const dir = makeDir(".ct-escape-");
    try {
      const r = root(dir);
      expect(() => resolveUnder(r, "/etc/passwd")).toThrow(/outside/);
      expect(() => resolveUnder(r, "~/x")).toThrow(/outside/);
      expect(() => resolveUnder(r, "../x")).toThrow(/outside/);
      expect(() => resolveUnder(r, "a/../../x")).toThrow(/outside/);
    } finally {
      cleanup(dir);
    }
  });

  test("refuses a symlink at any component below the root, even one pointing inside", () => {
    const dir = makeDir(".ct-below-");
    try {
      fs.mkdirSync(path.join(dir, "real"));
      fs.writeFileSync(path.join(dir, "real", "f.txt"), "x");
      fs.symlinkSync(path.join(dir, "real"), path.join(dir, "link"));
      fs.symlinkSync(path.join(dir, "real", "f.txt"), path.join(dir, "flink"));
      const r = root(dir);
      expect(() => resolveUnder(r, "link")).toThrow(/symlink/);
      expect(() => resolveUnder(r, "link/f.txt")).toThrow(/symlink/);
      expect(() => resolveUnder(r, "flink")).toThrow(/symlink/);
      expect(resolveUnder(r, "real/f.txt")).toBe(path.join(r.real, "real", "f.txt"));
    } finally {
      cleanup(dir);
    }
  });

  test("a target that does not exist yet resolves lexically", () => {
    const dir = makeDir(".ct-new-");
    try {
      const r = root(dir);
      expect(resolveUnder(r, "new/deep/file.txt")).toBe(
        path.join(r.real, "new", "deep", "file.txt"),
      );
    } finally {
      cleanup(dir);
    }
  });
});

describe("fixedRoot and fixedPath", () => {
  test("accepts a real spelling with a missing tail", () => {
    const dir = makeDir(".ct-fixed-");
    try {
      const real = fs.realpathSync(dir);
      expect(fixedRoot(real).real).toBe(real);
      expect(fixedRoot(path.join(real, "not", "yet")).real).toBe(path.join(real, "not", "yet"));
      const located = fixedPath(path.join(real, "child"));
      expect(located.root.real).toBe(real);
      expect(located.target).toBe("child");
    } finally {
      cleanup(dir);
    }
  });

  test("refuses a symlink anywhere in the spelling, where root would follow it", () => {
    const base = makeDir(".ct-fixedlink-");
    try {
      fs.mkdirSync(path.join(base, "real", "sub"), { recursive: true });
      fs.symlinkSync(path.join(base, "real"), path.join(base, "link"));
      const linked = path.join(fs.realpathSync(base), "link");
      expect(root(linked).real).toBe(fs.realpathSync(path.join(base, "real")));
      expect(() => fixedRoot(linked)).toThrow(/symlink/);
      expect(() => fixedRoot(path.join(linked, "sub"))).toThrow(/symlink/);
      expect(() => fixedPath(path.join(linked, "sub"))).toThrow(/symlink/);
    } finally {
      cleanup(base);
    }
  });
});

describe("wholePath", () => {
  test("splits into the real parent and the final name", () => {
    const dir = makeDir(".ct-whole-");
    try {
      const located = wholePath(path.join(dir, "child"));
      expect(located.root.real).toBe(fs.realpathSync(dir));
      expect(located.target).toBe("child");
    } finally {
      cleanup(dir);
    }
  });
});

describe("readText and readBytes", () => {
  test("read a regular file under the root", () => {
    const dir = makeDir(".ct-read-");
    try {
      fs.mkdirSync(path.join(dir, "sub"));
      fs.writeFileSync(path.join(dir, "sub", "a.txt"), "hello");
      const r = root(dir);
      expect(readText(r, "sub/a.txt")).toBe("hello");
      expect(readBytes(r, "sub/a.txt").toString("utf8")).toBe("hello");
    } finally {
      cleanup(dir);
    }
  });

  test("readStream yields the same bytes and closes its descriptor", async () => {
    const dir = makeDir(".ct-stream-");
    try {
      fs.writeFileSync(path.join(dir, "a.txt"), "hello");
      const stream = readStream(root(dir), "a.txt");
      const chunks: Buffer[] = [];
      for await (const chunk of stream) {
        chunks.push(chunk as Buffer);
      }
      expect(Buffer.concat(chunks).toString("utf8")).toBe("hello");
      expect(stream.closed).toBe(true);
    } finally {
      cleanup(dir);
    }
  });

  test("reading the root itself is not a regular file", () => {
    const dir = makeDir(".ct-readdir-");
    try {
      expect(() => readText(root(dir), ".")).toThrow(/not a regular file/);
    } finally {
      cleanup(dir);
    }
  });
});

describe("writeText with makeFolders", () => {
  // The root is fixed in one step and the write runs in a later one. A link
  // put at the root in between must not send the new folders through it.
  test("refuses a root that became a link after it was fixed", () => {
    const dir = makeDir(".ct-swap-root-");
    const outside = makeDir(".ct-swap-out-");
    try {
      const approved = path.join(fs.realpathSync(dir), "approved");
      const fixed = fixedRoot(approved);
      fs.symlinkSync(outside, approved);
      expect(() => writeText(fixed, "new/deep/f.txt", "x", { makeFolders: true })).toThrow();
      expect(fs.readdirSync(outside)).toEqual([]);
    } finally {
      cleanup(dir);
      cleanup(outside);
    }
  });

  test("refuses a missing ancestor of the root that became a link", () => {
    const dir = makeDir(".ct-swap-anc-");
    const outside = makeDir(".ct-swap-out-");
    try {
      const ancestor = path.join(fs.realpathSync(dir), "a");
      const fixed = fixedRoot(path.join(ancestor, "b"));
      fs.symlinkSync(outside, ancestor);
      expect(() => writeText(fixed, "c/f.txt", "x", { makeFolders: true })).toThrow();
      expect(fs.readdirSync(outside)).toEqual([]);
    } finally {
      cleanup(dir);
      cleanup(outside);
    }
  });

  // `/tmp` is a link on macOS. A link in the caller's spelling of a missing
  // dir is followed as anywhere else, and is not mistaken for a file.
  test("locates a missing dir spelled through a link", () => {
    const dir = makeDir(".ct-alias-");
    try {
      const real = path.join(dir, "real");
      fs.mkdirSync(real);
      const alias = path.join(dir, "alias");
      fs.symlinkSync(real, alias);
      const located = contained.locateSync(path.join(alias, "new"), "f.txt", "write", true);
      expect(located.dir).toBe(path.join(fs.realpathSync(real), "new"));
      expect(located.filename).toBe("f.txt");
    } finally {
      cleanup(dir);
    }
  });

  // The refusal must not say whether something outside the dir is a file.
  test("does not look through a link below the dir for a file on the way", () => {
    const dir = makeDir(".ct-peek-");
    const outside = makeDir(".ct-peek-out-");
    try {
      fs.writeFileSync(path.join(outside, "secret"), "x");
      fs.symlinkSync(outside, path.join(dir, "link"));
      const attempt = () => contained.locateSync(dir, "link/secret/sub.txt", "write", true);
      expect(attempt).toThrow("is a symlink");
      expect(attempt).not.toThrow("is a file");
    } finally {
      cleanup(dir);
      cleanup(outside);
    }
  });

  test("makes the root and the folders inside the target", () => {
    const dir = makeDir(".ct-make-");
    try {
      const fixed = fixedRoot(path.join(fs.realpathSync(dir), "not", "yet"));
      writeText(fixed, "c/d/f.txt", "x", { makeFolders: true });
      expect(fs.readFileSync(path.join(dir, "not", "yet", "c", "d", "f.txt"), "utf8")).toBe("x");
    } finally {
      cleanup(dir);
    }
  });
});

describe("writeText modes", () => {
  test("overwrite replaces content and leaves no temporary file behind", () => {
    const dir = makeDir(".ct-over-");
    try {
      const r = root(dir);
      writeText(r, "f.txt", "one");
      writeText(r, "f.txt", "two", { mode: "overwrite" });
      expect(fs.readFileSync(path.join(dir, "f.txt"), "utf8")).toBe("two");
      expect(fs.readdirSync(dir)).toEqual(["f.txt"]);
    } finally {
      cleanup(dir);
    }
  });

  test("overwrite preserves the existing file mode", () => {
    const dir = makeDir(".ct-mode-");
    try {
      const r = root(dir);
      writeText(r, "f.txt", "one", { fileMode: 0o600 });
      writeText(r, "f.txt", "two");
      expect(fs.statSync(path.join(dir, "f.txt")).mode & 0o777).toBe(0o600);
    } finally {
      cleanup(dir);
    }
  });

  test("append adds to an existing file and creates a missing one", () => {
    const dir = makeDir(".ct-append-");
    try {
      const r = root(dir);
      writeText(r, "f.txt", "a", { mode: "append" });
      writeText(r, "f.txt", "b", { mode: "append" });
      expect(fs.readFileSync(path.join(dir, "f.txt"), "utf8")).toBe("ab");
    } finally {
      cleanup(dir);
    }
  });

  test("create-only refuses an existing file", () => {
    const dir = makeDir(".ct-create-");
    try {
      const r = root(dir);
      writeText(r, "f.txt", "a", { mode: "create-only" });
      expect(() => writeText(r, "f.txt", "b", { mode: "create-only" })).toThrow(/already exists/);
      expect(fs.readFileSync(path.join(dir, "f.txt"), "utf8")).toBe("a");
    } finally {
      cleanup(dir);
    }
  });

  test("create-only publishes whole or not at all, and leaves no temporary file", () => {
    const dir = makeDir(".ct-create-atomic-");
    try {
      const r = root(dir);
      const seams = {
        afterOpen: () => {
          throw new Error("disk full");
        },
      };
      expect(() => writeText(r, "f.txt", "a", { mode: "create-only", seams })).toThrow(/disk full/);
      expect(fs.readdirSync(dir)).toEqual([]);
      writeText(r, "f.txt", "a", { mode: "create-only", fileMode: 0o600 });
      expect(fs.readdirSync(dir)).toEqual(["f.txt"]);
      expect(fs.statSync(path.join(dir, "f.txt")).mode & 0o777).toBe(0o600);
    } finally {
      cleanup(dir);
    }
  });

  test("a write into a missing parent directory fails rather than creating it", () => {
    const dir = makeDir(".ct-noparent-");
    try {
      expect(() => writeText(root(dir), "missing/f.txt", "a")).toThrow();
      expect(fs.existsSync(path.join(dir, "missing"))).toBe(false);
    } finally {
      cleanup(dir);
    }
  });

  test("writeBytes writes raw bytes", () => {
    const dir = makeDir(".ct-bytes-");
    try {
      writeBytes(root(dir), "b.bin", Buffer.from([1, 2, 3]));
      expect([...fs.readFileSync(path.join(dir, "b.bin"))]).toEqual([1, 2, 3]);
    } finally {
      cleanup(dir);
    }
  });

  test("an unknown mode is refused", () => {
    const dir = makeDir(".ct-badmode-");
    try {
      expect(() => writeText(root(dir), "f.txt", "a", { mode: "bogus" as WriteMode })).toThrow(
        /Invalid mode/,
      );
    } finally {
      cleanup(dir);
    }
  });
});

describe("openForWrite", () => {
  test("creates the file, writes at any offset in any order, and truncates", () => {
    const dir = makeDir(".ct-openwrite-");
    try {
      const r = root(dir);
      mkdir(r, "sub");
      const f = openForWrite(r, "sub/f.bin");
      f.writeAt(Buffer.from("cd"), 2);
      f.writeAt(Buffer.from("ab"), 0);
      expect(fs.readFileSync(path.join(dir, "sub", "f.bin"), "utf8")).toBe("abcd");
      f.truncate(1);
      f.close();
      expect(fs.readFileSync(path.join(dir, "sub", "f.bin"), "utf8")).toBe("a");
      const again = openForWrite(r, "sub/f.bin");
      again.writeAt(Buffer.from("z"), 1);
      again.close();
      expect(fs.readFileSync(path.join(dir, "sub", "f.bin"), "utf8")).toBe("az");
    } finally {
      cleanup(dir);
    }
  });

  test("refuses a symlink at the target and a symlinked parent", () => {
    const dir = makeDir(".ct-openwrite-link-");
    try {
      const r = root(dir);
      fs.mkdirSync(path.join(dir, "real"));
      fs.symlinkSync(path.join(dir, "real"), path.join(dir, "linkdir"));
      fs.symlinkSync(path.join(dir, "real", "out.bin"), path.join(dir, "link.bin"));
      expect(() => openForWrite(r, "link.bin")).toThrow(/symlink/);
      expect(() => openForWrite(r, "linkdir/f.bin")).toThrow(/symlink/);
      expect(fs.existsSync(path.join(dir, "real", "out.bin"))).toBe(false);
      expect(fs.existsSync(path.join(dir, "real", "f.bin"))).toBe(false);
    } finally {
      cleanup(dir);
    }
  });

  test("a target swapped for a directory after the walk is refused", () => {
    const dir = makeDir(".ct-openwrite-swap-");
    try {
      const r = root(dir);
      fs.mkdirSync(path.join(dir, "f.bin"));
      expect(() => openForWrite(r, "f.bin")).toThrow(/not a regular file|EISDIR/);
    } finally {
      cleanup(dir);
    }
  });
});

describe("list and stat", () => {
  test("list omits symlinked entries and reports type and size", () => {
    const dir = makeDir(".ct-list-");
    try {
      fs.writeFileSync(path.join(dir, "a.txt"), "abc");
      fs.mkdirSync(path.join(dir, "sub"));
      fs.symlinkSync(path.join(dir, "a.txt"), path.join(dir, "link.txt"));
      const entries = list(root(dir), ".").sort((x, y) => x.name.localeCompare(y.name));
      expect(entries.map((entry) => [entry.name, entry.type])).toEqual([
        ["a.txt", "file"],
        ["sub", "dir"],
      ]);
      expect(entries[0].size).toBe(3);
    } finally {
      cleanup(dir);
    }
  });

  test("links gives the symlinked entries list omits, with where each leads", () => {
    const dir = makeDir(".ct-links-");
    try {
      fs.writeFileSync(path.join(dir, "a.txt"), "abc");
      fs.mkdirSync(path.join(dir, "sub"));
      fs.symlinkSync(path.join(dir, "a.txt"), path.join(dir, "link.txt"));
      fs.symlinkSync(path.join(dir, "sub"), path.join(dir, "linkdir"));
      fs.symlinkSync(path.join(dir, "gone"), path.join(dir, "dangling"));
      const real = fs.realpathSync(dir);
      const found = contained.links(root(dir), ".").sort((x, y) => x.name.localeCompare(y.name));
      expect(found).toEqual([
        { name: "dangling", target: null, type: "other" },
        { name: "link.txt", target: path.join(real, "a.txt"), type: "file" },
        { name: "linkdir", target: path.join(real, "sub"), type: "dir" },
      ]);
    } finally {
      cleanup(dir);
    }
  });

  test("stat: a file, the root, a missing entry, and a symlink below the root", () => {
    const dir = makeDir(".ct-stat-");
    try {
      fs.writeFileSync(path.join(dir, "a.txt"), "abc");
      fs.symlinkSync(path.join(dir, "a.txt"), path.join(dir, "link.txt"));
      const r = root(dir);
      expect(stat(r, "a.txt")?.isFile()).toBe(true);
      expect(stat(r, ".")?.isDirectory()).toBe(true);
      expect(stat(r, "nope")).toBeNull();
      expect(stat(r, "link.txt")).toBeNull();
    } finally {
      cleanup(dir);
    }
  });
});

describe("privateDir", () => {
  test("creates a folder with mode 0700, and accepts it the next time", () => {
    const dir = makeDir(".ct-private-");
    try {
      const r = root(dir);
      privateDir(r, "p");
      privateDir(r, "p");
      expect(fs.statSync(path.join(dir, "p")).mode & 0o777).toBe(0o700);
    } finally {
      cleanup(dir);
    }
  });

  test("refuses a folder others can use, and leaves its mode alone", () => {
    const dir = makeDir(".ct-private-open-");
    try {
      fs.mkdirSync(path.join(dir, "p"));
      fs.chmodSync(path.join(dir, "p"), 0o777);
      expect(() => privateDir(root(dir), "p")).toThrow(/can be used by other users.*chmod 700/);
      expect(fs.statSync(path.join(dir, "p")).mode & 0o777).toBe(0o777);
    } finally {
      cleanup(dir);
    }
  });

  test("refuses a file at the name, and a link", () => {
    const dir = makeDir(".ct-private-file-");
    try {
      fs.writeFileSync(path.join(dir, "p"), "x");
      expect(() => privateDir(root(dir), "p")).toThrow(/is not a folder/);
      fs.mkdirSync(path.join(dir, "real"), { mode: 0o700 });
      fs.symlinkSync(path.join(dir, "real"), path.join(dir, "link"));
      expect(() => privateDir(root(dir), "link")).toThrow();
    } finally {
      cleanup(dir);
    }
  });

  test("privateDirProblem refuses a folder another user owns", () => {
    const folder = { isDirectory: () => true, uid: 1000, mode: 0o40700 };
    expect(privateDirProblem("/tmp/x", folder, 1001)).toMatch(/belongs to another user/);
    expect(privateDirProblem("/tmp/x", folder, 1000)).toBeNull();
    expect(privateDirProblem("/tmp/x", { ...folder, mode: 0o40750 }, 1000)).toMatch(/other users/);
    expect(privateDirProblem("/tmp/x", folder, null)).toBeNull();
  });
});

describe("mkdir, remove, copy, move", () => {
  test("mkdir creates nested directories and is idempotent", () => {
    const dir = makeDir(".ct-mkdir-");
    try {
      const r = root(dir);
      mkdir(r, "a/b/c");
      mkdir(r, "a/b/c");
      expect(fs.statSync(path.join(dir, "a", "b", "c")).isDirectory()).toBe(true);
    } finally {
      cleanup(dir);
    }
  });

  test("remove deletes a tree and tolerates a missing target", () => {
    const dir = makeDir(".ct-remove-");
    try {
      const r = root(dir);
      mkdir(r, "t/inner");
      remove(r, "t");
      remove(r, "t");
      expect(fs.existsSync(path.join(dir, "t"))).toBe(false);
    } finally {
      cleanup(dir);
    }
  });

  test("copy copies a tree, keeping file modes", () => {
    const dir = makeDir(".ct-copy-");
    try {
      const r = root(dir);
      mkdir(r, "src/deep");
      fs.writeFileSync(path.join(dir, "src", "f.txt"), "x", { mode: 0o600 });
      fs.writeFileSync(path.join(dir, "src", "deep", "g.txt"), "y");
      copy({ root: r, target: "src" }, { root: r, target: "dst" });
      expect(fs.readFileSync(path.join(dir, "dst", "f.txt"), "utf8")).toBe("x");
      expect(fs.readFileSync(path.join(dir, "dst", "deep", "g.txt"), "utf8")).toBe("y");
      expect(fs.statSync(path.join(dir, "dst", "f.txt")).mode & 0o777).toBe(0o600);
    } finally {
      cleanup(dir);
    }
  });

  test("copy refuses a destination inside or equal to the source", () => {
    const dir = makeDir(".ct-copyself-");
    try {
      const r = root(dir);
      mkdir(r, "src");
      fs.writeFileSync(path.join(dir, "src", "f.txt"), "x");
      expect(() => copy({ root: r, target: "src" }, { root: r, target: "src/backup" })).toThrow(
        /inside source/,
      );
      expect(() => copy({ root: r, target: "src" }, { root: r, target: "src" })).toThrow(
        /inside source/,
      );
      expect(fs.existsSync(path.join(dir, "src", "backup"))).toBe(false);
    } finally {
      cleanup(dir);
    }
  });

  test("copy refuses a tree that contains a link anywhere", () => {
    const dir = makeDir(".ct-copylink-");
    try {
      const r = root(dir);
      mkdir(r, "src/deep");
      fs.writeFileSync(path.join(dir, "src", "f.txt"), "x");
      fs.symlinkSync(path.join(dir, "src", "f.txt"), path.join(dir, "src", "deep", "l.txt"));
      expect(() => copy({ root: r, target: "src" }, { root: r, target: "dst" })).toThrow(/symlink/);
    } finally {
      cleanup(dir);
    }
  });

  test("move renames within one root", () => {
    const dir = makeDir(".ct-move-");
    try {
      const r = root(dir);
      fs.writeFileSync(path.join(dir, "a.txt"), "x");
      move({ root: r, target: "a.txt" }, { root: r, target: "b.txt" });
      expect(fs.existsSync(path.join(dir, "a.txt"))).toBe(false);
      expect(fs.readFileSync(path.join(dir, "b.txt"), "utf8")).toBe("x");
    } finally {
      cleanup(dir);
    }
  });
});

describe("the registry", () => {
  test("every exported function is a primitive or a helper", () => {
    const exported = Object.entries(contained)
      .filter(([, value]) => typeof value === "function")
      .map(([name]) => name)
      .sort();
    expect(exported).toEqual([...PRIMITIVES, ...HELPERS].sort());
  });
});
