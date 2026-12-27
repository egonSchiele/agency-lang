import fs from "fs";
import os from "os";
import path from "path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { compileFixtures, removeFixtures, type Fixture } from "../serve/agent/agentTestHelpers.js";
import { safeDeleteDirectoryWithin } from "../utils.js";
import { _storeFileName } from "./store.js";

// Each node approves the store's own two effects and nothing else, so a
// question a block asks pauses the run.
const SOURCE = `
import { readData, removeData, updateData } from "std::store"
import { epoch } from "./dates.js"

def storeOnly(intr: any) {
  if (intr.effect == "std::storeRead" || intr.effect == "std::storeWrite") {
    return approve()
  }
  return pass()
}

node read(store: string, key: string) {
  handle {
    return readData(store, key)
  } with storeOnly
}

node bump(store: string, key: string) {
  handle {
    return updateData(store, key) as data {
      data.n = (data.n ?? 0) + 1
      return data
    }
  } with storeOnly
}

node setTo(store: string, key: string, value: any) {
  handle {
    return updateData(store, key) as data {
      return value
    }
  } with storeOnly
}

node wrapped(store: string, key: string) {
  handle {
    return updateData(store, key) as data {
      return success({ wrapped: true })
    }
  } with storeOnly
}

node failing(store: string, key: string) {
  handle {
    const result = updateData(store, key) as data {
      return failure("no model named nope")
    }
    if (isFailure(result)) {
      return [result.error, result.destructiveRan]
    }
    return "unexpected success"
  } with storeOnly
}

node bumpReporting(store: string, key: string) {
  handle {
    const result = updateData(store, key) as data {
      data.n = (data.n ?? 0) + 1
      return data
    }
    if (isFailure(result)) {
      return ["failed", result.destructiveRan]
    }
    return ["written", false]
  } with storeOnly
}

node nested(store: string, key: string) {
  handle {
    return updateData(store, key) as data {
      const inner = updateData(store, key) as again {
        return again
      }
      if (isFailure(inner)) {
        data.inner = inner.error
      }
      return data
    }
  } with storeOnly
}

node removeInside(store: string, key: string) {
  handle {
    return updateData(store, key) as data {
      const inner = removeData(store, key)
      if (isFailure(inner)) {
        data.inner = inner.error
      }
      return data
    }
  } with storeOnly
}

node forked(store: string, key: string) {
  handle {
    return updateData(store, key) as data {
      const inner = fork([1]) as item {
        return updateData(store, key) as again {
          return again
        }
      }
      if (isFailure(inner[0])) {
        data.inner = inner[0].error
      }
      return data
    }
  } with storeOnly
}

node otherKey(store: string, key: string, other: string) {
  handle {
    return updateData(store, key) as data {
      const inner = updateData(store, other) as again {
        again.touched = true
        return again
      }
      if (isFailure(inner)) {
        data.inner = inner.error
      }
      return data
    }
  } with storeOnly
}

node dated(store: string, key: string) {
  handle {
    return updateData(store, key) as data {
      return epoch()
    }
  } with storeOnly
}

node datedField(store: string, key: string) {
  handle {
    return updateData(store, key) as data {
      data.when = epoch()
      return data
    }
  } with storeOnly
}

node asking(store: string, key: string) {
  handle {
    return updateData(store, key) as data {
      data.before = true
      raise interrupt("go on?")
      data.n = (data.n ?? 0) + 1
      return data
    }
  } with storeOnly
}

node askingRefused(store: string, key: string) {
  handle {
    const result = updateData(store, key) as data {
      data.before = true
      raise interrupt("go on?")
      data.n = 1
      return data
    }
    if (isFailure(result)) {
      return [result.error, result.rejected, result.destructiveRan]
    }
    return "unexpected success"
  } with (intr) {
    if (intr.effect == "std::storeWrite") {
      return approve()
    }
    return reject()
  }
}

node remove(store: string, key: string) {
  handle {
    return removeData(store, key)
  } with storeOnly
}

node refused(store: string, key: string) {
  handle {
    const result = updateData(store, key) as data {
      data.n = 1
      return data
    }
    if (isFailure(result)) {
      return ["failed", result.destructiveRan]
    }
    return "unexpected success"
  } with reject
}

node asked(store: string, key: string) {
  const result = readData(store, key)
  return "done"
}
`;

