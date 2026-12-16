import fs from "fs";
import os from "os";
import path from "path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { compileFixtures, removeFixtures, type Fixture } from "../serve/agent/agentTestHelpers.js";
import { _storeFileName } from "./store.js";

// Each node approves the store's own two effects and nothing else, so a
// question a block asks pauses the run.
const SOURCE = `
import { readData, removeData, updateData } from "std::store"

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
  asking(store: string, key: string): Promise<NodeResult>;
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
    fixture = compileFixtures("std-store", { first: SOURCE, second: SOURCE });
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

    it("fails an update of a key from inside an update of the same key", async () => {
      const result = await program.nested(store, "ada");
      expect(valueOf(result)).toEqual({
        inner: expect.stringContaining("already being updated"),
      });
    });

    it("fails a remove of a key from inside an update of the same key", async () => {
      const result = await program.removeInside(store, "ada");
      expect(valueOf(result)).toEqual({
        inner: expect.stringContaining("already being updated"),
      });
    });
  });

  describe("a block that asks", () => {
    it("writes nothing while it waits, and keeps a change made meanwhile", async () => {
      const paused = await program.asking(store, "ada");
      expect(program.hasInterrupts(paused.data)).toBe(true);
      expect(fs.existsSync(fileOf("ada"))).toBe(false);

      // Another request changes the key while the first waits.
      await program.setTo(store, "ada", { n: 10, other: "kept" });

      const done = await program.respondToInterrupts(paused.data, [program.approve()]);
      expect(valueOf(done)).toEqual({ n: 11, other: "kept" });
      expect(kept("ada")).toEqual({ n: 11, other: "kept" });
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
