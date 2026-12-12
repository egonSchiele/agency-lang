import http from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import type { Logger } from "../../logger.js";
import {
  callTool,
  openCall,
  openConnection,
  type AgentClientDeps,
} from "../../runtime/connections/agentClient.js";
import type { HeldConnection } from "../../runtime/connections/heldConnections.js";
import { STREAM_CONTENT_TYPE } from "../../runtime/connections/messages.js";
import type { AgentHandler } from "./agentHandler.js";
import { agentAllowedHosts, startListener } from "./agentServer.js";

const quiet: Logger = { debug() {}, info() {}, warn() {}, error() {} };

/** GET /tools with a chosen Host header: the reply's status and body. */
function replyFor(port: number, hostHeader: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const request = http.request(
      { host: "127.0.0.1", port, path: "/tools", method: "GET", headers: { Host: hostHeader } },
      (response) => {
        let body = "";
        response.on("data", (chunk) => (body += chunk));
        response.on("end", () => resolve({ status: response.statusCode ?? 0, body }));
      },
    );
    request.on("error", reject);
    request.end();
  });
}

async function statusFor(port: number, hostHeader: string): Promise<number> {
  return (await replyFor(port, hostHeader)).status;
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

// Node's fetch gives up on a reply whose headers, or whose next piece of
// body, take 300 seconds. A tool that waits for its owner, or an agent that
// thinks for ten minutes, takes longer. So once a run has started, the
// server sends its headers and a space at a steady beat until the reply is
// ready. A space before JSON is still JSON.
describe("a reply that takes a long time", () => {
  let server: http.Server | undefined;

  afterEach(() => {
    server?.close();
    server = undefined;
  });

  const BEAT_MS = 15;
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  async function listen(handler: AgentHandler): Promise<string> {
    server = startListener({ handler, port: 0, logger: quiet, keepAliveMs: BEAT_MS });
    await new Promise((ready) => server!.once("listening", ready));
    return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  }

  const post = (address: string) => fetch(`${address}/call/slow`, { method: "POST", body: "{}" });

  it("is kept alive with spaces once its run has started, and still parses", async () => {
    const address = await listen(async (request) => {
      request.onRunStarted?.();
      await wait(BEAT_MS * 5);
      return { status: 200, body: { success: true, value: "done" } };
    });
    const response = await post(address);
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).toMatch(/^ {2,}\{/);
    expect(JSON.parse(text)).toEqual({ success: true, value: "done" });
  });

  it("is sent as it is when it is ready before the first beat", async () => {
    const address = await listen(async (request) => {
      request.onRunStarted?.();
      return { status: 200, body: { success: true, value: "quick" } };
    });
    const text = await (await post(address)).text();
    expect(text.startsWith("{")).toBe(true);
  });

  it("keeps its own status when no run started, however long it took", async () => {
    const address = await listen(async () => {
      await wait(BEAT_MS * 5);
      return { status: 404, body: { error: "Not found" } };
    });
    const response = await post(address);
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "Not found" });
  });

  it("becomes a failure when the handler throws after the headers have gone", async () => {
    const address = await listen(async (request) => {
      request.onRunStarted?.();
      await wait(BEAT_MS * 5);
      throw new Error("the disk is full");
    });
    const response = await post(address);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toEqual({ success: false, error: "The agent could not answer." });
  });

  it("becomes a failure when the reply has another status after the headers have gone", async () => {
    const address = await listen(async (request) => {
      request.onRunStarted?.();
      await wait(BEAT_MS * 5);
      return { status: 500, body: { error: "secret detail" } };
    });
    const response = await post(address);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      success: false,
      error: "The agent could not answer.",
    });
  });
});