type NodeResult = { data: any };
type Program = {
  read(store: string, key: string): Promise<NodeResult>;
  bump(store: string, key: string): Promise<NodeResult>;
  setTo(store: string, key: string, value: unknown): Promise<NodeResult>;
  wrapped(store: string, key: string): Promise<NodeResult>;
  failing(store: string, key: string): Promise<NodeResult>;
  bumpReporting(store: string, key: string): Promise<NodeResult>;
  nested(store: string, key: string): Promise<NodeResult>;
  removeInside(store: string, key: string): Promise<NodeResult>;
  forked(store: string, key: string): Promise<NodeResult>;
  otherKey(store: string, key: string, other: string): Promise<NodeResult>;
  dated(store: string, key: string): Promise<NodeResult>;
  datedField(store: string, key: string): Promise<NodeResult>;
  asking(store: string, key: string): Promise<NodeResult>;
  askingRefused(store: string, key: string): Promise<NodeResult>;
  remove(store: string, key: string): Promise<NodeResult>;
  refused(store: string, key: string): Promise<NodeResult>;
  asked(store: string, key: string): Promise<NodeResult>;
  hasInterrupts(data: unknown): boolean;
  approve(): unknown;
  reject(): unknown;
  respondToInterrupts(interrupts: unknown, responses: unknown[]): Promise<NodeResult>;
};

