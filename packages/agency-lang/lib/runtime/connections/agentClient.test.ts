import { describe, expect, it } from "vitest";
import {
  CALL_LIMIT_MS,
  openConnection,
  connectionStatus,
  type AgentClientDeps,
} from "./agentClient.js";
import { scripted } from "./scriptedNetwork.js";

const ADDRESS = "http://bmo.test:8700";
const CONNECTED = {
  status: 200,
  body: { agency: 1, id: "conn-0123456789ab", secret: "the-secret" },
};
const LISTED = {
  status: 200,
  body: { offered: [{ name: "greet", description: "Greet someone." }], chat: false },
};

const open = (deps: AgentClientDeps, extra: { key?: string; callback?: string } = {}) =>
  openConnection(deps, { address: ADDRESS, name: "perry", key: "", callback: "", ...extra });

describe("openConnection", () => {
  it("returns a connection without the secret, and holds the secret", async () => {
    const { deps } = scripted({ "POST /connect": CONNECTED, "GET /tools": LISTED });
    const result = await open(deps);
    if (!result.success) {
      throw new Error(result.error);
    }
    expect(result.connection).toEqual({
      address: ADDRESS,
      id: "conn-0123456789ab",
      offered: [{ name: "greet", description: "Greet someone." }],
      chat: false,
    });
    expect(JSON.stringify(result.connection)).not.toContain("the-secret");
    expect(result.held).toEqual({
      id: "conn-0123456789ab",
      address: ADDRESS,
      secret: "the-secret",
    });
  });

  it("sends the name, and leaves out an empty key and callback", async () => {
    const { deps, seen } = scripted({ "POST /connect": CONNECTED, "GET /tools": LISTED });
    await open(deps);
    expect(seen[0].body).toEqual({ name: "perry" });
  });

  it("sends a key and a callback when given", async () => {
    const { deps, seen } = scripted({ "POST /connect": CONNECTED, "GET /tools": LISTED });
    await open(deps, { key: "k", callback: "http://laptop.test:8701" });
    expect(seen[0].body).toEqual({ name: "perry", key: "k", callback: "http://laptop.test:8701" });
  });

  it("lists with the connection's id and secret in the headers", async () => {
    const { deps, seen } = scripted({ "POST /connect": CONNECTED, "GET /tools": LISTED });
    await open(deps);
    expect(seen[1].headers["X-Agency-Connection"]).toBe("conn-0123456789ab");
    expect(seen[1].headers.Authorization).toBe("Bearer the-secret");
  });

  it("refuses text that is not a web address, and sends nothing", async () => {
    const { deps, seen } = scripted({});
    const result = await openConnection(deps, {
      address: "not a url",
      name: "perry",
      key: "",
      callback: "",
    });
    expect(result).toEqual({ success: false, error: "`not a url` is not a web address." });
    expect(seen).toEqual([]);
  });

  it("refuses an address that is not http or https", async () => {
    const { deps } = scripted({});
    const result = await openConnection(deps, {
      address: "file:///etc/passwd",
      name: "perry",
      key: "",
      callback: "",
    });
    expect(result).toEqual({
      success: false,
      error: "`file:///etc/passwd` is not a web address.",
    });
  });

  it("fails when nothing answers", async () => {
    const { deps } = scripted({ "POST /connect": "unreachable" });
    expect(await open(deps)).toEqual({
      success: false,
      error: `Could not reach an agent at \`${ADDRESS}\`.`,
    });
  });

  it("fails when the reply is not from an Agency agent", async () => {
    const { deps } = scripted({ "POST /connect": { status: 200, body: { hello: "world" } } });
    expect(await open(deps)).toEqual({
      success: false,
      error: `\`${ADDRESS}\` is not an Agency agent.`,
    });
  });

  it("fails when the reply is not JSON", async () => {
    const deps: AgentClientDeps = {
      signal: new AbortController().signal,
      fetch: async () => new Response("<html>hi</html>", { status: 200 }),
    };
    expect(await open(deps)).toEqual({
      success: false,
      error: `\`${ADDRESS}\` is not an Agency agent.`,
    });
  });

  it("fails when the other agent speaks a newer version", async () => {
    const newer = { status: 200, body: { agency: 2, id: "conn-0123456789ab", secret: "s" } };
    const { deps } = scripted({ "POST /connect": newer });
    expect(await open(deps)).toEqual({
      success: false,
      error: `The agent at \`${ADDRESS}\` speaks a newer version of the agent protocol.`,
    });
  });

  it("fails when the other agent declines", async () => {
    const declined = { status: 403, body: { error: "The agent declined the connection." } };
    const { deps } = scripted({ "POST /connect": declined });
    expect(await open(deps)).toEqual({
      success: false,
      error: `The agent at \`${ADDRESS}\` declined the connection.`,
    });
  });

  it("does not call a refused Host name a declined connection", async () => {
    const forbidden = { status: 403, body: { error: "Forbidden host" } };
    const { deps } = scripted({ "POST /connect": forbidden });
    expect(await open(deps)).toEqual({
      success: false,
      error:
        `The agent at \`${ADDRESS}\` does not answer to the name \`bmo.test\`. ` +
        `Its owner can allow that name with --allowed-host.`,
    });
  });

  it("fails when the id in the reply is not a connection id", async () => {
    const odd = { status: 200, body: { agency: 1, id: "../../x", secret: "s" } };
    const { deps } = scripted({ "POST /connect": odd });
    expect(await open(deps)).toEqual({
      success: false,
      error: `\`${ADDRESS}\` is not an Agency agent.`,
    });
  });

  it("fails when the tool list is malformed", async () => {
    const { deps } = scripted({
      "POST /connect": CONNECTED,
      "GET /tools": { status: 200, body: { offered: "greet" } },
    });
    expect(await open(deps)).toEqual({
      success: false,
      error: `The agent at \`${ADDRESS}\` sent a tool list this version cannot read.`,
    });
  });

  it("says nothing answered when the tool list cannot be fetched", async () => {
    const { deps } = scripted({ "POST /connect": CONNECTED, "GET /tools": "unreachable" });
    expect(await open(deps)).toEqual({
      success: false,
      error: `Could not reach an agent at \`${ADDRESS}\`.`,
    });
  });

  // The person approved one address. A redirect would let the other agent
  // send the request, with the connection's id in its headers, to an
  // address nobody approved.
  it("tells the network never to follow a redirect", async () => {
    const { deps, seen } = scripted({ "POST /connect": CONNECTED, "GET /tools": LISTED });
    await open(deps);
    expect(seen.map((request) => request.redirect)).toEqual(["error", "error"]);
  });

  // `new URL("/connect", "http://host/bmo")` drops the `/bmo`, so the
  // address shown to whoever approves would not be where requests go.
  it("refuses an address with a path, and sends nothing", async () => {
    const { deps, seen } = scripted({});
    const result = await openConnection(deps, {
      address: "http://bmo.test:8700/bmo",
      name: "perry",
      key: "",
      callback: "",
    });
    expect(result).toEqual({
      success: false,
      error:
        "`http://bmo.test:8700/bmo` has a path. An agent's address is a host and a port, such as http://bmo.test:8700.",
    });
    expect(seen).toEqual([]);
  });

  it("accepts an address that ends in a slash", async () => {
    const { deps } = scripted({ "POST /connect": CONNECTED, "GET /tools": LISTED });
    const result = await openConnection(deps, {
      address: `${ADDRESS}/`,
      name: "perry",
      key: "",
      callback: "",
    });
    expect(result.success).toBe(true);
  });

  it("says whether the other agent offers chat", async () => {
    const withChat = { status: 200, body: { offered: [], chat: true } };
    const { deps } = scripted({ "POST /connect": CONNECTED, "GET /tools": withChat });
    const result = await open(deps);
    expect(result.success && result.connection.chat).toBe(true);
  });
});

