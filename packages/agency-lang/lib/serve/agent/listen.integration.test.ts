// `listen`, over real HTTP on 127.0.0.1, with the list in a temporary
// agency home: the entry, the kept key, and a caller that sent the list
// key.
import * as fs from "node:fs";
import * as path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createLogger } from "../../logger.js";
import {
  callTool,
  fetchAvatar,
  openConnection,
  type AgentClientDeps,
} from "../../runtime/connections/agentClient.js";
import { safeDeleteDirectoryWithin } from "../../utils.js";
import { compileFixtures, removeFixtures, type Fixture } from "./agentTestHelpers.js";
import { listen, type Listening, type ListenOptions } from "./listen.js";
import { ServingEntrySchema, type ServingEntry } from "./servingRegistry.js";

// The chat node says who it thinks the caller is, so a test reads the
// caller's fields from the reply.
const PROGRAM = `import { Caller } from "std::connect"

public node tools(caller: Caller) {
  return []
}

public node chat(caller: Caller, message: string) {
  return "\${caller.name} verified=\${caller.verified} sameUser=\${caller.sameUser}: \${message}"
}
`;

const quiet = createLogger("error");
quiet.error = () => {};
const deps: AgentClientDeps = { fetch: globalThis.fetch, signal: new AbortController().signal };

