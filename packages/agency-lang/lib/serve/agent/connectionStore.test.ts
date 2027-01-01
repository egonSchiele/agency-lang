import { describe, expect, it } from "vitest";
import { makeCheckpoint } from "../../runtime/checkpointTestHelpers.js";
import { memoryHost } from "../../host/memoryHost.js";
import { FakeClock } from "../../runtime/clock.js";
import { PAUSED_RUN_LIMIT, fileConnectionStore, isConnectionId } from "./connectionStore.js";
import type { Caller } from "../../runtime/connections/messages.js";

const HOME = "/home/me/.agency";

const perry: Caller = {
  name: "perry",
  verified: true,
  sameUser: false,
  address: "10.0.0.2",
  callback: null,
};
const stranger: Caller = {
  name: "x",
  verified: false,
  sameUser: false,
  address: "10.0.0.9",
  callback: null,
};

function setup() {
  const host = memoryHost({ variables: { AGENCY_HOME: HOME }, files: {} });
  return { host, store: fileConnectionStore(host) };
}

describe("the connection store", () => {
  it("creates a connection with an id and a secret", async () => {
    const { store } = setup();
    const made = await store.create(perry, "key-hash");
    expect(made.id).toMatch(/^conn-[0-9a-f]{12}$/);
    expect(made.secret).toMatch(/^[0-9a-f]{32}$/);
  });

  it("opens a connection with its own secret", async () => {
    const { store } = setup();
    const made = await store.create(perry, "key-hash");
    const opened = await store.open(made.id, made.secret);
    expect(opened?.caller).toEqual(perry);
    expect(opened?.keyHash).toBe("key-hash");
    expect(opened?.messages).toEqual([]);
  });

  it("refuses a wrong secret, an unknown id, and another connection's secret", async () => {
    const { store } = setup();
    const one = await store.create(perry, "key-hash");
    const two = await store.create(stranger, null);
    expect(await store.open(one.id, "0".repeat(32))).toBeNull();
    expect(await store.open("conn-000000000000", one.secret)).toBeNull();
    expect(await store.open(one.id, two.secret)).toBeNull();
  });

  it("never turns text that is not an id into a path", async () => {
    const { store } = setup();
    const made = await store.create(perry, "key-hash");
    expect(isConnectionId("../../x")).toBe(false);
    expect(await store.open("../../x", made.secret)).toBeNull();
    expect(await store.open(`${made.id}/../${made.id}`, made.secret)).toBeNull();
  });

  it("does not keep the secret", async () => {
    const { host, store } = setup();
    const made = await store.create(perry, "key-hash");
    const root = await host.files.root(`${HOME}/connections/${made.id}`);
    const text = await host.files.readText(root, "connection.json");
    expect(text).not.toContain(made.secret);
    expect(text).toContain("perry");
  });

  it("saves and returns the conversation", async () => {
    const { store } = setup();
    const made = await store.create(perry, "key-hash");
    const messages = [{ role: "user" as const, content: "hello" }];
    await store.saveMessages(made.id, messages);
    expect((await store.open(made.id, made.secret))?.messages).toEqual(messages);
  });

  it("reads a connection stored before callers had sameUser as not the same user", async () => {
    const { host, store } = setup();
    const made = await store.create(perry, "key-hash");
    const root = await host.files.root(`${HOME}/connections/${made.id}`);
    const stored = JSON.parse(await host.files.readText(root, "connection.json"));
    delete stored.caller.sameUser;
    await host.files.writeText(root, "connection.json", JSON.stringify(stored));
    expect((await store.open(made.id, made.secret))?.caller.sameUser).toBe(false);
  });

  describe("scopes", () => {
    it("starts a connection with none", async () => {
      const { store } = setup();
      const made = await store.create(perry, "key-hash");
      expect((await store.open(made.id, made.secret))?.scopes).toEqual([]);
    });

    it("reads a connection stored before scopes existed as holding none", async () => {
      const { host, store } = setup();
      const made = await store.create(perry, "key-hash");
      const root = await host.files.root(`${HOME}/connections/${made.id}`);
      const stored = JSON.parse(await host.files.readText(root, "connection.json"));
      delete stored.scopes;
      await host.files.writeText(root, "connection.json", JSON.stringify(stored));
      expect((await store.open(made.id, made.secret))?.scopes).toEqual([]);
    });

    it("reads a connection stored before caller tools existed as lending none", async () => {
      const { host, store } = setup();
      const made = await store.create(perry, "key-hash");
      const root = await host.files.root(`${HOME}/connections/${made.id}`);
      const stored = JSON.parse(await host.files.readText(root, "connection.json"));
      delete stored.callerTools;
      await host.files.writeText(root, "connection.json", JSON.stringify(stored));
      expect((await store.open(made.id, made.secret))?.callerTools).toEqual([]);
    });

    it("keeps the caller tools a connection registers, once", async () => {
      const { store } = setup();
      const made = await store.create(perry, "key-hash");
      const tool = (name: string) => ({
        name,
        description: "",
        inputSchema: { type: "object" as const },
        params: [],
        destructive: false,
        idempotent: false,
        returns: null,
      });
      expect(await store.saveCallerTools(made.id, [tool("lookup")])).toBe("saved");
      expect(await store.saveCallerTools(made.id, [tool("other")])).toBe("alreadyRegistered");
      // A connection has caller tools or a scope, never both, whichever
      // of the two is asked for second.
      expect(await store.saveScopes(made.id, ["parent"])).toEqual([]);
      const scoped = await store.create(stranger, null);
      expect(await store.saveScopes(scoped.id, ["parent"])).toEqual(["parent"]);
      expect(await store.saveCallerTools(scoped.id, [tool("lookup")])).toBe("holdsScope");
      expect((await store.open(scoped.id, scoped.secret))?.callerTools).toEqual([]);
      const opened = await store.open(made.id, made.secret);
      expect(opened?.callerTools.map((each) => each.name)).toEqual(["lookup"]);
      // Saving the conversation keeps them.
      await store.saveMessages(made.id, [{ role: "user", content: "hi" }]);
      expect((await store.open(made.id, made.secret))?.callerTools).toHaveLength(1);
    });

    it("replaces the scopes, and leaves the conversation as it was", async () => {
      const { store } = setup();
      const made = await store.create(perry, "key-hash");
      const messages = [{ role: "user" as const, content: "hello" }];
      await store.saveMessages(made.id, messages);
      await store.saveScopes(made.id, ["parent"]);
      expect((await store.open(made.id, made.secret))?.scopes).toEqual(["parent"]);
      await store.saveScopes(made.id, []);
      const opened = await store.open(made.id, made.secret);
      expect(opened?.scopes).toEqual([]);
      expect(opened?.messages).toEqual(messages);
    });

    it("keeps the scopes when the conversation is saved", async () => {
      const { store } = setup();
      const made = await store.create(perry, "key-hash");
      await store.saveScopes(made.id, ["parent"]);
      await store.saveMessages(made.id, [{ role: "user" as const, content: "hello" }]);
      expect((await store.open(made.id, made.secret))?.scopes).toEqual(["parent"]);
    });
  });

  describe("paused runs", () => {
    const pausedRun = (id: string, pausedAt: number, type: "tool" | "chat" = "tool") => ({
      id,
      call: type === "chat" ? { type } : { type, name: "greet" },
      interrupts: [
        {
          type: "interrupt" as const,
          effect: "app::confirm",
          message: "proceed?",
          origin: "",
          interruptId: id,
          data: {},
          runId: "run",
        },
      ],
      pausedAt,
    });

    it("encrypts the checkpoint inside the stored run", async () => {
      const { host, store } = setup();
      host.state.variables.AGENCY_CHECKPOINT_ENCRYPTION_KEY = "ab".repeat(32);
      const made = await store.create(perry, "key-hash");
      const run = pausedRun("int-1", 10);
      const checkpoint = makeCheckpoint({ token: "test-credential" });
      await store.savePausedRun(made.id, {
        ...run,
        interrupts: [{ ...run.interrupts[0], checkpoint }],
      });
      const bytes = Object.values(host.state.files)
        .map((file) => new TextDecoder().decode(file))
        .join("");
      expect(bytes).toContain("encryptedCheckpoint");
      expect(bytes).not.toContain("test-credential");
      const restored = await store.takePausedRun(made.id, run.id);
      expect(restored?.interrupts[0].checkpoint?.toJSON()).toEqual(checkpoint.toJSON());
    });

    it("keeps a paused run, and gives it back once", async () => {
      const { store } = setup();
      const made = await store.create(perry, "key-hash");
      const run = pausedRun("int-1", 10);
      await store.savePausedRun(made.id, run);
      expect(await store.countPausedRuns(made.id)).toBe(1);
      expect(await store.readPausedRun(made.id, "int-1")).toEqual(run);
      expect(await store.countPausedRuns(made.id)).toBe(1);
      expect(await store.takePausedRun(made.id, "int-1")).toEqual(run);
      expect(await store.takePausedRun(made.id, "int-1")).toBeNull();
      expect(await store.countPausedRuns(made.id)).toBe(0);
    });

    // Two answers for one run must not both resume it.
    it("gives a paused run to only one of two takers", async () => {
      const { store } = setup();
      const made = await store.create(perry, "key-hash");
      await store.savePausedRun(made.id, pausedRun("int-1", 10));
      const taken = await Promise.all([
        store.takePausedRun(made.id, "int-1"),
        store.takePausedRun(made.id, "int-1"),
      ]);
      expect(taken.filter((each) => each !== null)).toHaveLength(1);
    });

    it("finds a paused run only under its own connection", async () => {
      const { store } = setup();
      const one = await store.create(perry, "key-hash");
      const two = await store.create(stranger, null);
      await store.savePausedRun(one.id, pausedRun("int-1", 10));
      expect(await store.readPausedRun(two.id, "int-1")).toBeNull();
      expect(await store.takePausedRun(two.id, "int-1")).toBeNull();
      expect(await store.countPausedRuns(two.id)).toBe(0);
      expect(await store.countPausedRuns(one.id)).toBe(1);
    });

    it("never turns an id a caller sent into a path", async () => {
      const { store } = setup();
      const made = await store.create(perry, "key-hash");
      await store.savePausedRun(made.id, pausedRun("int-1", 10));
      expect(await store.takePausedRun(made.id, "../connection")).toBeNull();
      expect(await store.takePausedRun("../../x", "int-1")).toBeNull();
      expect(await store.countPausedRuns(made.id)).toBe(1);
    });

    it("keeps as many as its limit, and one more takes the place of the oldest", async () => {
      const host = memoryHost({ variables: { AGENCY_HOME: HOME }, files: {} });
      const store = fileConnectionStore(host, { pausedRunLimit: 3 });
      const made = await store.create(perry, "key-hash");
      for (let index = 1; index <= 4; index++) {
        await store.savePausedRun(made.id, pausedRun(`int-${index}`, index * 10));
      }
      expect(await store.countPausedRuns(made.id)).toBe(3);
      expect(await store.readPausedRun(made.id, "int-1")).toBeNull();
      expect(await store.readPausedRun(made.id, "int-2")).not.toBeNull();
      expect(await store.readPausedRun(made.id, "int-4")).not.toBeNull();
    });

    it("keeps a hundred when no limit is given", async () => {
      const { store } = setup();
      const made = await store.create(perry, "key-hash");
      for (let index = 1; index <= PAUSED_RUN_LIMIT + 1; index++) {
        await store.savePausedRun(made.id, pausedRun(`int-${index}`, index * 10));
      }
      expect(PAUSED_RUN_LIMIT).toBe(100);
      expect(await store.countPausedRuns(made.id)).toBe(100);
      expect(await store.readPausedRun(made.id, "int-1")).toBeNull();
    });

    it("refuses a limit that is not a whole number of at least 1", () => {
      const host = memoryHost({ variables: { AGENCY_HOME: HOME }, files: {} });
      expect(() => fileConnectionStore(host, { pausedRunLimit: 0 })).toThrow(/pausedRunLimit/);
      expect(() => fileConnectionStore(host, { pausedRunLimit: 1.5 })).toThrow(/pausedRunLimit/);
    });

    it("keeps what a run that waits on caller tools needs to resume", async () => {
      const { store } = setup();
      const made = await store.create(perry, "key-hash");
      const callerTools = {
        call: "call-1",
        requests: ["int-1"],
        settled: { "int-2": { type: "approve" as const } },
        asked: 1,
      };
      await store.savePausedRun(made.id, { ...pausedRun("int-1", 10), callerTools });
      expect((await store.takePausedRun(made.id, "int-1"))?.callerTools).toEqual(callerTools);
    });

    it("removes a connection's paused chat turn, or every paused run", async () => {
      const { store } = setup();
      const made = await store.create(perry, "key-hash");
      await store.savePausedRun(made.id, pausedRun("int-1", 10));
      await store.savePausedRun(made.id, pausedRun("int-2", 20, "chat"));
      await store.removePausedRuns(made.id, "chat");
      expect(await store.readPausedRun(made.id, "int-2")).toBeNull();
      expect(await store.readPausedRun(made.id, "int-1")).not.toBeNull();
      await store.removePausedRuns(made.id);
      expect(await store.countPausedRuns(made.id)).toBe(0);
    });

    it("keeps paused runs in a folder beside the connection's file", async () => {
      const { host, store } = setup();
      const made = await store.create(perry, "key-hash");
      await store.savePausedRun(made.id, pausedRun("int-1", 10));
      const root = await host.files.root(`${HOME}/connections/${made.id}/paused`);
      const names = (await host.files.list(root, "")).map((entry) => entry.name);
      expect(names).toEqual(["10-tool-int-1.json"]);
    });

    // A run being taken is renamed to `taken-…` and then removed. A
    // process that dies between the two leaves the file, which holds a
    // checkpoint. These tests write such a file by hand.
    describe("a file left by a take that never finished", () => {
      async function setUpWithLeftover(name: (now: number) => string) {
        const clock = new FakeClock();
        const host = memoryHost({ variables: { AGENCY_HOME: HOME }, files: {}, clock });
        const store = fileConnectionStore(host);
        const made = await store.create(perry, "key-hash");
        await store.savePausedRun(made.id, pausedRun("int-1", 10));
        const root = await host.files.root(`${HOME}/connections/${made.id}/paused`);
        await host.files.writeText(root, name(clock.wallTime()), JSON.stringify(pausedRun("x", 1)));
        const names = async () => (await host.files.list(root, "")).map((entry) => entry.name);
        return { clock, store, made, names };
      }

      it("is removed with every paused run", async () => {
        const { store, made, names } = await setUpWithLeftover(
          (now) => `taken-${now}-0a1b2c3d4e5f`,
        );
        await store.removePausedRuns(made.id, "chat");
        expect(await names()).toHaveLength(2);
        await store.removePausedRuns(made.id);
        expect(await names()).toEqual([]);
      });

      it("is removed when the next run is kept, once it is a minute old", async () => {
        const { clock, store, made, names } = await setUpWithLeftover(
          (now) => `taken-${now}-0a1b2c3d4e5f`,
        );
        // Younger than a minute, it may be a take that is still reading.
        await store.savePausedRun(made.id, pausedRun("int-2", 20));
        expect(await names()).toHaveLength(3);
        clock.advance(60_001);
        await store.savePausedRun(made.id, pausedRun("int-3", 30));
        expect((await names()).sort()).toEqual([
          "10-tool-int-1.json",
          "20-tool-int-2.json",
          "30-tool-int-3.json",
        ]);
      });

      it("is removed when its name says nothing of its age", async () => {
        const { store, made, names } = await setUpWithLeftover(() => "taken-0a1b2c3d4e5f");
        await store.savePausedRun(made.id, pausedRun("int-2", 20));
        expect((await names()).sort()).toEqual(["10-tool-int-1.json", "20-tool-int-2.json"]);
      });

      it("is never counted or read as a paused run", async () => {
        const { store, made } = await setUpWithLeftover((now) => `taken-${now}-0a1b2c3d4e5f`);
        expect(await store.countPausedRuns(made.id)).toBe(1);
        expect(await store.readPausedRun(made.id, "x")).toBeNull();
      });
    });
  });
});