// A call has no limit on its total time. The caller fails it only when its
// reply goes silent for the silence limit, which the beat above prevents.
describe("the caller's silence limit, against a real listener", () => {
  let server: http.Server | undefined;

  afterEach(() => {
    // A silent server holds its connection open, so it is cut here.
    server?.closeAllConnections();
    server?.close();
    server = undefined;
  });

  const BEAT_MS = 15;
  // Wide, so a busy machine that stalls the event loop for a moment does
  // not miss a beat by the limit's measure.
  const SILENCE_MS = 500;
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const deps: AgentClientDeps = {
    fetch: globalThis.fetch,
    signal: new AbortController().signal,
    silenceLimitMs: SILENCE_MS,
  };

  async function listening(made: http.Server): Promise<HeldConnection> {
    server = made;
    await new Promise((ready) => made.once("listening", ready));
    const address = `http://127.0.0.1:${(made.address() as { port: number }).port}`;
    return { id: "conn-0123456789ab", address, secret: "s" };
  }

  /** A server that sends its headers and one space, and then nothing,
   *  while it keeps the connection open: an agent that stopped. */
  function silentServer(contentType: string): http.Server {
    const made = http.createServer((_request, response) => {
      response.writeHead(200, { "Content-Type": contentType });
      response.write(" ");
    });
    return made.listen(0, "127.0.0.1");
  }

  /** A server that sends its headers and one space, and then drops the
   *  connection: an agent whose process was killed partway. */
  function droppingServer(): http.Server {
    const made = http.createServer((_request, response) => {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.write(" ", () => response.socket?.destroy());
    });
    return made.listen(0, "127.0.0.1");
  }

  it("answers a call that works for several silence limits while the beat runs", async () => {
    const held = await listening(
      startListener({
        port: 0,
        logger: quiet,
        keepAliveMs: BEAT_MS,
        handler: async (request) => {
          request.onRunStarted?.();
          await wait(SILENCE_MS * 3);
          return { status: 200, body: { success: true, value: "done" } };
        },
      }),
    );
    expect(await callTool(deps, held, "slow", {})).toEqual({ success: true, value: "done" });
  });

  it("fails a call whose reply goes silent", async () => {
    const held = await listening(silentServer("application/json"));
    expect(await callTool(deps, held, "slow", {})).toEqual({
      success: false,
      error: `The agent at \`${held.address}\` stopped answering.`,
    });
  });

  // Its headers arrived, so the agent was reached: saying it could not be
  // would send a model looking for a wrong address.
  it("says a call stopped partway when its connection drops after the headers", async () => {
    const held = await listening(droppingServer());
    expect(await callTool(deps, held, "slow", {})).toEqual({
      success: false,
      error: `The agent at \`${held.address}\` stopped before its reply was whole.`,
    });
  });

  it("fails a call over `parent` whose stream goes silent", async () => {
    const held = await listening(silentServer(STREAM_CONTENT_TYPE));
    const call = await openCall(deps, held, { tool: "slow", args: {} });
    if ("success" in call) {
      throw new Error(call.error);
    }
    for await (const _line of call.lines) {
      // A space is no line, so there is nothing to read.
    }
    expect(await call.end).toEqual({
      success: false,
      error: `The agent at \`${held.address}\` stopped answering.`,
    });
  });
});