describe("connectionStatus", () => {
  const held = { id: "conn-0123456789ab", address: ADDRESS, secret: "the-secret" };

  it("is accepted when the other agent says the connection is good", async () => {
    const { deps, seen } = scripted({
      "GET /connection": { status: 200, body: { connected: true } },
    });
    expect(await connectionStatus(deps, held)).toBe("accepted");
    expect(seen[0].headers["X-Agency-Connection"]).toBe("conn-0123456789ab");
    expect(seen[0].headers.Authorization).toBe("Bearer the-secret");
  });

  it("is refused when the other agent no longer knows the connection", async () => {
    const { deps } = scripted({ "GET /connection": { status: 401, body: { error: "no" } } });
    expect(await connectionStatus(deps, held)).toBe("refused");
  });

  it("is unreachable when nothing answers", async () => {
    const { deps } = scripted({ "GET /connection": "unreachable" });
    expect(await connectionStatus(deps, held)).toBe("unreachable");
  });

  it("is unreachable when what answers is not an agent's reply", async () => {
    const { deps } = scripted({ "GET /connection": { status: 404, body: { error: "Not found" } } });
    expect(await connectionStatus(deps, held)).toBe("unreachable");
  });
});

describe("the limit on a call", () => {
  it("is thirty minutes", () => {
    // Long enough for an agent's whole turn, or for an owner to answer.
    // The offering side keeps the reply alive that long. See the comment
    // on the constant.
    expect(CALL_LIMIT_MS).toBe(30 * 60 * 1000);
  });
});
