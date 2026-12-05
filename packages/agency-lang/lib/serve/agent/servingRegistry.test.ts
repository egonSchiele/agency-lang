import * as fs from "fs";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { safeDeleteDirectoryWithin } from "../../utils.js";
import {
  freeName,
  liveEntries,
  newKey,
  otherServingAgents,
  removeEntry,
  servingName,
  writeEntry,
  type ServingEntry,
} from "./servingRegistry.js";

/** A process id that no process has. */
const GONE_PID = 2 ** 22 + 12345;

describe("the registry of serving agents", () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(process.cwd(), ".agency-tmp-serving-"));
  });

  afterEach(() => {
    expect(safeDeleteDirectoryWithin(process.cwd(), dir).success).toBe(true);
  });

  const entry = (overrides: Partial<ServingEntry> = {}): ServingEntry => ({
    name: "auth",
    port: 8701,
    pid: process.pid,
    folder: "/code/auth",
    key: "k",
    ...overrides,
  });

  describe("a name", () => {
    const names = [
      { given: "auth", name: "auth" },
      { given: "My Billing App!", name: "my-billing-app" },
      { given: "../../etc", name: "etc" },
      { given: "---", name: "agent" },
      { given: "", name: "agent" },
    ];

    it.each(names)("$given becomes $name", ({ given, name }) => {
      expect(servingName(given)).toBe(name);
    });

    it("gets a number when a running session has it", () => {
      expect(freeName("auth", [])).toBe("auth");
      expect(freeName("auth", ["auth"])).toBe("auth-2");
      expect(freeName("auth", ["auth", "auth-2"])).toBe("auth-3");
    });
  });

  it("writes an entry only its owner can read", () => {
    writeEntry(dir, entry());
    const mode = fs.statSync(path.join(dir, "auth.json")).mode & 0o777;
    expect(mode).toBe(0o600);
    expect(liveEntries(dir)).toEqual([entry()]);
  });

  it("drops and removes the entry of a process that has gone", () => {
    writeEntry(dir, entry({ name: "old", pid: GONE_PID }));
    writeEntry(dir, entry());
    expect(liveEntries(dir).map((each) => each.name)).toEqual(["auth"]);
    expect(fs.existsSync(path.join(dir, "old.json"))).toBe(false);
  });

  it("ignores a file that is not an entry, and leaves it", () => {
    fs.writeFileSync(path.join(dir, "auth.log"), "an error");
    fs.writeFileSync(path.join(dir, "broken.json"), "{ not json");
    expect(liveEntries(dir)).toEqual([]);
    expect(fs.existsSync(path.join(dir, "auth.log"))).toBe(true);
  });

  it("does not trust an entry that names another session than its file does", () => {
    fs.writeFileSync(path.join(dir, "auth.json"), JSON.stringify(entry({ name: "billing" })));
    expect(liveEntries(dir)).toEqual([]);
  });

  it("lists the other sessions, without their keys and without the caller's own", () => {
    writeEntry(dir, entry());
    writeEntry(dir, entry({ name: "billing", folder: "/code/billing", pid: process.ppid }));
    expect(otherServingAgents(dir, process.pid)).toEqual([
      { name: "billing", folder: "/code/billing" },
    ]);
  });

  describe("removing an entry", () => {
    it("removes a session's own", () => {
      writeEntry(dir, entry());
      removeEntry(dir, "auth", process.pid);
      expect(fs.existsSync(path.join(dir, "auth.json"))).toBe(false);
    });

    it("leaves an entry another process has written under the name since", () => {
      writeEntry(dir, entry({ pid: process.ppid }));
      removeEntry(dir, "auth", process.pid);
      expect(fs.existsSync(path.join(dir, "auth.json"))).toBe(true);
    });
  });

  it("makes a new key each time", () => {
    expect(newKey()).toMatch(/^[0-9a-f]{48}$/);
    expect(newKey()).not.toBe(newKey());
  });
});