// A run whose caller is its parent answers with a stream: one JSON value
// on each line. The handler writes lines as the run works, and its reply
// is the last one.
describe("a reply that is a stream of lines", () => {
  let server: http.Server | undefined;

  afterEach(() => {
    server?.close();
    server = undefined;
  });

  const BEAT_MS = 15;
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const result = { type: "result", reply: { success: true, value: "done" } };
  const failed = {
    type: "result",
    reply: { success: false, error: "The agent could not answer." },
  };

  async function listen(handler: AgentHandler): Promise<string> {
    server = startListener({ handler, port: 0, logger: quiet, keepAliveMs: BEAT_MS });
    await new Promise((ready) => server!.once("listening", ready));
    return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  }

  const post = (address: string, headers: Record<string, string> = {}) =>
    fetch(`${address}/call/slow`, { method: "POST", body: "{}", headers });

  /** The lines of a reply, without the ones that are only white space. */
  const linesOf = (text: string) =>
    text
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line));

  it("is each line the handler wrote, and then its reply", async () => {
    const address = await listen(async (request) => {
      request.onRunStarted?.("stream");
      request.writeLine?.({ type: "callback", name: "onToolCallStart", data: {} });
      request.writeLine?.({ type: "invocationUsageIncomplete" });
      return { status: 200, body: result, stream: true };
    });
    const response = await post(address);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/x-ndjson");
    expect(await response.text()).toBe(
      '{"type":"callback","name":"onToolCallStart","data":{}}\n' +
        '{"type":"invocationUsageIncomplete"}\n' +
        '{"type":"result","reply":{"success":true,"value":"done"}}\n',
    );
  });

  it("has the stream's type when its only line is the last one", async () => {
    const address = await listen(async (request) => {
      request.onRunStarted?.("stream");
      return { status: 200, body: result, stream: true };
    });
    const response = await post(address);
    expect(response.headers.get("content-type")).toBe("application/x-ndjson");
    expect(linesOf(await response.text())).toEqual([result]);
  });

  it("is kept alive with spaces, which a reader skips", async () => {
    const address = await listen(async (request) => {
      request.onRunStarted?.("stream");
      await wait(BEAT_MS * 5);
      request.writeLine?.({ type: "invocationUsageIncomplete" });
      await wait(BEAT_MS * 5);
      return { status: 200, body: result, stream: true };
    });
    const response = await post(address);
    expect(response.headers.get("content-type")).toBe("application/x-ndjson");
    const text = await response.text();
    expect(text).toMatch(/^ {2,}\{/);
    expect(linesOf(text)).toEqual([{ type: "invocationUsageIncomplete" }, result]);
  });

  it("ends with a failure when the handler throws after a line was written", async () => {
    const address = await listen(async (request) => {
      request.onRunStarted?.("stream");
      request.writeLine?.({ type: "invocationUsageIncomplete" });
      throw new Error("the disk is full");
    });
    const response = await post(address);
    expect(response.status).toBe(200);
    expect(linesOf(await response.text())).toEqual([{ type: "invocationUsageIncomplete" }, failed]);
  });

  it("ends with a failure when the reply is not a last line after one was written", async () => {
    const address = await listen(async (request) => {
      request.onRunStarted?.("stream");
      request.writeLine?.({ type: "invocationUsageIncomplete" });
      return { status: 500, body: { error: "secret detail" } };
    });
    const text = await (await post(address)).text();
    expect(text).not.toContain("secret detail");
    expect(linesOf(text)).toEqual([{ type: "invocationUsageIncomplete" }, failed]);
  });

  it("keeps a refusal's own status when no line was written", async () => {
    const address = await listen(async () => ({ status: 404, body: { error: "Not found" } }));
    const response = await post(address);
    expect(response.status).toBe(404);
    expect(response.headers.get("content-type")).toBe("application/json");
    expect(await response.json()).toEqual({ error: "Not found" });
  });

  it("sends a 204 with no body", async () => {
    const address = await listen(async () => ({ status: 204, body: null }));
    const response = await post(address);
    expect(response.status).toBe(204);
    expect(await response.text()).toBe("");
  });

  it("gives the handler the two headers a caller may send, and how much is unsent", async () => {
    let seen: { callbacks?: string; trace?: string; unsent?: number } = {};
    const address = await listen(async (request) => {
      seen = {
        callbacks: request.callbacks,
        trace: request.trace,
        unsent: request.unsentBytes?.(),
      };
      return { status: 200, body: {} };
    });
    await post(address, {
      "x-agency-callbacks": "onToolCallStart, onToolCallEnd",
      "x-agency-trace": "t-1",
    });
    expect(seen).toEqual({ callbacks: "onToolCallStart, onToolCallEnd", trace: "t-1", unsent: 0 });
    await post(address);
    expect(seen).toEqual({ callbacks: undefined, trace: undefined, unsent: 0 });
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

  async function listen(allowedHosts: string[], logger: Logger = quiet): Promise<number> {
    server = startListener({
      handler: async () => ({ status: 200, body: { reached: true } }),
      port: 0,
      host: "0.0.0.0",
      allowedHosts,
      logger,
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

  // Behind a proxy that rewrites `Host`, the refused name is not the one
  // the caller used, so the reply and the log both say which it was.
  it("names the refused host, without its port, in the reply and the log", async () => {
    const lines: string[] = [];
    const port = await listen(["bmo.test"], { ...quiet, info: (line) => lines.push(line) });
    const reply = await replyFor(port, `localhost:${port}`);
    expect(reply.status).toBe(403);
    expect(JSON.parse(reply.body)).toEqual({ error: "Forbidden host", host: "localhost" });
    expect(lines.some((line) => line.endsWith(`: host "localhost" is not allowed`))).toBe(true);
  });

  it("tells a caller the name that reached it, not that it declined", async () => {
    const port = await listen(["bmo.test"]);
    const address = `http://127.0.0.1:${port}`;
    const deps = { fetch: globalThis.fetch, signal: new AbortController().signal };
    const result = await openConnection(deps, { address, name: "perry", key: "", callback: "" });
    expect(result).toEqual({
      success: false,
      error:
        `The agent at \`${address}\` does not answer to the name \`127.0.0.1\`, ` +
        `which is the name that reached it. Its owner can allow it with --allowed-host.`,
    });
  });
});
