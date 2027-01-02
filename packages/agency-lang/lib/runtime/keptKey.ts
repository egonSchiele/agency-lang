// A secret key kept in a file, so that it is the same after a restart. `listen`
// keeps a program's key this way, and `compile` the key it signs programs with.
import crypto from "crypto";
import * as fs from "fs";
import * as path from "path";

export function newKey(): string {
  return crypto.randomBytes(24).toString("hex");
}

/** What `newKey` makes: 48 hex digits. */
const KEY = /^[0-9a-f]{48}$/;

function keyFile(dir: string, name: string): string {
  return path.join(dir, `${name}.key`);
}

/** The key in `<dir>/<name>.key`, or null when there is none or it is not a key.
 *  A link is refused: the folder is private, and nothing should point out
 *  of it. */
export function readKeptKey(dir: string, name: string): string | null {
  const file = keyFile(dir, name);
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(file);
  } catch {
    // No file yet: the first start.
    return null;
  }
  if (!stat.isFile()) {
    throw new Error(`${file} is not a plain file. Remove it, and try again.`);
  }
  const text = fs.readFileSync(file, "utf8").trim();
  return KEY.test(text) ? text : null;
}

/** Save `key` as `<dir>/<name>.key` in a folder that has none. */
export function saveKey(dir: string, name: string, key: string): void {
  if (!KEY.test(key)) {
    throw new Error("A kept key is 48 hex digits.");
  }
  fs.writeFileSync(keyFile(dir, name), `${key}\n`, { mode: 0o600, flag: "wx" });
}

/** The key in `<dir>/<name>.key`, made and saved with mode 0600 when there
 *  is none. A copy started at the same time that finds the file already
 *  made uses the key in it. */
export function keptKey(dir: string, name: string): string {
  const file = keyFile(dir, name);
  const kept = readKeptKey(dir, name);
  if (kept !== null) {
    return kept;
  }
  const key = newKey();
  const draft = `${file}.${process.pid}.draft`;
  fs.rmSync(draft, { force: true });
  fs.writeFileSync(draft, `${key}\n`, { mode: 0o600, flag: "wx" });
  try {
    fs.linkSync(draft, file);
    return key;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
      throw error;
    }
    // Made by another copy just now, or a file that holds no key.
    const other = readKeptKey(dir, name);
    if (other !== null) {
      return other;
    }
    fs.renameSync(draft, file);
    return key;
  } finally {
    fs.rmSync(draft, { force: true });
  }
}
