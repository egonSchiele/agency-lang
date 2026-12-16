import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Policy } from "../../runtime/policy.js";
import {
  OPEN_DOOR,
  agentOn,
  compileFixtures,
  memoryStore,
  removeFixtures,
  type Fixture,
} from "./agentTestHelpers.js";
import { createAgentHandler } from "./createAgentHandler.js";
import { hashKey } from "./provesName.js";

const IMPORTS = 'import { Caller } from "std::connect"\n\n';

const GREET = [
  "def greet(name: string): string {",
  '  """',
  "  Greet someone by name.",
  '  """',
  '  return "Hello, " + name',
  "}",
  "",
].join("\n");

const OFFERING =
  IMPORTS +
  GREET +
  [
    "def secretNote(): string {",
    '  """',
    "  Return a note only a known caller may read.",
    '  """',
    '  return "the note"',
    "}",
    "",
    "def needsApproval(): string {",
    '  """',
    '  Raise an interrupt, and return "done" when it is approved.',
    '  """',
    '  raise app::confirm("proceed?")',
    '  return "done"',
    "}",
    "",
    "def selfApproved(): string {",
    '  """',
    "  Raise an interrupt that this function's own handler approves.",
    '  """',
    "  handle {",
    '    raise app::confirm("proceed?")',
    "  } with approve",
    '  return "done"',
    "}",
    "",
    "def noWorkouts(): Result<string> {",
    '  """',
    "  Always fail, the way a tool with nothing to return does.",
    '  """',
    '  return failure("no workouts")',
    "}",
    "",
    "def crash(): string {",
    '  """',
    "  Throw, the way a tool with a bug does.",
    '  """',
    "  const nothing: any = null",
    "  return nothing.secretField.more",
    "}",
    "",
    "def whichConnection(connection: string): string {",
    '  """',
    "  Return the id of the connection this tool was offered on.",
    '  """',
    "  return connection",
    "}",
    "",
    "def offered(caller: Caller): any[] {",
    '  if (caller.address == "" || caller.callback == "refuse") {',
    "    return []",
    "  }",
    '  if (caller.verified && caller.name == "perry") {',
    "    return [greet, secretNote, needsApproval, selfApproved, crash]",
    "  }",
    '  if (caller.name == "bound") {',
    '    return [greet.partial(name: "Ada")]',
    "  }",
    '  if (caller.name == "ids") {',
    "    return [whichConnection.partial(connection: caller.connection)]",
    "  }",
    "  return [greet, noWorkouts]",
    "}",
    "",
    "public node tools(caller: Caller) {",
    "  return offered(caller)",
    "}",
    "",
  ].join("\n");

const toolsReturning = (expression: string, extra = "") =>
  IMPORTS + GREET + extra + `public node tools(caller: Caller) {\n  return ${expression}\n}\n`;

const SOURCES: Record<string, string> = {
  offering: OFFERING,
  duplicates: toolsReturning("[greet, greet]"),
  notAList: toolsReturning('"greet"'),
  namedChat: toolsReturning(
    "[chat]",
    'def chat(message: string): string {\n  """\n  Not allowed as a tool name.\n  """\n  return message\n}\n\n',
  ),
  pausingTools:
    IMPORTS +
    GREET +
    'public node tools(caller: Caller) {\n  raise app::confirm("list?")\n  return [greet]\n}\n',
  plainTools: GREET + "node tools() {\n  return [greet]\n}\n",
};

const KEYS = { perry: "perry-key" };
const withRule = (effect: string, action: "approve" | "reject"): Policy => ({
  ...OPEN_DOOR,
  [effect]: [{ action }],
});

