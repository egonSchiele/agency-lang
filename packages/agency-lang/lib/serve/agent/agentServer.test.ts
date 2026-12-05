import http from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import type { Logger } from "../../logger.js";
import { openConnection } from "../../runtime/connections/agentClient.js";
import { agentAllowedHosts, startAgentServer } from "./agentServer.js";

const quiet: Logger = { debug() {}, info() {}, warn() {}, error() {} };

/** GET /tools with a chosen Host header, and the reply's status. */
function statusFor(port: number, hostHeader: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const request = http.request(
      { host: "127.0.0.1", port, path: "/tools", method: "GET", headers: { Host: hostHeader } },
      (response) => {
        response.resume();
        resolve(response.statusCode ?? 0);
      },
    );
    request.on("error", reject);
    request.end();
  });
}

describe("agentAllowedHosts", () => {
  it("allows the loopback names for a loopback address", () => {
    expect(agentAllowedHosts("127.0.0.1", [])).toEqual(["localhost", "127.0.0.1", "[::1]"]);
  });

  it("allows the bound address, and no other, for a non-loopback address", () => {
    expect(agentAllowedHosts("100.101.102.103", [])).toEqual(["100.101.102.103"]);
  });

  it("adds the names the owner gave", () => {
    expect(agentAllowedHosts("100.101.102.103", ["bmo.my-tailnet.ts.net"])).toEqual([
      "100.101.102.103",
      "bmo.my-tailnet.ts.net",
    ]);
  });

  it("writes a bound IPv6 address the way a Host header does", () => {
    expect(agentAllowedHosts("fd7a::1", [])).toEqual(["[fd7a::1]"]);
  });

  it("allows only the given names when listening on every address", () => {
    expect(agentAllowedHosts("0.0.0.0", ["bmo.test"])).toEqual(["bmo.test"]);
    expect(agentAllowedHosts("::", ["bmo.test"])).toEqual(["bmo.test"]);
  });

  it("refuses to listen on every address with no name given", () => {
    expect(() => agentAllowedHosts("0.0.0.0", [])).toThrow("--allowed-host");
  });
});

// A web page that someone on the network opens can point its own domain at
// this server's address. Its requests then carry the page's domain as the
// Host header, and a caller that was given this agent's address carries
// that address. The Host check tells the two apart. Without it, the page
// could connect and read the reply, which carries the connection's secret.
describe("the agent server's Host check on a non-loopback address", () => {
  let server: http.Server | undefined;

  afterEach(() => {
    server?.close();
    server = undefined;
  });

  async function listen(allowedHosts: string[]): Promise<number> {
    server = startAgentServer({
      handler: async () => ({ status: 200, body: { reached: true } }),
      port: 0,
      host: "0.0.0.0",
      allowedHosts,
      logger: quiet,
    });
    await new Promise((ready) => server!.once("listening", ready));
    return (server.address() as { port: number }).port;
  }

  it("lets through a request that names an allowed host", async () => {
    const port = await listen(["bmo.test"]);
    expect(await statusFor(port, `bmo.test:${port}`)).toBe(200);
  });

  it("refuses a request that names any other host", async () => {
    const port = await listen(["bmo.test"]);
    expect(await statusFor(port, `evil.example:${port}`)).toBe(403);
  });

  it("tells a caller that used a name it does not allow, not that it declined", async () => {
    const port = await listen(["bmo.test"]);
    const address = `http://127.0.0.1:${port}`;
    const deps = { fetch: globalThis.fetch, signal: new AbortController().signal };
    const result = await openConnection(deps, { address, name: "perry", key: "", callback: "" });
    expect(result).toEqual({
      success: false,
      error:
        `The agent at \`${address}\` does not answer to the name \`127.0.0.1\`. ` +
        `Its owner can allow that name with --allowed-host.`,
    });
  });
});
