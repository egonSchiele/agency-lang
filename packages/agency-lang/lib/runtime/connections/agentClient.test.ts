import { describe, expect, it } from "vitest";
import { openConnection, type AgentClientDeps } from "./agentClient.js";

type Route = { status: number; body: unknown } | "unreachable";
type Seen = { url: string; method: string; headers: Record<string, string>; body: unknown };

/** A network that answers each "METHOD path" from a table, and records
 *  what it was sent. */
function scripted(routes: Record<string, Route>) {
  const seen: Seen[] = [];
  const deps: AgentClientDeps = {
    signal: new AbortController().signal,
    fetch: async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      seen.push({
        url,
        method,
        headers: (init?.headers ?? {}) as Record<string, string>,
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      });
      const route = routes[`${method} ${new URL(url).pathname}`];
      if (route === undefined || route === "unreachable") {
        throw new TypeError("fetch failed");
      }
      return new Response(JSON.stringify(route.body), { status: route.status });
    },
  };
  return { deps, seen };
}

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
    if (!result.success) throw new Error(result.error);
    expect(result.connection).toEqual({
      address: ADDRESS,
      id: "conn-0123456789ab",
      offered: [{ name: "greet", description: "Greet someone." }],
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
});