describe("listen", () => {
  let fixture: Fixture;
  let home: string;
  let started: Listening[] = [];
  const savedHome = process.env.AGENCY_HOME;

  beforeAll(() => {
    fixture = compileFixtures("listen", { program: PROGRAM });
  });

  afterAll(() => {
    removeFixtures(fixture);
  });

  const agentsDir = () => path.join(home, "agents");

  // Every test gets its own agency home, made by its first `start`, so
  // none touches ~/.agency.
  afterEach(() => {
    for (const each of started) each.close();
    started = [];
    process.env.AGENCY_HOME = savedHome;
    expect(safeDeleteDirectoryWithin(process.cwd(), home).success).toBe(true);
  });

  async function start(options: Partial<ListenOptions> = {}): Promise<Listening> {
    if (started.length === 0) {
      home = fs.mkdtempSync(path.join(process.cwd(), ".agency-tmp-listen-"));
      process.env.AGENCY_HOME = home;
    }
    const listening = await listen(fixture.compiledPath("program"), {
      name: "bmo",
      description: "BMO, the household assistant.",
      folder: "/code/bmo",
      logger: quiet,
      ...options,
    });
    started.push(listening);
    return listening;
  }

  function entryOf(name: string): ServingEntry {
    const text = fs.readFileSync(path.join(agentsDir(), `${name}.json`), "utf8");
    return ServingEntrySchema.parse(JSON.parse(text));
  }

  const addressOf = (listening: Listening) => `http://127.0.0.1:${listening.port}`;

  async function connectAs(listening: Listening, name: string, key: string) {
    return openConnection(deps, { address: addressOf(listening), name, key, callback: "" });
  }

  it("writes an entry only its owner can read, and removes it on close", async () => {
    const bmo = await start();
    const entry = entryOf("bmo");
    expect(entry).toMatchObject({
      name: "bmo",
      description: "BMO, the household assistant.",
      folder: "/code/bmo",
      port: bmo.port,
      pid: process.pid,
    });
    expect(fs.statSync(path.join(agentsDir(), "bmo.json")).mode & 0o777).toBe(0o600);
    bmo.close();
    expect(fs.existsSync(path.join(agentsDir(), "bmo.json"))).toBe(false);
  });

  it("lets in a caller with the list key as sameUser, for every message", async () => {
    const bmo = await start();
    const opened = await connectAs(bmo, "perry", entryOf("bmo").key);
    if (!opened.success) throw new Error(opened.error);
    // The second message is the one a connection that stored the wrong
    // key hash would lose.
    const first = await callTool(deps, opened.held, "chat", { message: "one" });
    const second = await callTool(deps, opened.held, "chat", { message: "two" });
    expect(first).toEqual({
      success: true,
      value: "perry verified=false sameUser=true: one",
    });
    expect(second).toEqual({
      success: true,
      value: "perry verified=false sameUser=true: two",
    });
  });

  it("refuses a wrong key and no key", async () => {
    const bmo = await start();
    expect((await connectAs(bmo, "perry", "not-the-key")).success).toBe(false);
    expect((await connectAs(bmo, "perry", "")).success).toBe(false);
  });

  // Skipped: it fails now and then in CI, when the call after the restart
  // can't reach the agent. ADI-403 is to fix it and turn it back on.
  it.skip("keeps the key across restarts, so a saved connection still works", async () => {
    const first = await start({ keepKey: true });
    const key = entryOf("bmo").key;
    const keyFile = path.join(agentsDir(), "bmo.key");
    expect(fs.statSync(keyFile).mode & 0o777).toBe(0o600);
    const opened = await connectAs(first, "perry", key);
    if (!opened.success) throw new Error(opened.error);
    const port = first.port;
    first.close();
    expect(fs.existsSync(keyFile)).toBe(true);

    const again = await start({ keepKey: true, port });
    expect(entryOf("bmo").key).toBe(key);
    const reply = await callTool(deps, opened.held, "chat", { message: "still there?" });
    expect(reply).toEqual({
      success: true,
      value: "perry verified=false sameUser=true: still there?",
    });
    expect(again.name).toBe("bmo");
  });

  it("closes once, and a second close leaves a newer entry alone", async () => {
    const first = await start();
    first.close();
    const second = await start({ port: 0 });
    first.close();
    expect(entryOf("bmo").port).toBe(second.port);
  });

  it("makes a new key each start without keepKey", async () => {
    const first = await start();
    const key = entryOf("bmo").key;
    first.close();
    await start();
    expect(entryOf("bmo").key).not.toBe(key);
    expect(fs.existsSync(path.join(agentsDir(), "bmo.key"))).toBe(false);
  });

  it("gives a second copy the next name, and the kept key", async () => {
    await start({ keepKey: true });
    // Another process's entry: the parent process is alive, and is not
    // this one.
    const entry = entryOf("bmo");
    fs.writeFileSync(
      path.join(agentsDir(), "bmo.json"),
      JSON.stringify({ ...entry, pid: process.ppid }),
      { mode: 0o600 },
    );
    const second = await start({ keepKey: true });
    expect(second.name).toBe("bmo-2");
    expect(entryOf("bmo-2").key).toBe(entry.key);
  });

  describe("who the program says it is", () => {
    const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

    async function agentSeenBy(listening: Listening) {
      const opened = await connectAs(listening, "perry", entryOf(listening.name).key);
      if (!opened.success) throw new Error(opened.error);
      return opened;
    }

    it("tells a caller the list's name and description, with no picture", async () => {
      const { connection } = await agentSeenBy(await start());
      expect(connection.agent).toEqual({
        name: "bmo",
        description: "BMO, the household assistant.",
        avatar: null,
      });
    });

    it("tells a caller the name the list gave a second copy", async () => {
      await start();
      const entry = entryOf("bmo");
      // Another process's entry, as in the test of the next name below.
      fs.writeFileSync(
        path.join(agentsDir(), "bmo.json"),
        JSON.stringify({ ...entry, pid: process.ppid }),
        { mode: 0o600 },
      );
      const { connection } = await agentSeenBy(await start());
      expect(connection.agent?.name).toBe("bmo-2");
    });

    it("tells a caller the name and description the identity gives", async () => {
      const bmo = await start({ identity: { name: "BMO", description: "Knows your workouts." } });
      const { connection } = await agentSeenBy(bmo);
      expect(connection.agent).toEqual({
        name: "BMO",
        description: "Knows your workouts.",
        avatar: null,
      });
    });

    it("serves its picture over HTTP, and the caller's checks accept it", async () => {
      const file = path.join(fixture.dir, "bmo.png");
      fs.writeFileSync(file, PNG);
      const bmo = await start({ identity: { avatarFile: file } });
      const { connection, held } = await agentSeenBy(bmo);
      const avatar = connection.agent?.avatar;
      if (!avatar) throw new Error("no picture in the reply");
      expect(await fetchAvatar(deps, held, avatar)).toEqual({
        success: true,
        type: "image/png",
        base64: PNG.toString("base64"),
      });
    });

    it("does not start with a picture it cannot serve", async () => {
      const file = path.join(fixture.dir, "bmo.gif");
      fs.writeFileSync(file, "GIF89a and the rest");
      await expect(start({ identity: { avatarFile: file } })).rejects.toThrow(
        `listen: The picture ${file} is not a PNG or a JPEG.`,
      );
    });
  });

  it("still applies the policy's own rules before the list rule", async () => {
    const bmo = await start({
      policy: {
        "std::incomingConnection": [{ match: { name: "perry" }, action: "reject" }],
      },
    });
    const key = entryOf("bmo").key;
    expect((await connectAs(bmo, "perry", key)).success).toBe(false);
    expect((await connectAs(bmo, "finn", key)).success).toBe(true);
  });

  it("refuses the list key for a name that has a key of its own", async () => {
    // The policy lets in every caller, so only the list key's own check
    // can refuse perry.
    const bmo = await start({
      keys: { perry: "perry-key" },
      policy: { "std::incomingConnection": [{ action: "approve" }] },
    });
    const key = entryOf("bmo").key;
    expect((await connectAs(bmo, "perry", key)).success).toBe(false);
    expect((await connectAs(bmo, "finn", key)).success).toBe(true);
    expect((await connectAs(bmo, "perry", "perry-key")).success).toBe(true);
  });

  it("lets a name's own key in under a policy that approves verified callers", async () => {
    const bmo = await start({
      keys: { perry: "perry-key" },
      policy: { "std::incomingConnection": [{ match: { verified: "true" }, action: "approve" }] },
    });
    const opened = await connectAs(bmo, "perry", "perry-key");
    if (!opened.success) throw new Error(opened.error);
    const reply = await callTool(deps, opened.held, "chat", { message: "hi" });
    expect(reply).toEqual({ success: true, value: "perry verified=true sameUser=false: hi" });
  });

  it("ends a same-user connection once its name gets a key of its own", async () => {
    // The handler reads this object on every message.
    const keys: Record<string, string> = {};
    const bmo = await start({ keys });
    const opened = await connectAs(bmo, "perry", entryOf("bmo").key);
    if (!opened.success) throw new Error(opened.error);
    expect((await callTool(deps, opened.held, "chat", { message: "one" })).success).toBe(true);
    keys.perry = "perry-key";
    expect((await callTool(deps, opened.held, "chat", { message: "two" })).success).toBe(false);
  });
});