describe("std::store", () => {
  let fixture: Fixture;
  let program: Program;
  let second: Program;
  let home: string;
  let store: string;

  beforeAll(async () => {
    // Two compiled programs, to check that two programs in one process
    // take turns on one key.
    // A value only TypeScript can make: an object to JavaScript that JSON
    // keeps as a string.
    const folder = path.resolve(".agency-tmp", "std-store");
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(
      path.join(folder, "dates.js"),
      "export function epoch() { return new Date(0); }\n",
    );
    fixture = compileFixtures("std-store", { first: SOURCE, second: SOURCE });
    expect(fixture.dir).toBe(folder);
    program = (await import(fixture.compiledPath("first"))) as Program;
    second = (await import(fixture.compiledPath("second"))) as Program;
  });

  afterAll(() => {
    removeFixtures(fixture);
  });

  beforeEach(() => {
    home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agency-store-")));
    store = path.join(home, "made", "store");
  });

  afterEach(() => {
    safeDeleteDirectoryWithin(os.tmpdir(), home);
  });

  const fileOf = (key: string): string => path.join(store, _storeFileName(key));
  const kept = (key: string): unknown => JSON.parse(fs.readFileSync(fileOf(key), "utf8"));
  const valueOf = (result: NodeResult): unknown => {
    expect(result.data.success).toBe(true);
    return result.data.value;
  };

  describe("a key's file name", () => {
    it("keeps lowercase letters, digits, - and _ as they are", () => {
      expect(_storeFileName("conn-4f1c2a9b03de")).toBe("conn-4f1c2a9b03de.json");
      expect(_storeFileName("a_b-9")).toBe("a_b-9.json");
    });

    it("encodes everything else, so no key leaves the folder", () => {
      expect(_storeFileName("ada@example.com")).toBe("ada%40example%2ecom.json");
      expect(_storeFileName("../x")).toBe("%2e%2e%2fx.json");
      expect(_storeFileName("a b")).toBe("a%20b.json");
      expect(_storeFileName("é")).toBe("%c3%a9.json");
    });

    it("gives two keys that differ only in case two names with no capital in them", () => {
      const upper = _storeFileName("Ada@Example.com");
      const lower = _storeFileName("ada@example.com");
      expect(upper).toBe("%41da%40%45xample%2ecom.json");
      expect(upper.toLowerCase()).toBe(upper);
      expect(upper).not.toBe(lower);
    });

    it("refuses an empty key and one whose name is too long", () => {
      expect(() => _storeFileName("")).toThrow("must not be empty");
      expect(() => _storeFileName("a".repeat(196))).toThrow("too long");
      expect(_storeFileName("a".repeat(195))).toHaveLength(200);
    });
  });

  describe("reading, updating and removing", () => {
    it("reads a key with nothing kept as an empty object, in a store that does not exist", async () => {
      expect(valueOf(await program.read(store, "nobody"))).toEqual({});
      expect(fs.existsSync(store)).toBe(false);
    });

    it("writes what the block returns, and reads it back", async () => {
      expect(valueOf(await program.bump(store, "ada"))).toEqual({ n: 1 });
      expect(valueOf(await program.bump(store, "ada"))).toEqual({ n: 2 });
      expect(valueOf(await program.read(store, "ada"))).toEqual({ n: 2 });
      expect(kept("ada")).toEqual({ n: 2 });
    });

    it("keeps keys with a slash, dots, a space and @ inside the folder", async () => {
      for (const key of ["a/b", "..", "../../x", "a b", "ada@example.com"]) {
        expect(valueOf(await program.setTo(store, key, { key }))).toEqual({ key });
        expect(valueOf(await program.read(store, key))).toEqual({ key });
      }
      expect(fs.readdirSync(store)).toHaveLength(5);
      expect(fs.readdirSync(path.dirname(store))).toEqual(["store"]);
    });

    it("keeps two keys that differ only in case apart", async () => {
      await program.setTo(store, "Ada", { who: "upper" });
      await program.setTo(store, "ada", { who: "lower" });
      expect(valueOf(await program.read(store, "Ada"))).toEqual({ who: "upper" });
      expect(valueOf(await program.read(store, "ada"))).toEqual({ who: "lower" });
    });

    it("removes a key, and removing one with nothing kept succeeds", async () => {
      await program.bump(store, "ada");
      expect((await program.remove(store, "ada")).data.success).toBe(true);
      expect(valueOf(await program.read(store, "ada"))).toEqual({});
      expect(fs.existsSync(fileOf("ada"))).toBe(false);
      expect((await program.remove(store, "ada")).data.success).toBe(true);
    });

    it("refuses an empty key before it asks anything", async () => {
      const result = await program.asked(store, "");
      expect(program.hasInterrupts(result.data)).toBe(false);
      expect(result.data).toBe("done");
    });
  });

  describe("what the block returns", () => {
    it.each([
      ["a string", "text"],
      ["a list", [1, 2]],
      ["null", null],
      ["a number", 3],
    ])("writes nothing for %s, and says an object is needed", async (_name, value) => {
      await program.setTo(store, "ada", { kept: true });
      const result = await program.setTo(store, "ada", value);
      expect(result.data.success).toBe(false);
      expect(result.data.error).toContain("must return an object");
      expect(kept("ada")).toEqual({ kept: true });
    });

    it("writes nothing for a Date, which JSON keeps as a string", async () => {
      await program.setTo(store, "ada", { kept: true });
      const result = await program.dated(store, "ada");
      expect(result.data.success).toBe(false);
      expect(result.data.error).toContain("must return an object");
      expect(kept("ada")).toEqual({ kept: true });
      expect(valueOf(await program.bump(store, "ada"))).toEqual({ kept: true, n: 1 });
    });

    it("returns the object as the next read gives it", async () => {
      const written = valueOf(await program.datedField(store, "ada"));
      expect(written).toEqual({ when: "1970-01-01T00:00:00.000Z" });
      expect(valueOf(await program.read(store, "ada"))).toEqual(written);
    });

    it("leaves the old object in place when the block fails, and hands the failure on", async () => {
      await program.setTo(store, "ada", { kept: true });
      const result = await program.failing(store, "ada");
      expect(result.data).toEqual(["no model named nope", false]);
      expect(kept("ada")).toEqual({ kept: true });
    });

    it("writes the object inside a success", async () => {
      expect(valueOf(await program.wrapped(store, "ada"))).toEqual({ wrapped: true });
      expect(kept("ada")).toEqual({ wrapped: true });
    });

    it("fails on a file that does not hold a JSON object, and leaves it alone", async () => {
      fs.mkdirSync(store, { recursive: true });
      fs.writeFileSync(fileOf("ada"), "[1, 2]");
      expect((await program.read(store, "ada")).data.success).toBe(false);
      const update = await program.bump(store, "ada");
      expect(update.data.success).toBe(false);
      expect(update.data.error).toContain("does not hold a JSON object");
      expect(fs.readFileSync(fileOf("ada"), "utf8")).toBe("[1, 2]");
    });
  });

  describe("one update at a time", () => {
    it("counts every one of twenty updates from twenty runs", async () => {
      await Promise.all(Array.from({ length: 20 }, () => program.bump(store, "count")));
      expect(kept("count")).toEqual({ n: 20 });
    });

    it("counts every update when two compiled programs share the key", async () => {
      await Promise.all(
        Array.from({ length: 20 }, (_unused, index) =>
          (index % 2 === 0 ? program : second).bump(store, "count"),
        ),
      );
      expect(kept("count")).toEqual({ n: 20 });
    });

    const REFUSED = "cannot be updated from inside the block of updateData";

    it("fails an update of a key from inside an update of the same key", async () => {
      const result = await program.nested(store, "ada");
      expect(valueOf(result)).toEqual({ inner: expect.stringContaining(REFUSED) });
    });

    it("fails a remove of a key from inside an update of the same key", async () => {
      const result = await program.removeInside(store, "ada");
      expect(valueOf(result)).toEqual({ inner: expect.stringContaining(REFUSED) });
    });

    // A branch has a state stack of its own, started from the block's.
    it("fails an update made from a fork inside the block, and the key is still usable", async () => {
      const result = await program.forked(store, "ada");
      expect(valueOf(result)).toEqual({ inner: expect.stringContaining(REFUSED) });
      expect(valueOf(await program.bump(store, "ada"))).toEqual({
        inner: expect.stringContaining(REFUSED),
        n: 1,
      });
    });

    it("fails an update of another key from inside the block", async () => {
      const result = await program.otherKey(store, "a", "b");
      expect(valueOf(result)).toEqual({ inner: expect.stringContaining(REFUSED) });
      expect(fs.existsSync(fileOf("b"))).toBe(false);
    });

    // Each would hold the key the other wants, if a nested update waited.
    it("finishes two requests that nest the same two keys in opposite orders", async () => {
      const [first, other] = await Promise.all([
        program.otherKey(store, "a", "b"),
        program.otherKey(store, "b", "a"),
      ]);
      expect(first.data.success).toBe(true);
      expect(other.data.success).toBe(true);
      expect(valueOf(await program.bump(store, "a"))).toMatchObject({ n: 1 });
      expect(valueOf(await program.bump(store, "b"))).toMatchObject({ n: 1 });
    });
  });

  describe("a block that asks", () => {
    it("saves nothing over a change made while it waited, and says so", async () => {
      const paused = await program.asking(store, "ada");
      expect(program.hasInterrupts(paused.data)).toBe(true);
      expect(fs.existsSync(fileOf("ada"))).toBe(false);

      // Another request changes the key while the first waits.
      await program.setTo(store, "ada", { n: 10, other: "kept" });

      const done = await program.respondToInterrupts(paused.data, [program.approve()]);
      expect(done.data.success).toBe(false);
      expect(done.data.error).toContain("This key changed while the update waited for an answer");
      expect(kept("ada")).toEqual({ n: 10, other: "kept" });
    });

    it("goes on from the line it asked at, and keeps what it changed before it", async () => {
      const paused = await program.asking(store, "ada");
      const done = await program.respondToInterrupts(paused.data, [program.approve()]);
      expect(valueOf(done)).toEqual({ before: true, n: 1 });
      expect(kept("ada")).toEqual({ before: true, n: 1 });
    });

    it("writes nothing when a handler rejects its question", async () => {
      // The failure is the rejection itself, and not an error from the
      // code that handles one.
      expect((await program.askingRefused(store, "ada")).data).toEqual([
        "interrupt rejected",
        true,
        false,
      ]);
      expect(fs.existsSync(fileOf("ada"))).toBe(false);
      expect(valueOf(await program.bump(store, "ada"))).toEqual({ n: 1 });
    });

    it("writes nothing when its question is rejected after the run paused", async () => {
      const paused = await program.asking(store, "ada");
      expect(program.hasInterrupts(paused.data)).toBe(true);
      const done = await program.respondToInterrupts(paused.data, [program.reject()]);
      expect(done.data.success).toBe(false);
      expect(fs.existsSync(fileOf("ada"))).toBe(false);
    });

    it("does not hold the lock while it waits", async () => {
      const paused = await program.asking(store, "ada");
      expect(program.hasInterrupts(paused.data)).toBe(true);
      expect(valueOf(await program.bump(store, "ada"))).toEqual({ n: 1 });
    });
  });

  describe("failures and the calling tool", () => {
    it("reads nothing and writes nothing when the effect is rejected", async () => {
      expect((await program.refused(store, "ada")).data).toEqual(["failed", false]);
      expect(fs.existsSync(store)).toBe(false);
    });

    it("marks a failed write as destructive work that ran", async () => {
      fs.mkdirSync(store, { recursive: true });
      fs.chmodSync(store, 0o500);
      try {
        expect((await program.bumpReporting(store, "ada")).data).toEqual(["failed", true]);
      } finally {
        fs.chmodSync(store, 0o700);
      }
    });
  });

  describe("who can read the files", () => {
    it("writes a file for its owner only, in a folder for its owner only", async () => {
      await program.bump(store, "ada");
      expect(fs.statSync(fileOf("ada")).mode & 0o777).toBe(0o600);
      expect(fs.statSync(store).mode & 0o777).toBe(0o700);
    });

    it("leaves a folder that was already there as it is", async () => {
      fs.mkdirSync(store, { recursive: true });
      fs.chmodSync(store, 0o755);
      await program.bump(store, "ada");
      expect(fs.statSync(store).mode & 0o777).toBe(0o755);
      expect(fs.statSync(fileOf("ada")).mode & 0o777).toBe(0o600);
    });
  });

  describe("the effects", () => {
    it("names the store's real folder and the key, and never the data", async () => {
      const paused = await program.asked(store, "ada");
      expect(program.hasInterrupts(paused.data)).toBe(true);
      const [interrupt] = paused.data as { effect: string; data: Record<string, unknown> }[];
      expect(interrupt.effect).toBe("std::storeRead");
      expect(interrupt.data).toEqual({ store, key: "ada" });
    });
  });
});
