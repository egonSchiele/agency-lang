import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Policy } from "../../runtime/policy.js";
import {
  OPEN_DOOR,
  agentOn,
  compileFixtures,
  removeFixtures,
  type Fixture,
} from "./agentTestHelpers.js";
import { createAgentHandler } from "./createAgentHandler.js";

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
    "def offered(caller: Caller): any[] {",
    '  if (caller.address == "" || caller.callback == "refuse") {',
    "    return []",
    "  }",
    '  if (caller.verified && caller.name == "perry") {',
    "    return [greet, secretNote, needsApproval, selfApproved]",
    "  }",
    '  if (caller.name == "bound") {',
    '    return [greet.partial(name: "Ada")]',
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

    it("does not verify a name that is a member of Object", async () => {
      const agent = await offering();
      const { connection } = await agent.connect("constructor", { key: "anything" });
      // An unverified caller is offered the two public tools, not perry's.
      const list = await agent.send("GET", "/tools", connection);
      expect(list.body.offered.map((each: { name: string }) => each.name)).toEqual([
        "greet",
        "noWorkouts",
      ]);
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
      expect(list.body.offered).toHaveLength(4);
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
        error: "The call needed an approval that nobody gave.",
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
        error: "The call needed an approval that nobody gave.",
      });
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

    for (const name of ["duplicates", "notAList", "namedChat"]) {
      it(`refuses ${name} and logs why`, async () => {
        const agent = await agentOn(fixture.compiledPath(name));
        const { connection } = await agent.connect("tester");
        const list = await agent.send("GET", "/tools", connection);
        expect(list.status).toBe(500);
        expect(list.body).toEqual(unreadable);
        expect(agent.logged.join("\n")).not.toBe("");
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

  it("refuses a program whose tools node is not public", async () => {
    await expect(
      createAgentHandler(fixture.compiledPath("plainTools"), { policy: OPEN_DOOR }),
    ).rejects.toThrow("This program has no public `tools` node.");
  });

  it("answers 404 for a route it does not have", async () => {
    const agent = await offering();
    expect((await agent.send("GET", "/list")).status).toBe(404);
  });
});
