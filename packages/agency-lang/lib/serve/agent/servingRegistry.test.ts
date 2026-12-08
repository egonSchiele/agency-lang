import * as fs from "fs";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { safeDeleteDirectoryWithin } from "../../utils.js";
import {
  MAX_DESCRIPTION_LENGTH,
  claimEntry,
  entryDescription,
  liveEntries,
  newKey,
  otherServingAgents,
  removeEntry,
  servingName,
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
    description: "The auth service.",
    folder: "/code/auth",
    key: "k",
    ...overrides,
  });

  /** Claims `wanted` for a session, and returns the name it got. */
  const claim = (wanted: string, overrides: Partial<ServingEntry> = {}): string =>
    claimEntry(dir, wanted, (name) => entry({ ...overrides, name })).name;

  const files = () => fs.readdirSync(dir).sort();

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
  });

  describe("claiming a name", () => {
    it("gives the name wanted when nobody has it", () => {
      expect(claim("auth")).toBe("auth");
      expect(liveEntries(dir)).toEqual([entry()]);
    });

    it("writes an entry only its owner can read, and leaves no draft", () => {
      claim("auth");
      expect(fs.statSync(path.join(dir, "auth.json")).mode & 0o777).toBe(0o600);
      expect(files()).toEqual(["auth.json"]);
    });

    it("gives the next number when a running session has the name", () => {
      expect(claim("auth")).toBe("auth");
      expect(claim("auth", { pid: process.ppid })).toBe("auth-2");
      expect(claim("auth")).toBe("auth-3");
    });

    it("never replaces the entry of a running session", () => {
      claim("auth", { port: 1111 });
      claim("auth", { port: 2222 });
      const first = liveEntries(dir).find((each) => each.name === "auth");
      expect(first?.port).toBe(1111);
    });

    it("takes over the name of a session that has gone", () => {
      claim("auth", { pid: GONE_PID, port: 1111 });
      expect(claim("auth", { port: 2222 })).toBe("auth");
      expect(liveEntries(dir)).toEqual([entry({ port: 2222 })]);
    });

    it("skips a name whose file is not an entry, and leaves the file", () => {
      fs.writeFileSync(path.join(dir, "auth.json"), "{ not json");
      expect(claim("auth")).toBe("auth-2");
      expect(fs.readFileSync(path.join(dir, "auth.json"), "utf8")).toBe("{ not json");
    });
  });

  it("drops and removes the entry of a process that has gone", () => {
    claim("old", { pid: GONE_PID });
    claim("auth");
    expect(liveEntries(dir).map((each) => each.name)).toEqual(["auth"]);
    expect(fs.existsSync(path.join(dir, "old.json"))).toBe(false);
  });

  it("ignores a file that is not an entry, and leaves it", () => {
    fs.writeFileSync(path.join(dir, "4821.log"), "an error");
    fs.writeFileSync(path.join(dir, "broken.json"), "{ not json");
    expect(liveEntries(dir)).toEqual([]);
    expect(files()).toEqual(["4821.log", "broken.json"]);
  });

  it("does not trust an entry that names another session than its file does", () => {
    fs.writeFileSync(path.join(dir, "auth.json"), JSON.stringify(entry({ name: "billing" })));
    expect(liveEntries(dir)).toEqual([]);
  });

  it("lists the other sessions, without their keys and without the caller's own", () => {
    claim("auth");
    claim("billing", { folder: "/code/billing", description: "Bills.", pid: process.ppid });
    expect(otherServingAgents(dir, process.pid)).toEqual([
      { name: "billing", description: "Bills.", folder: "/code/billing" },
    ]);
  });

  describe("removing an entry", () => {
    it("removes a session's own", () => {
      claim("auth");
      removeEntry(dir, "auth", process.pid);
      expect(files()).toEqual([]);
    });

    it("leaves an entry another process has written under the name since", () => {
      claim("auth", { pid: process.ppid });
      removeEntry(dir, "auth", process.pid);
      expect(files()).toEqual(["auth.json"]);
    });
  });

  describe("a description", () => {
    it("is one line with its control characters replaced", () => {
      expect(entryDescription("  BMO:\n workouts,\tlists \x1b[2J ")).toBe(
        "BMO: workouts, lists \uFFFD[2J",
      );
    });

    it("is cut to the longest an entry holds, by character", () => {
      const long = "🍕".repeat(MAX_DESCRIPTION_LENGTH + 10);
      const cut = entryDescription(long);
      expect(Array.from(cut)).toHaveLength(MAX_DESCRIPTION_LENGTH);
      claim("auth", { description: cut });
      expect(liveEntries(dir)[0].description).toBe(cut);
    });
  });

  it("makes a new key each time", () => {
    expect(newKey()).toMatch(/^[0-9a-f]{48}$/);
    expect(newKey()).not.toBe(newKey());
  });
});