describe("the agent handler", () => {
  let fixture: Fixture;

  beforeAll(() => {
    fixture = compileFixtures("agent-handler", SOURCES);
  });

  afterAll(() => {
    removeFixtures(fixture);
  });

  const offering = (options: Parameters<typeof agentOn>[1] = {}) =>
    agentOn(fixture.compiledPath("offering"), { keys: KEYS, ...options });

  describe("Connect", () => {
    it("returns the protocol version, an id, and a secret", async () => {
      const agent = await offering();
      const reply = await agent.connect("tester");
      expect(reply.status).toBe(200);
      expect(reply.body.agency).toBe(1);
      expect(reply.body.id).toMatch(/^conn-[0-9a-f]{12}$/);
      expect(reply.body.secret).toMatch(/^[0-9a-f]{32}$/);
    });

    it("is refused when a rule rejects the caller's name", async () => {
      const policy: Policy = {
        "std::incomingConnection": [
          { match: { name: "mallory" }, action: "reject" },
          { action: "approve" },
        ],
      };
      const agent = await offering({ policy });
      const refused = await agent.connect("mallory");
      expect(refused.status).toBe(403);
      expect(refused.body).toEqual({ error: "The agent declined the connection." });
      expect((await agent.connect("tester")).status).toBe(200);
    });

    it("is refused when no rule covers an incoming connection", async () => {
      const agent = await offering({ policy: {} });
      expect((await agent.connect("tester")).status).toBe(403);
    });

    it("is approved for anyone by a wildcard approve rule", async () => {
      const agent = await offering({ policy: { "*": [{ action: "approve" }] } });
      expect((await agent.connect("anyone")).status).toBe(200);
    });

    it("verifies a caller whose key hash it holds, and no other key", async () => {
      const agent = await offering({ keys: {}, keyHashes: { perry: hashKey("perry-key") } });
      const right = await agent.connect("perry", { key: "perry-key" });
      const wrong = await agent.connect("perry", { key: "another-key" });
      const tools = async (reply: typeof right) =>
        (await agent.send("GET", "/tools", reply.connection)).body.offered.length;
      // `offering` gives a verified perry five tools, and anyone else two.
      expect(await tools(right)).toBe(5);
      expect(await tools(wrong)).toBe(2);
    });

    it("refuses to be made with a key where a key hash belongs", async () => {
      await expect(offering({ keys: {}, keyHashes: { perry: "perry-key" } })).rejects.toThrow(
        "the key hash for perry is not a hash",
      );
    });

    it("refuses to be made with a key and a key hash for one name", async () => {
      await expect(
        offering({ keys: KEYS, keyHashes: { perry: hashKey("perry-key") } }),
      ).rejects.toThrow("perry has both a key and a key hash");
    });

    it("does not verify a name whose key is empty", async () => {
      const agent = await offering({ keys: { perry: "" } });
      const { connection } = await agent.connect("perry", { key: "" });
      const list = await agent.send("GET", "/tools", connection);
      expect(list.body.offered).toHaveLength(2);
    });

    it("refuses a body that is not a connect request", async () => {
      const agent = await offering();
      const reply = await agent.send("POST", "/connect", undefined, { nome: "x" });
      expect(reply.status).toBe(400);
    });
  });

  describe("List and Describe", () => {
    it("lists the tools offered to an unverified caller", async () => {
      const agent = await offering();
      const { connection } = await agent.connect("tester");
      const list = await agent.send("GET", "/tools", connection);
      expect(list.status).toBe(200);
      expect(list.body).toEqual({
        offered: [
          { name: "greet", description: "Greet someone by name." },
          {
            name: "noWorkouts",
            description: "Always fail, the way a tool with nothing to return does.",
          },
        ],
        chat: false,
      });
    });

    it("lists more tools for a caller that proved its name", async () => {
      const agent = await offering();
      const { connection } = await agent.connect("perry", { key: "perry-key" });
      const list = await agent.send("GET", "/tools", connection);
      expect(list.body.offered).toHaveLength(5);
    });

    it("describes a tool with a bound argument without that argument", async () => {
      const agent = await offering();
      const { connection } = await agent.connect("bound");
      const described = await agent.send("GET", "/tools/greet", connection);
      expect(described.body.params).toEqual([]);
      expect(described.body.inputSchema.properties).toEqual({});
    });

    it("answers 404 for a tool name that is not valid percent-encoding", async () => {
      const agent = await offering();
      const { connection } = await agent.connect("tester");
      const described = await agent.send("GET", "/tools/%E0%A4%A", connection);
      expect(described.status).toBe(404);
    });

    it("does not verify a known name sent with the wrong key", async () => {
      const agent = await offering();
      const { connection } = await agent.connect("perry", { key: "wrong" });
      const list = await agent.send("GET", "/tools", connection);
      expect(list.body.offered).toHaveLength(2);
    });

    it("passes the callback to the tools node", async () => {
      const agent = await offering();
      const { connection } = await agent.connect("tester", { callback: "refuse" });
      const list = await agent.send("GET", "/tools", connection);
      expect(list.body.offered).toEqual([]);
    });

    it("describes one tool with its parameter schema", async () => {
      const agent = await offering();
      const { connection } = await agent.connect("tester");
      const described = await agent.send("GET", "/tools/greet", connection);
      expect(described.status).toBe(200);
      expect(described.body.name).toBe("greet");
      expect(described.body.inputSchema.properties.name).toBeDefined();
      expect(described.body.params).toEqual([{ name: "name", hasDefault: false, variadic: false }]);
    });

    it("does not describe a tool this caller is not offered", async () => {
      const agent = await offering();
      const { connection } = await agent.connect("tester");
      const described = await agent.send("GET", "/tools/secretNote", connection);
      expect(described.status).toBe(404);
      expect(described.body).toEqual({
        error: "This agent does not offer a tool named secretNote.",
      });
    });

    it("gives one answer for no connection, a wrong secret, and an unknown id", async () => {
      const agent = await offering();
      const { connection } = await agent.connect("tester");
      const none = await agent.send("GET", "/tools");
      const wrong = await agent.send("GET", "/tools", {
        id: connection!.id,
        secret: "0".repeat(32),
      });
      const unknown = await agent.send("GET", "/tools", {
        id: "conn-000000000000",
        secret: connection!.secret,
      });
      expect(none.status).toBe(401);
      expect(wrong).toEqual(none);
      expect(unknown).toEqual(none);
    });
  });

  describe("Call", () => {
    it("runs a tool and returns its value", async () => {
      const agent = await offering();
      const { connection } = await agent.connect("tester");
      const reply = await agent.send("POST", "/call/greet", connection, { args: { name: "Ada" } });
      expect(reply.status).toBe(200);
      expect(reply.body).toEqual({ success: true, value: "Hello, Ada" });
    });

    it("refuses a function the program has but did not offer this caller", async () => {
      const agent = await offering();
      const { connection } = await agent.connect("tester");
      const reply = await agent.send("POST", "/call/secretNote", connection, { args: {} });
      expect(reply.status).toBe(404);
      expect(reply.body).toEqual({ error: "This agent does not offer a tool named secretNote." });
    });

    it("sends a tool's own failure message", async () => {
      const agent = await offering();
      const { connection } = await agent.connect("tester");
      const reply = await agent.send("POST", "/call/noWorkouts", connection, { args: {} });
      expect(reply.body).toEqual({ success: false, error: "no workouts" });
    });

    it("keeps an argument the program bound", async () => {
      const agent = await offering();
      const { connection } = await agent.connect("bound");
      const reply = await agent.send("POST", "/call/greet", connection, { args: {} });
      expect(reply.body).toEqual({ success: true, value: "Hello, Ada" });
    });

    it("runs a tool whose interrupt a policy rule approves", async () => {
      const agent = await offering({ policy: withRule("app::confirm", "approve") });
      const { connection } = await agent.connect("perry", { key: "perry-key" });
      const reply = await agent.send("POST", "/call/needsApproval", connection, { args: {} });
      expect(reply.body).toEqual({ success: true, value: "done" });
    });

    it("refuses a tool whose interrupt nobody answered, without naming it", async () => {
      const agent = await offering();
      const { connection } = await agent.connect("perry", { key: "perry-key" });
      const reply = await agent.send("POST", "/call/needsApproval", connection, { args: {} });
      expect(reply.body).toEqual({
        success: false,
        error: "The call was not approved.",
      });
      const text = JSON.stringify(reply);
      expect(text).not.toContain("checkpoint");
      expect(text).not.toContain("app::confirm");
    });

    it("gives the same reply when a policy rule rejects", async () => {
      const agent = await offering({ policy: withRule("app::confirm", "reject") });
      const { connection } = await agent.connect("perry", { key: "perry-key" });
      const reply = await agent.send("POST", "/call/needsApproval", connection, { args: {} });
      expect(reply.body).toEqual({
        success: false,
        error: "The call was not approved.",
      });
      // The rule rejected it. The run did not get as far as having nobody
      // to ask.
      expect(agent.logged.join("\n")).not.toContain("cannot pause to ask");
    });

    // Pinned on purpose. The runtime turns an exception in a tool's body
    // into a failure that looks like one the tool returned, so its message
    // reaches the caller. The dev doc says so under "What a caller is
    // sent". A change here should be a decision.
    it("sends the message of an exception a tool threw, as it sends any failure", async () => {
      const agent = await offering();
      const { connection } = await agent.connect("perry", { key: "perry-key" });
      const reply = await agent.send("POST", "/call/crash", connection, { args: {} });
      expect(reply.body.success).toBe(false);
      expect(reply.body.error).toContain("secretField");
    });

    it("refuses an argument of the wrong type, and says which", async () => {
      const agent = await offering();
      const { connection } = await agent.connect("tester");
      const reply = await agent.send("POST", "/call/greet", connection, {
        args: { name: { a: 1 } },
      });
      expect(reply.status).toBe(400);
      expect(reply.body.error).toContain("name");
    });

    it("refuses a call with a missing argument, and says which", async () => {
      const agent = await offering();
      const { connection } = await agent.connect("tester");
      const reply = await agent.send("POST", "/call/greet", connection, { args: {} });
      expect(reply.status).toBe(400);
      expect(reply.body.error).toContain("name");
    });

    it("refuses an argument the program already bound", async () => {
      const agent = await offering();
      const { connection } = await agent.connect("bound");
      const reply = await agent.send("POST", "/call/greet", connection, {
        args: { name: "Mallory" },
      });
      expect(reply.status).toBe(400);
    });

    it("gives the tools node the id of the connection the request came on", async () => {
      const agent = await offering();
      const first = await agent.connect("ids");
      const second = await agent.connect("ids");
      const idSeenOn = async (reply: typeof first) =>
        (await agent.send("POST", "/call/whichConnection", reply.connection, { args: {} })).body;
      expect(first.body.id).not.toBe(second.body.id);
      expect(await idSeenOn(first)).toEqual({ success: true, value: first.body.id });
      expect(await idSeenOn(second)).toEqual({ success: true, value: second.body.id });
    });

    it("refuses a connection id the caller sends in place of its own", async () => {
      const agent = await offering();
      const mine = await agent.connect("ids");
      const theirs = await agent.connect("ids");
      const reply = await agent.send("POST", "/call/whichConnection", mine.connection, {
        args: { connection: theirs.body.id },
      });
      expect(reply.status).toBe(400);
    });

    it("does not overrule an approval from the program's own handler", async () => {
      const agent = await offering();
      const { connection } = await agent.connect("perry", { key: "perry-key" });
      const reply = await agent.send("POST", "/call/selfApproved", connection, { args: {} });
      expect(reply.body).toEqual({ success: true, value: "done" });
    });

    it("refuses a body that is not a call request", async () => {
      const agent = await offering();
      const { connection } = await agent.connect("tester");
      const reply = await agent.send("POST", "/call/greet", connection, { name: "Ada" });
      expect(reply.status).toBe(400);
    });
  });

  describe("a tool list the handler cannot use", () => {
    const unreadable = { error: "This agent's tool list could not be read." };

    const refused = [
      { name: "duplicates", why: 'two functions named "greet"' },
      { name: "notAList", why: "did not return a list" },
      { name: "namedChat", why: 'a function named "chat"' },
    ];
    for (const { name, why } of refused) {
      it(`refuses ${name} and logs why`, async () => {
        const agent = await agentOn(fixture.compiledPath(name));
        const { connection } = await agent.connect("tester");
        const list = await agent.send("GET", "/tools", connection);
        expect(list.status).toBe(500);
        expect(list.body).toEqual(unreadable);
        expect(agent.logged.join("\n")).toContain(why);
      });
    }

    it("refuses a tools node that pauses, and sends no checkpoint", async () => {
      const agent = await agentOn(fixture.compiledPath("pausingTools"));
      const { connection } = await agent.connect("tester");
      const list = await agent.send("GET", "/tools", connection);
      expect(list.status).toBe(500);
      expect(list.body).toEqual(unreadable);
      const text = JSON.stringify(list);
      expect(text).not.toContain("checkpoint");
      expect(text).not.toContain("app::confirm");
      expect(agent.logged.join("\n")).toContain("app::confirm");
    });
  });

  describe("Check", () => {
    it("says a connection is good without running the tools node", async () => {
      // This program's `tools` node cannot finish, so List fails. Check
      // answers from the connection alone.
      const agent = await agentOn(fixture.compiledPath("pausingTools"));
      const { connection } = await agent.connect("tester");
      expect((await agent.send("GET", "/tools", connection)).status).toBe(500);
      const check = await agent.send("GET", "/connection", connection);
      expect(check.status).toBe(200);
      expect(check.body).toEqual({ connected: true });
    });

    it("refuses a request with no connection, and one with a wrong secret", async () => {
      const agent = await offering();
      const { connection } = await agent.connect("tester");
      expect((await agent.send("GET", "/connection", undefined)).status).toBe(401);
      const wrong = { id: connection!.id, secret: "0".repeat(32) };
      expect((await agent.send("GET", "/connection", wrong)).status).toBe(401);
    });

    it("refuses a connection whose key was removed", async () => {
      const store = memoryStore();
      const before = await offering({ store });
      const { connection } = await before.connect("perry", { key: "perry-key" });
      expect((await before.send("GET", "/connection", connection)).status).toBe(200);

      const after = await offering({ store, keys: {} });
      expect((await after.send("GET", "/connection", connection)).status).toBe(401);
    });
  });

  describe("a connection made before the server's settings changed", () => {
    it("is refused once the caller's key is removed", async () => {
      const store = memoryStore();
      const before = await offering({ store });
      const { connection } = await before.connect("perry", { key: "perry-key" });
      expect((await before.send("GET", "/tools", connection)).status).toBe(200);

      const after = await offering({ store, keys: {} });
      expect((await after.send("GET", "/tools", connection)).status).toBe(401);
    });

    it("is refused once the caller's key is changed", async () => {
      const store = memoryStore();
      const before = await offering({ store });
      const { connection } = await before.connect("perry", { key: "perry-key" });

      const after = await offering({ store, keys: { perry: "a-new-key" } });
      expect((await after.send("GET", "/tools", connection)).status).toBe(401);
    });

    it("is refused once the caller's key hash is removed while the handler runs", async () => {
      const keyHashes: Record<string, string> = { perry: hashKey("perry-key") };
      const agent = await offering({ keys: {}, keyHashes });
      const { connection } = await agent.connect("perry", { key: "perry-key" });
      expect((await agent.send("GET", "/tools", connection)).status).toBe(200);

      // The host's own object, changed in place: no new handler is made.
      delete keyHashes.perry;
      expect((await agent.send("GET", "/tools", connection)).status).toBe(401);
    });

    it("keeps working when a key is replaced by that key's hash", async () => {
      const store = memoryStore();
      const before = await offering({ store });
      const { connection } = await before.connect("perry", { key: "perry-key" });

      const after = await offering({
        store,
        keys: {},
        keyHashes: { perry: hashKey("perry-key") },
      });
      expect((await after.send("GET", "/tools", connection)).status).toBe(200);
    });

    it("is refused once the policy no longer approves the caller", async () => {
      const store = memoryStore();
      const before = await offering({ store });
      const { connection } = await before.connect("tester");

      const after = await offering({ store, policy: {} });
      expect((await after.send("GET", "/tools", connection)).status).toBe(401);
    });

    it("still works for an unverified caller when the keys change", async () => {
      const store = memoryStore();
      const before = await offering({ store });
      const { connection } = await before.connect("tester");

      const after = await offering({ store, keys: {} });
      expect((await after.send("GET", "/tools", connection)).status).toBe(200);
    });
  });

  it("refuses a program whose tools node is not public", async () => {
    await expect(
      createAgentHandler(fixture.compiledPath("plainTools"), { policy: OPEN_DOOR }),
    ).rejects.toThrow("This program has no public `tools` node.");
  });

  describe("who the agent is", () => {
    // The first bytes of every PNG, and a few more.
    const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

    function pictureFile(): string {
      const file = path.join(fixture.dir, "bmo.png");
      fs.writeFileSync(file, PNG);
      return file;
    }

    it("is left out of Connect's reply when the handler was given no identity", async () => {
      const agent = await offering();
      const reply = await agent.connect("tester");
      expect(Object.keys(reply.body).sort()).toEqual(["agency", "id", "secret"]);
    });

    it("is in Connect's reply when the handler was given one", async () => {
      const agent = await offering({ identity: { name: "BMO", description: "Knows workouts." } });
      const reply = await agent.connect("tester");
      expect(reply.body.agent).toEqual({
        name: "BMO",
        description: "Knows workouts.",
        avatar: null,
      });
    });

    it("says what the picture is, and answers GET /avatar with its bytes", async () => {
      const agent = await offering({ identity: { name: "BMO", avatarFile: pictureFile() } });
      const { body, connection } = await agent.connect("tester");
      expect(body.agent.avatar).toEqual({
        type: "image/png",
        bytes: PNG.length,
        hash: createHash("sha256").update(PNG).digest("hex"),
      });
      const reply = await agent.handler({
        method: "GET",
        path: "/avatar",
        body: undefined,
        connection,
        address: "10.0.0.2",
        signal: new AbortController().signal,
      });
      expect(reply.status).toBe(200);
      expect(reply.bytes?.type).toBe("image/png");
      expect(Buffer.from(reply.bytes?.data ?? []).equals(PNG)).toBe(true);
    });

    it("answers GET /avatar with a 404 when the agent has no picture", async () => {
      const named = await offering({ identity: { name: "BMO" } });
      const { connection } = await named.connect("tester");
      expect((await named.send("GET", "/avatar", connection)).status).toBe(404);

      const unnamed = await offering();
      const other = await unnamed.connect("tester");
      expect((await unnamed.send("GET", "/avatar", other.connection)).status).toBe(404);
    });

    it("answers GET /avatar with a 401 for a request with no connection", async () => {
      const agent = await offering({ identity: { name: "BMO", avatarFile: pictureFile() } });
      expect((await agent.send("GET", "/avatar")).status).toBe(401);
      const wrong = { id: "conn-0123456789ab", secret: "nope" };
      expect((await agent.send("GET", "/avatar", wrong)).status).toBe(401);
    });

    it("refuses to start with a picture that is not a PNG or a JPEG", async () => {
      const file = path.join(fixture.dir, "bmo.gif");
      fs.writeFileSync(file, "GIF89a and the rest");
      await expect(offering({ identity: { avatarFile: file } })).rejects.toThrow(
        `createAgentHandler: The picture ${file} is not a PNG or a JPEG.`,
      );
    });
  });

  describe("telling the listener that a run has started", () => {
    /** Sends one request and says whether the handler reported a run. */
    async function started(route: string, body: unknown, withConnection = true) {
      const agent = await offering();
      const { connection } = await agent.connect("tester");
      let reported = 0;
      const reply = await agent.handler({
        method: "POST",
        path: route,
        body,
        connection: withConnection ? connection : undefined,
        address: "10.0.0.2",
        signal: new AbortController().signal,
        onRunStarted: () => {
          reported += 1;
        },
      });
      return { reported, status: reply.status };
    }

    it("reports a tool call once", async () => {
      expect(await started("/call/greet", { args: { name: "Ada" } })).toEqual({
        reported: 1,
        status: 200,
      });
    });

    const refused = [
      { what: "no connection", route: "/call/greet", body: { args: {} }, connected: false },
      { what: "a tool that is not offered", route: "/call/nope", body: { args: {} } },
      { what: "arguments the tool does not take", route: "/call/greet", body: { args: { x: 1 } } },
    ];

    it.each(refused)("reports nothing for $what", async ({ route, body, connected }) => {
      const result = await started(route, body, connected ?? true);
      expect(result.reported).toBe(0);
      expect(result.status).not.toBe(200);
    });
  });

  it("answers 404 for a route it does not have", async () => {
    const agent = await offering();
    expect((await agent.send("GET", "/list")).status).toBe(404);
  });
});
