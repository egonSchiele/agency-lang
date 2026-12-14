import { MLX_VLM_RULES } from "./vlmChat.js";
import { LLAMA_SERVER_RULES } from "./llamaServerRules.js";
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import * as http from "node:http";
import {
  modelIdOf,
  servedModelFor,
  startFrontDoor,
  type DoorLogging,
  type FrontDoor,
} from "./mlxServer.js";
import { createModelPool, type ModelPlan, type ModelPool } from "./modelPool.js";
import type { RequestRules } from "./requestRules.js";
import type { Child, ServeKind } from "./localServe.js";
import { plainColor } from "../utils/termcolors.js";
import { createLoader, type ServedAs } from "./loadModel.js";
import type { ServedModel } from "../local/serveConfig.js";
import { localBodyBytes } from "../stdlib/localImageInputs.js";
import { visionBodyBytes } from "../stdlib/vision.js";

type Hit = {
  url: string;
  model: unknown;
  body: Record<string, unknown>;
  headers: http.IncomingHttpHeaders;
  clientGone: boolean;
};
type Fake = { server: http.Server; port: number; hits: Hit[] };

/** Stands in for one mlx_lm.server: records what it receives and answers
 *  with a canned completion naming itself. */
async function fakeServer(model: string): Promise<Fake> {
  const fake: Fake = { server: undefined as unknown as http.Server, port: 0, hits: [] };
  fake.server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = JSON.parse(raw);
      const hit: Hit = {
        url: req.url ?? "",
        model: body.model,
        body,
        headers: req.headers,
        clientGone: false,
      };
      fake.hits.push(hit);
      res.on("close", () => {
        hit.clientGone = !res.writableFinished;
      });
      if (req.headers["x-stream"] === "1") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write("data: one\n\n");
        setTimeout(() => {
          res.write("data: two\n\n");
          res.end();
        }, 20);
        return;
      }
      if (req.headers["x-slow"] === "1") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write("data: one\n\n");
        setTimeout(() => res.end(), 300);
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({ model, choices: [{ message: { role: "assistant", content: "ok" } }] }),
      );
    });
  });
  await new Promise<void>((r) => fake.server.listen(0, "127.0.0.1", r));
  fake.port = (fake.server.address() as { port: number }).port;
  return fake;
}

/** One process a test door forwards to, already listening on `port`. */
type Route = {
  model: string;
  upstreamModel: string;
  port: number;
  label: string;
  rules?: RequestRules | null;
  kind?: ServeKind;
};

/** A stand-in for a model process: it exits when it is told to stop. */
function exitsWhenKilled(): Child {
  const listeners: ((code: number | null, signal: NodeJS.Signals | null) => void)[] = [];
  return {
    on: (_event, listener) => listeners.push(listener),
    kill: () => listeners.forEach((listener) => listener(null, "SIGTERM")),
  };
}

/** A pool whose models are all loaded, each on the port a test server is
 *  already listening on. Nothing is spawned. */
async function readyPool(routes: Route[]): Promise<ModelPool> {
  const pool = createModelPool(
    routes.map((route) => ({
      model: route.model,
      upstreamModel: route.upstreamModel,
      label: route.label,
      kind: route.kind ?? "chat",
      rules: route.rules ?? null,
      lazy: false,
      needBytes: 0,
      stopsOnClose: () => true,
    })),
    {
      now: Date.now,
      spawn: async (plan) => ({
        child: exitsWhenKilled(),
        port: routes.find((route) => route.model === plan.model)!.port,
      }),
      waitReady: async () => {},
      availableMemory: async () => ({ available: 1e12, total: 1e12 }),
      allowOvercommit: false,
      log: () => {},
      wait: async () => {},
    },
  );
  for (const route of routes) {
    await pool.load(route.model);
  }
  return pool;
}

/** A front door over `routes`, as a test wants one. */
async function startDoor(
  port: number,
  routes: Route[],
  logging?: DoorLogging,
  maxTokens?: number,
): Promise<FrontDoor> {
  return startFrontDoor(port, await readyPool(routes), logging, maxTokens);
}

let a: Fake;
let b: Fake;
let door: FrontDoor;

beforeAll(async () => {
  a = await fakeServer("org/a");
  b = await fakeServer("org/b");
  door = await startDoor(0, [
    {
      model: "org/a",
      upstreamModel: "/models/mlx/org--a",
      port: a.port,
      label: "mlx_lm.server for org/a",
    },
    {
      model: "org/b",
      upstreamModel: "/models/mlx/org--b",
      port: b.port,
      label: "mlx_lm.server for org/b",
    },
  ]);
});

afterAll(async () => {
  await door.close();
  a.server.close();
  b.server.close();
});

async function post(model: string, headers: Record<string, string> = {}) {
  return fetch(`http://127.0.0.1:${door.port}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ model, messages: [] }),
  });
}

describe("front door", () => {
  it("forwards to the process whose model matches, naming the model it was started with", async () => {
    const res = await post("org/b");
    expect(res.status).toBe(200);
    expect((await res.json()).model).toBe("org/b");
    expect(b.hits.length).toBe(1);
    expect(b.hits[0].url).toBe("/v1/chat/completions");
    expect(b.hits[0].model).toBe("/models/mlx/org--b");
    expect(b.hits[0].headers["content-length"]).toBe(
      String(Buffer.byteLength(JSON.stringify({ model: "/models/mlx/org--b", messages: [] }))),
    );
    expect(a.hits).toEqual([]);
  });

  it("forwards /v1/embeddings the same way, so an embedding process needs no route of its own", async () => {
    const res = await fetch(`http://127.0.0.1:${door.port}/v1/embeddings`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "org/a", input: ["hi"] }),
    });
    expect(res.status).toBe(200);
    const hit = a.hits[a.hits.length - 1];
    expect(hit.url).toBe("/v1/embeddings");
    expect(hit.model).toBe("/models/mlx/org--a");
  });

  it("drops the framing and connection headers of the request it already read", async () => {
    // node's http.request sends a body with no content-length as chunked.
    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port: door.port,
          method: "POST",
          path: "/v1/chat/completions",
          headers: {
            "content-type": "application/json",
            connection: "keep-alive",
            "x-keep": "yes",
          },
        },
        (res) => {
          res.resume();
          res.on("end", () => resolve(res.statusCode ?? 0));
        },
      );
      req.on("error", reject);
      req.write(JSON.stringify({ model: "org/a" }));
      req.end();
    });
    expect(status).toBe(200);
    const headers = a.hits[a.hits.length - 1].headers;
    expect(headers["transfer-encoding"]).toBeUndefined();
    expect(headers["content-length"]).toBeDefined();
    expect(headers["x-keep"]).toBe("yes");
    expect(headers.host).toBe(`127.0.0.1:${a.port}`);
  });

  it("stops the upstream reply when the client goes away", async () => {
    const controller = new AbortController();
    const res = await fetch(`http://127.0.0.1:${door.port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-slow": "1" },
      body: JSON.stringify({ model: "org/a" }),
      signal: controller.signal,
    });
    expect(res.status).toBe(200);
    controller.abort();
    await new Promise((r) => setTimeout(r, 50));
    expect(a.hits[a.hits.length - 1].clientGone).toBe(true);
  });

  it("holds a request's reply length to the server's --max-tokens", async () => {
    const capped = await startDoor(
      0,
      [{ model: "org/a", upstreamModel: "/models/mlx/org--a", port: a.port, label: "a" }],
      undefined,
      100,
    );
    const send = async (body: Record<string, unknown>) => {
      const res = await fetch(`http://127.0.0.1:${capped.port}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "org/a", ...body }),
      });
      expect(res.status).toBe(200);
      return a.hits[a.hits.length - 1].body;
    };
    expect((await send({ max_tokens: 30000 })).max_tokens).toBe(100);
    expect((await send({ max_completion_tokens: 30000 })).max_completion_tokens).toBe(100);
    expect((await send({ max_tokens: 50 })).max_tokens).toBe(50);
    // llama-server reads -1 as "no limit", which the cap must not let by.
    expect((await send({ max_tokens: -1 })).max_tokens).toBe(100);
    expect((await send({ max_tokens: 0 })).max_tokens).toBe(100);
    // A request that names no length is given the cap, so the rules see the
    // length the model will really get.
    expect((await send({})).max_tokens).toBe(100);
    expect(await send({ max_tokens: null, max_completion_tokens: null })).toEqual({
      model: "/models/mlx/org--a",
      max_tokens: 100,
    });
    // One named length is enough: the other field is not added.
    expect(await send({ max_completion_tokens: 50 })).toEqual({
      model: "/models/mlx/org--a",
      max_completion_tokens: 50,
    });
    await capped.close();
  });

  it("gives the rules the capped reply length", async () => {
    const seen: unknown[] = [];
    const rules: RequestRules = {
      routes: [{ method: "POST", path: "/v1/chat/completions" }],
      parts: {},
      moved: [],
      refused: [],
      reshape: [
        (body) => {
          seen.push(body.max_tokens);
          return { body };
        },
      ],
    };
    const capped = await startDoor(
      0,
      [{ model: "org/a", upstreamModel: "/models/mlx/org--a", port: a.port, label: "a", rules }],
      undefined,
      100,
    );
    const res = await fetch(`http://127.0.0.1:${capped.port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "org/a", max_tokens: 30000 }),
    });
    expect(res.status).toBe(200);
    expect(seen).toEqual([100]);
    expect(a.hits[a.hits.length - 1].body.max_tokens).toBe(100);
    await capped.close();
  });

  it("holds a llama-server thinking budget sent with no length under the cap", async () => {
    // reasoningEffort "high" with no maxTokens: Agency sends a budget of
    // 16384 and no length. Unchecked, it would take the whole reply.
    const capped = await startDoor(
      0,
      [
        {
          model: "org/a",
          upstreamModel: "/models/gguf/a",
          port: a.port,
          label: "a",
          rules: LLAMA_SERVER_RULES,
        },
      ],
      undefined,
      16384,
    );
    const res = await fetch(`http://127.0.0.1:${capped.port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "org/a",
        messages: [{ role: "user", content: "hi" }],
        reasoning_budget: 16384,
      }),
    });
    expect(res.status).toBe(200);
    const forwarded = a.hits[a.hits.length - 1].body;
    expect(forwarded.max_tokens).toBe(16384);
    // 16384 less the answer's reserve, an eighth of the reply.
    expect(forwarded.thinking_budget_tokens).toBe(14336);
    await capped.close();
  });

  it("adds no reply length to a request for a model that is not a chat model", async () => {
    // The image server refuses any field it does not take, max_tokens
    // included, so a length added here failed every local image request.
    const capped = await startDoor(
      0,
      [
        {
          model: "org/pic",
          upstreamModel: "/models/diffusers/pic",
          port: a.port,
          label: "pic",
          kind: "image",
        },
      ],
      undefined,
      16384,
    );
    const res = await fetch(`http://127.0.0.1:${capped.port}/v1/images/generations`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "org/pic", prompt: "a lighthouse", n: 1 }),
    });
    expect(res.status).toBe(200);
    expect(a.hits[a.hits.length - 1].body).toEqual({
      model: "/models/diffusers/pic",
      prompt: "a lighthouse",
      n: 1,
    });
    await capped.close();
  });

  it("leaves the reply length alone when the door has no limit", async () => {
    const res = await fetch(`http://127.0.0.1:${door.port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "org/a", max_tokens: 30000 }),
    });
    expect(res.status).toBe(200);
    expect(a.hits[a.hits.length - 1].body.max_tokens).toBe(30000);
  });

  it("close() finishes while a reply is still streaming", async () => {
    const slow = await fakeServer("org/s");
    const other = await startDoor(0, [
      { model: "org/s", upstreamModel: "/s", port: slow.port, label: "mlx_lm.server for org/s" },
    ]);
    const res = await fetch(`http://127.0.0.1:${other.port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-slow": "1" },
      body: JSON.stringify({ model: "org/s" }),
    });
    expect(res.status).toBe(200);
    const started = Date.now();
    await other.close();
    expect(Date.now() - started).toBeLessThan(250);
    slow.server.closeAllConnections();
    slow.server.close();
  });

  it("streams a reply through unchanged", async () => {
    const res = await post("org/a", { "x-stream": "1" });
    expect(res.headers.get("content-type")).toBe("text/event-stream");
    expect(await res.text()).toBe("data: one\n\ndata: two\n\n");
  });

  it("refuses a model it does not serve, and no process sees it", async () => {
    const before = a.hits.length + b.hits.length;
    const res = await post("org/c");
    expect(res.status).toBe(404);
    const body = await res.json();
    expect(body.error.message).toBe(
      "This server is serving org/a and org/b. It is not serving org/c. Start it with: agency local serve mlx:org/c, " +
        'or load it into this server with POST /v1/agency/load {"model": "mlx:org/c"}',
    );
    expect(a.hits.length + b.hits.length).toBe(before);
  });

  it("routes default_model to the one model served, and refuses it among several", async () => {
    expect(servedModelFor(["org/a"], "default_model")).toBe("org/a");
    expect(servedModelFor(["org/a"], "org/b")).toBeUndefined();
    expect(servedModelFor(["org/a", "org/b"], "org/b")).toBe("org/b");
    // This door serves org/a and org/b, so the alias names neither.
    const res = await post("default_model");
    expect(res.status).toBe(404);
  });

  it("refuses a request with no model field", async () => {
    const res = await fetch(`http://127.0.0.1:${door.port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: [] }),
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error.message).toBe(
      "The request names no model. Set the model field to one of: org/a, org/b.",
    );
  });

  it("refuses a body that is not JSON", async () => {
    const res = await fetch(`http://127.0.0.1:${door.port}/v1/chat/completions`, {
      method: "POST",
      body: "not json",
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error.message).toBe("Invalid JSON body.");
  });

  it("lists the served models on GET /v1/models", async () => {
    const res = await fetch(`http://127.0.0.1:${door.port}/v1/models`);
    expect((await res.json()).data.map((m: { id: string }) => m.id)).toEqual(["org/a", "org/b"]);
  });

  it("answers 502 when the process is gone", async () => {
    const dead = await fakeServer("org/d");
    await new Promise<void>((r) => dead.server.close(() => r()));
    const other = await startDoor(0, [
      {
        model: "org/d",
        upstreamModel: "/d",
        port: dead.port,
        label: "the speech server for org/d",
      },
    ]);
    const res = await fetch(`http://127.0.0.1:${other.port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "org/d" }),
    });
    expect(res.status).toBe(502);
    expect((await res.json()).error.message).toMatch(/^the speech server for org\/d: /);
    await other.close();
  });

  describe("body limits", () => {
    /** A request to `route` whose body is about `bytes` long: a model and
     *  one long field. */
    function bigPost(route: string, bytes: number) {
      return fetch(`http://127.0.0.1:${door.port}${route}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "org/a", prompt: "a cat", control_image: "A".repeat(bytes) }),
      });
    }

    it("forwards a 20 MB image request whole", async () => {
      const res = await bigPost("/v1/images/generations", 20_000_000);
      expect(res.status).toBe(200);
      const hit = a.hits[a.hits.length - 1];
      expect(hit.url).toBe("/v1/images/generations");
      expect(hit.body).toEqual({
        model: "/models/mlx/org--a",
        prompt: "a cat",
        control_image: "A".repeat(20_000_000),
      });
    });

    it("forwards a 20 MB chat request", async () => {
      const before = a.hits.length;
      const res = await bigPost("/v1/chat/completions", 20_000_000);
      expect(res.status).toBe(200);
      expect(a.hits.length).toBe(before + 1);
    });

    it("forwards a 20 MB vision request whole, which the default limit refused", async () => {
      const res = await bigPost("/v1/vision/detections", 20_000_000);
      expect(res.status).toBe(200);
      expect(a.hits[a.hits.length - 1].url).toBe("/v1/vision/detections");
    });

    it("refuses a vision request over the vision server's limit with a 413", async () => {
      const before = a.hits.length;
      const res = await bigPost("/v1/vision/detections", visionBodyBytes());
      expect(res.status).toBe(413);
      expect(a.hits.length).toBe(before);
    });

    it("refuses an image request over the image server's limit with a 413", async () => {
      const before = a.hits.length;
      const res = await bigPost("/v1/images/generations", localBodyBytes());
      expect(res.status).toBe(413);
      expect(a.hits.length).toBe(before);
    });
  });
});

describe("front door logging", () => {
  async function withLog(
    verbose: boolean,
    body: Record<string, unknown>,
    headers: Record<string, string> = {},
  ): Promise<string[]> {
    const lines: string[] = [];
    const logged = await startDoor(
      0,
      [{ model: "org/a", upstreamModel: "/a", port: a.port, label: "mlx_lm.server for org/a" }],
      {
        log: (line) => lines.push(line),
        verbose,
        color: plainColor,
      },
    );
    const res = await fetch(`http://127.0.0.1:${logged.port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
    await res.text();
    // The summary is written when the reply ends, which is after the client
    // has its last byte.
    await new Promise((r) => setTimeout(r, 50));
    await logged.close();
    return lines;
  }

  it("writes one summary line per request", async () => {
    const lines = await withLog(false, { model: "org/a", messages: [] });
    expect(lines.length).toBe(1);
    expect(lines[0]).toMatch(/^POST \/v1\/chat\/completions {2}org\/a {2}200 {2}\d/);
  });

  it("shows the whole request and reply bodies when verbose", async () => {
    const lines = await withLog(true, {
      model: "org/a",
      messages: [{ role: "user", content: "hello" }],
    });
    const body = lines.join("\n");
    // The request as it arrived, indented under the summary line.
    expect(body).toContain('"content": "hello"');
    // The reply the fake sent back, as JSON.
    expect(body).toContain('"content": "ok"');
    expect(lines[1]).toBe("  → {");
  });

  it("joins the deltas of a streamed reply", async () => {
    const lines = await withLog(
      true,
      { model: "org/a", messages: [{ role: "user", content: "hi" }] },
      { "x-stream": "1" },
    );
    // The fake streams two frames whose payloads are not JSON, so the text is
    // empty; what matters is that the entry is written once the stream ends.
    expect(lines[0]).toMatch(/^POST \/v1\/chat\/completions {2}org\/a {2}200/);
    expect(lines.length).toBeGreaterThan(1);
  });

  it("logs a model it does not serve as a 404, with the reason", async () => {
    const lines = await withLog(true, { model: "org/z", messages: [] });
    expect(lines[0]).toMatch(/^POST \/v1\/chat\/completions {2}org\/z {2}404/);
    expect(lines.join("\n")).toContain("It is not serving org/z.");
  });

  it("logs the error body it sent for a body that is not JSON", async () => {
    const lines: string[] = [];
    const logged = await startDoor(
      0,
      [{ model: "org/a", upstreamModel: "/a", port: a.port, label: "mlx_lm.server for org/a" }],
      {
        log: (line) => lines.push(line),
        verbose: true,
        color: plainColor,
      },
    );
    const res = await fetch(`http://127.0.0.1:${logged.port}/v1/chat/completions`, {
      method: "POST",
      body: "not json",
    });
    expect(res.status).toBe(400);
    await res.text();
    await logged.close();
    expect(lines[0]).toMatch(/^POST \/v1\/chat\/completions {2}400/);
    expect(lines.join("\n")).toContain("Invalid JSON body.");
  });

  it("logs GET /v1/models", async () => {
    const lines: string[] = [];
    const logged = await startDoor(
      0,
      [{ model: "org/a", upstreamModel: "/a", port: a.port, label: "mlx_lm.server for org/a" }],
      {
        log: (line) => lines.push(line),
        verbose: false,
        color: plainColor,
      },
    );
    await (await fetch(`http://127.0.0.1:${logged.port}/v1/models`)).text();
    await logged.close();
    expect(lines[0]).toMatch(/^GET \/v1\/models {2}200/);
  });

  it("says nothing when it was given no logger", async () => {
    // The default front door in this file has no logger; a request through it
    // must not throw.
    const res = await post("org/a");
    expect(res.status).toBe(200);
  });
});

describe("front door request rules", () => {
  let upstream: Fake;
  let guarded: FrontDoor;
  const lines: string[] = [];
  beforeAll(async () => {
    upstream = await fakeServer("vision");
    guarded = await startDoor(
      0,
      [
        {
          model: "vision",
          upstreamModel: "/models/vision",
          port: upstream.port,
          label: "mlx_vlm.server",
          rules: MLX_VLM_RULES,
        },
      ],
      { verbose: false, color: plainColor, log: (line) => lines.push(line) },
      20,
    );
  });
  afterAll(async () => {
    await guarded.close();
    upstream.server.close();
  });
  const send = (
    body: Record<string, unknown>,
    route = "/v1/chat/completions",
    headers: Record<string, string> = {},
  ) =>
    fetch(`http://127.0.0.1:${guarded.port}${route}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({ model: "vision", ...body }),
    });

  it("translates thinking, caps tokens, and rewrites the model", async () => {
    const response = await send({
      messages: [{ content: "hi" }],
      chat_template_kwargs: { enable_thinking: false },
      max_tokens: 100,
    });
    expect(response.status).toBe(200);
    expect(upstream.hits.at(-1)?.body).toEqual({
      model: "/models/vision",
      messages: [{ content: "hi" }],
      enable_thinking: false,
      max_tokens: 20,
    });
  });
  it.each(["/some/local/adapter", null])(
    "refuses adapter_path %j without contacting upstream",
    async (adapter_path) => {
      const before = upstream.hits.length;
      const response = await send({ messages: [{ content: "hi" }], adapter_path });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({
        error: { message: "The field adapter_path is not supported by the server for this model." },
      });
      expect(upstream.hits.length).toBe(before);
    },
  );
  it.each([
    [10, 10],
    [100, 20],
  ])("normalizes max_completion_tokens %s and caps it at %s", async (requested, expected) => {
    const response = await send({
      messages: [{ content: "hi" }],
      max_completion_tokens: requested,
    });
    expect(response.status).toBe(200);
    expect(upstream.hits.at(-1)?.body).toEqual({
      model: "/models/vision",
      messages: [{ content: "hi" }],
      max_tokens: expected,
    });
  });
  it("refuses conflicting token limits under the cap without forwarding", async () => {
    const before = upstream.hits.length;
    const response = await send({ max_completion_tokens: 5, max_tokens: 6 });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: { message: "Conflicting fields max_completion_tokens and max_tokens." },
    });
    expect(upstream.hits.length).toBe(before);
  });
  it("accepts two token limits over the cap, which mean the same reply once capped", async () => {
    const response = await send({ max_completion_tokens: 100, max_tokens: 200 });
    expect(response.status).toBe(200);
    expect(upstream.hits.at(-1)?.body).toEqual({ model: "/models/vision", max_tokens: 20 });
  });
  it("logs refusals without contacting the upstream", async () => {
    const before = upstream.hits.length;
    const response = await send({}, "/unload");
    expect(response.status).toBe(404);
    expect(upstream.hits.length).toBe(before);
    expect(lines.at(-1)).toContain("404");
  });
  it("forwards a stream through rules", async () => {
    const response = await send({ messages: [] }, undefined, { "x-stream": "1" });
    expect(await response.text()).toBe("data: one\n\ndata: two\n\n");
  });
  it("closes upstream when the stream client disconnects", async () => {
    const response = await send({ messages: [] }, undefined, { "x-slow": "1" });
    const reader = response.body!.getReader();
    await reader.read();
    await reader.cancel();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(upstream.hits.at(-1)?.clientGone).toBe(true);
  });
  it("refuses an oversized chat body", async () => {
    const before = upstream.hits.length;
    const response = await send({ messages: [], padding: "a".repeat(localBodyBytes()) });
    expect(response.status).toBe(413);
    expect(upstream.hits.length).toBe(before);
  });
});

describe("front door over a pool", () => {
  let upstream: Fake;
  let pool: ModelPool;
  let pooled: FrontDoor;

  beforeAll(async () => {
    upstream = await fakeServer("org/a");
    pool = await readyPool([
      {
        model: "org/a",
        upstreamModel: "/models/mlx/org--a",
        port: upstream.port,
        label: "mlx_lm.server for org/a",
        rules: MLX_VLM_RULES,
      },
      // Nothing listens on port 1, so a request for this model is refused
      // by the operating system.
      { model: "org/dead", upstreamModel: "/models/dead", port: 1, label: "the dead server" },
    ]);
    pooled = await startFrontDoor(0, pool);
  });

  afterAll(async () => {
    await pooled.close();
    upstream.server.close();
  });

  const url = (path: string) => `http://127.0.0.1:${pooled.port}${path}`;
  const inProgress = (model: string) =>
    pool.status().find((row) => row.model === model)?.requestsInProgress;

  function chat(model: string, extra: Record<string, unknown> = {}, headers = {}) {
    return fetch(url("/v1/chat/completions"), {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({ model, messages: [], ...extra }),
    });
  }

  /** Waits until no request is in progress on `model`, or fails. */
  async function expectIdle(model: string): Promise<void> {
    await expect.poll(() => inProgress(model), { timeout: 2000 }).toBe(0);
  }

  it("reports each model's state on GET /v1/agency/status", async () => {
    const res = await fetch(url("/v1/agency/status"));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { models: Record<string, unknown>[] };
    expect(body.models.map((row) => [row.model, row.state])).toEqual([
      ["org/a", "ready"],
      ["org/dead", "ready"],
    ]);
    expect(body.models[0]).toMatchObject({
      kind: "chat",
      lazy: false,
      error: null,
      requestsInProgress: 0,
    });
  });

  it("refuses the status route to a request made under another hostname", async () => {
    const res = await new Promise<http.IncomingMessage>((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port: pooled.port,
          path: "/v1/agency/status",
          headers: { host: "evil.example" },
        },
        resolve,
      );
      req.on("error", reject);
      req.end();
    });
    res.resume();
    expect(res.statusCode).toBe(403);
  });

  it("answers the status route to localhost as well as 127.0.0.1", async () => {
    const res = await fetch(`http://localhost:${pooled.port}/v1/agency/status`).catch(() => null);
    // A machine whose localhost is IPv6 only cannot reach the door at all.
    if (res !== null) {
      expect(res.status).toBe(200);
    }
  });

  it("counts a request while it runs, and not after it ends", async () => {
    const pending = chat("org/a", {}, { "x-slow": "1" });
    await expect.poll(() => inProgress("org/a"), { timeout: 2000 }).toBe(1);
    await (await pending).text();
    await expectIdle("org/a");
  });

  it("stops counting a request whose client left mid-reply", async () => {
    const controller = new AbortController();
    const res = await fetch(url("/v1/chat/completions"), {
      method: "POST",
      headers: { "content-type": "application/json", "x-slow": "1" },
      body: JSON.stringify({ model: "org/a", messages: [] }),
      signal: controller.signal,
    });
    expect(inProgress("org/a")).toBe(1);
    controller.abort();
    await res.text().catch(() => "");
    await expectIdle("org/a");
  });

  it("stops counting a request whose process refused the connection", async () => {
    const res = await chat("org/dead");
    expect(res.status).toBe(502);
    await expectIdle("org/dead");
  });

  it("never holds a model for a request the rules refuse", async () => {
    const before = pool.status()[0].lastUsedAt;
    await new Promise((resolve) => setTimeout(resolve, 5));
    const res = await chat("org/a", { max_tokens: 5, max_completion_tokens: 6 });
    expect(res.status).toBe(400);
    expect(pool.status()[0].lastUsedAt).toBe(before);
  });

  it("answers 503, with how to load it, for a model that was unloaded", async () => {
    await pool.unload("org/dead");
    const res = await chat("org/dead");
    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: { message: string } }).error.message).toBe(
      'org/dead was unloaded. Load it again with server.load("org/dead"), ' +
        'or POST {"model": "org/dead"} to /v1/agency/load, or restart the server.',
    );
    // It is still listed: a caller asks /v1/models what it may request.
    const listed = (await (await fetch(url("/v1/models"))).json()) as { data: { id: string }[] };
    expect(listed.data.map((row) => row.id)).toEqual(["org/a", "org/dead"]);
  });
});

describe("front door over a pool that grows", () => {
  let a: Fake;
  let b: Fake;
  let pool: ModelPool;
  let door: FrontDoor;

  /** A plan for a model whose process is a fake on `port`. */
  function planOf(model: string): ModelPlan {
    return {
      model,
      upstreamModel: `/models/${model}`,
      label: `the server for ${model}`,
      kind: "chat",
      rules: null,
      lazy: true,
      needBytes: 0,
      stopsOnClose: () => true,
    };
  }

  beforeAll(async () => {
    a = await fakeServer("org/a");
    b = await fakeServer("org/b");
    const ports: Record<string, number> = { "org/a": a.port, "org/b": b.port, "org/bad": 1 };
    pool = createModelPool([planOf("org/a")], {
      now: Date.now,
      spawn: async (plan) => ({ child: exitsWhenKilled(), port: ports[plan.model] }),
      waitReady: async (plan) => {
        if (plan.model === "org/bad") {
          throw new Error("org/bad has no weights");
        }
      },
      availableMemory: async () => ({ available: 1e12, total: 1e12 }),
      allowOvercommit: false,
      log: () => {},
      wait: async () => {},
    });
    door = await startFrontDoor(0, pool);
  });

  afterAll(async () => {
    await door.close();
    a.server.close();
    b.server.close();
  });

  const url = (path: string) => `http://127.0.0.1:${door.port}${path}`;
  const chat = (model: string) =>
    fetch(url("/v1/chat/completions"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model, messages: [] }),
    });

  it("serves a model added after the door opened, and lists it", async () => {
    await pool.add(planOf("org/b"));
    const res = await chat("org/b");
    expect(res.status).toBe(200);
    expect(b.hits.map((hit) => hit.model)).toEqual(["/models/org/b"]);
    const listed = (await (await fetch(url("/v1/models"))).json()) as { data: { id: string }[] };
    expect(listed.data.map((row) => row.id)).toEqual(["org/a", "org/b"]);
  });

  it("gives a 404 for a model whose first load failed", async () => {
    await expect(pool.add(planOf("org/bad"))).rejects.toThrow("org/bad has no weights");
    const res = await chat("org/bad");
    expect(res.status).toBe(404);
  });
});

describe("the load route", () => {
  let b: Fake;
  let pool: ModelPool;
  let door: FrontDoor;
  /** Opens the load of "org/slow" when called. */
  let openSlow: () => void;

  function planEntry(entry: ServedModel): { plan: ModelPlan; servedAs: ServedAs } {
    return {
      plan: {
        model: entry.model,
        upstreamModel: `/models/${entry.model}`,
        label: `the server for ${entry.model}`,
        kind: "chat",
        rules: null,
        lazy: entry.lazy === true,
        needBytes: 0,
        stopsOnClose: () => true,
      },
      servedAs: { entry, kind: "chat", backend: "mlx", runtime: "mlx-lm" },
    };
  }

  beforeAll(async () => {
    b = await fakeServer("org/b");
    const slowGate = new Promise<void>((resolve) => {
      openSlow = resolve;
    });
    pool = createModelPool([planEntry({ model: "org/a" }).plan], {
      now: Date.now,
      spawn: async () => ({ child: exitsWhenKilled(), port: b.port }),
      waitReady: async (plan) => {
        if (plan.model === "org/slow") {
          await slowGate;
        }
      },
      availableMemory: async () => ({ available: 1e12, total: 1e12 }),
      allowOvercommit: false,
      log: () => {},
      wait: async () => {},
    });
    await pool.load("org/a");
    const servedAs: Record<string, ServedAs> = { "org/a": planEntry({ model: "org/a" }).servedAs };
    const load = createLoader({ pool, plan: planEntry, checkRuntime: () => null, servedAs });
    door = await startFrontDoor(0, pool, undefined, undefined, undefined, load);
  });

  afterAll(async () => {
    await door.close();
    b.server.close();
  });

  function postLoad(body: unknown, init: RequestInit = {}) {
    return fetch(`http://127.0.0.1:${door.port}/v1/agency/load`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      ...init,
    });
  }

  it("loads a model, answers its served name, and serves it lazily", async () => {
    const res = await postLoad({ model: "org/b" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ model: "org/b", state: "ready" });
    expect(pool.plan("org/b")?.lazy).toBe(true);
  });

  it("refuses lazy or draft in the body with a 400", async () => {
    expect((await postLoad({ model: "org/c", lazy: false })).status).toBe(400);
    expect((await postLoad({ model: "org/c", draft: "org/a" })).status).toBe(400);
    expect(pool.plan("org/c")).toBeUndefined();
  });

  it("answers 409 for a served model asked for another way", async () => {
    expect((await postLoad({ model: "org/a", vlm: true })).status).toBe(409);
  });

  it("refuses a load made under another hostname", async () => {
    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port: door.port,
          method: "POST",
          path: "/v1/agency/load",
          headers: { host: "evil.example", "content-type": "application/json" },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on("error", reject);
      req.end(JSON.stringify({ model: "org/d" }));
    });
    expect(status).toBe(403);
    expect(pool.plan("org/d")).toBeUndefined();
  });

  it("finishes a load whose caller hangs up", async () => {
    const caller = new AbortController();
    const request = postLoad({ model: "org/slow" }, { signal: caller.signal }).catch(() => null);
    await expect.poll(() => pool.plan("org/slow")).toBeDefined();
    caller.abort();
    await request;
    openSlow();
    await expect
      .poll(() => pool.status().find((row) => row.model === "org/slow")?.state)
      .toBe("ready");
  });
});

describe("the unload route", () => {
  let fake: Fake;
  let pool: ModelPool;
  let door: FrontDoor;
  /** Opens the load of "org/gated" when called. */
  let openGate: () => void;

  function planOf(model: string, lazy: boolean): ModelPlan {
    return {
      model,
      upstreamModel: `/models/${model}`,
      label: `the server for ${model}`,
      kind: "chat",
      rules: null,
      lazy,
      needBytes: 0,
      stopsOnClose: () => true,
    };
  }

  beforeEach(async () => {
    fake = await fakeServer("any");
    const gate = new Promise<void>((resolve) => {
      openGate = resolve;
    });
    pool = createModelPool(
      [planOf("org/gated", true), planOf("org/lazy", true), planOf("org/pinned", false)],
      {
        now: Date.now,
        spawn: async () => ({ child: exitsWhenKilled(), port: fake.port }),
        waitReady: async (plan) => {
          if (plan.model === "org/gated") {
            await gate;
          }
        },
        availableMemory: async () => ({ available: 1e12, total: 1e12 }),
        allowOvercommit: false,
        log: () => {},
        wait: async () => {},
      },
    );
    await pool.load("org/pinned");
    door = await startFrontDoor(0, pool);
  });

  afterEach(async () => {
    openGate();
    await door.close();
    fake.server.close();
  });

  const url = (path: string) => `http://127.0.0.1:${door.port}${path}`;
  const chat = (model: string, headers: Record<string, string> = {}, signal?: AbortSignal) =>
    fetch(url("/v1/chat/completions"), {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({ model, messages: [] }),
      signal,
    });
  const unload = (model: string) =>
    fetch(url("/v1/agency/unload"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model }),
    });
  const stateOf = (model: string) => pool.status().find((row) => row.model === model)?.state;

  it("answers 404 for a model it does not serve", async () => {
    expect((await unload("org/nope")).status).toBe(404);
  });

  it("answers 409 while a request runs, and the request finishes", async () => {
    const running = chat("org/pinned", { "x-slow": "1" });
    await expect
      .poll(() => pool.status().find((row) => row.model === "org/pinned")?.requestsInProgress)
      .toBe(1);
    const res = await unload("org/pinned");
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: { message: string } }).error.message).toContain("1");
    const finished = await running;
    expect(finished.status).toBe(200);
    expect(await finished.text()).toContain("data: one");
    expect(stateOf("org/pinned")).toBe("ready");
  });

  it("answers 409 while a request waits in the queue behind another model's load", async () => {
    const gatedLoad = pool.load("org/gated");
    const waiting = chat("org/lazy");
    // The request is in the door and queued behind the gated load.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect((await unload("org/lazy")).status).toBe(409);
    openGate();
    await gatedLoad;
    expect((await waiting).status).toBe(200);
  });

  it("answers 409 while the model loads, and the load finishes", async () => {
    const gatedLoad = pool.load("org/gated");
    await expect.poll(() => stateOf("org/gated")).toBe("loading");
    expect((await unload("org/gated")).status).toBe(409);
    openGate();
    await gatedLoad;
    expect(stateOf("org/gated")).toBe("ready");
  });

  it("stops an idle model, and a lazy one loads again on its next request", async () => {
    expect((await chat("org/lazy")).status).toBe(200);
    const res = await unload("org/lazy");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ model: "org/lazy", state: "stopped" });
    expect((await chat("org/lazy")).status).toBe(200);
    expect(stateOf("org/lazy")).toBe("ready");
  });

  it("refuses a request for an unloaded startup model until it is loaded", async () => {
    expect((await unload("org/pinned")).status).toBe(200);
    expect((await chat("org/pinned")).status).toBe(503);
    await pool.load("org/pinned");
    expect((await chat("org/pinned")).status).toBe(200);
  });

  it("leaves another request on the same model running when one client closes", async () => {
    const first = new AbortController();
    const closed = chat("org/pinned", { "x-slow": "1" }, first.signal);
    const kept = chat("org/pinned", { "x-slow": "1" });
    const firstRes = await closed;
    first.abort();
    await firstRes.text().catch(() => "");
    const keptRes = await kept;
    expect(keptRes.status).toBe(200);
    expect(await keptRes.text()).toBe("data: one\n\n");
  });
});

describe("front door over a lazy model", () => {
  it("does not forward a request whose client left while the model was loading", async () => {
    const upstream = await fakeServer("org/lazy");
    let finishLoad: () => void = () => {};
    const pool = createModelPool(
      [
        {
          model: "org/lazy",
          upstreamModel: "/models/lazy",
          label: "the server for org/lazy",
          kind: "chat",
          rules: null,
          lazy: true,
          needBytes: 0,
          stopsOnClose: () => true,
        },
      ],
      {
        now: Date.now,
        spawn: async () => ({ child: exitsWhenKilled(), port: upstream.port }),
        waitReady: () =>
          new Promise<void>((resolve) => {
            finishLoad = resolve;
          }),
        availableMemory: async () => ({ available: 1e12, total: 1e12 }),
        allowOvercommit: false,
        log: () => {},
        wait: async () => {},
      },
    );
    const lazyDoor = await startFrontDoor(0, pool);
    try {
      const controller = new AbortController();
      const pending = fetch(`http://127.0.0.1:${lazyDoor.port}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "org/lazy", messages: [] }),
        signal: controller.signal,
      }).catch(() => null);
      await expect.poll(() => pool.status()[0].state).toBe("loading");
      controller.abort();
      await pending;
      // The door hears the socket close a moment after the client does.
      await new Promise((resolve) => setTimeout(resolve, 20));
      finishLoad();
      await expect.poll(() => pool.status()[0].state).toBe("ready");
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(upstream.hits).toHaveLength(0);
      expect(pool.status()[0].requestsInProgress).toBe(0);
    } finally {
      await lazyDoor.close();
      upstream.server.close();
    }
  });
});

describe("cancel", () => {
  // A stand-in for a model process whose reply never comes, as a long
  // generation looks from outside. Each hit is answered only by cancel.
  let hanging: http.Server;
  let hangingPort = 0;
  let hits = 0;
  let spawned = 0;
  let killed = 0;
  let pool: ModelPool;
  let cancelDoor: FrontDoor;
  const lines: string[] = [];

  function plan(model: string, extra: Partial<ModelPlan>): ModelPlan {
    return {
      model,
      upstreamModel: `/models/${model}`,
      label: `the server for ${model}`,
      kind: "chat",
      rules: null,
      lazy: false,
      needBytes: 0,
      stopsOnClose: () => true,
      ...extra,
    };
  }

  beforeAll(async () => {
    hanging = http.createServer((req) => {
      req.resume();
      hits += 1;
    });
    await new Promise<void>((resolve) => hanging.listen(0, "127.0.0.1", resolve));
    hangingPort = (hanging.address() as { port: number }).port;
    pool = createModelPool(
      [
        plan("org/image", { kind: "image" }),
        plan("org/vlm", { stopsOnClose: (body) => body.stream === true }),
        plan("org/lazy-vlm", { lazy: true, stopsOnClose: (body) => body.stream === true }),
        plan("org/idle", {}),
      ],
      {
        now: Date.now,
        spawn: async () => {
          spawned += 1;
          const child = exitsWhenKilled();
          const kill = child.kill;
          child.kill = () => {
            killed += 1;
            kill();
          };
          return { child, port: hangingPort };
        },
        waitReady: async () => {},
        availableMemory: async () => ({ available: 1e12, total: 1e12 }),
        allowOvercommit: false,
        log: () => {},
        wait: async () => {},
      },
    );
    for (const model of ["org/image", "org/vlm", "org/idle"]) {
      await pool.load(model);
    }
    cancelDoor = await startFrontDoor(0, pool, {
      log: (line) => lines.push(line),
      verbose: false,
      color: plainColor,
    });
  });

  afterAll(async () => {
    await cancelDoor.close();
    hanging.closeAllConnections();
    hanging.close();
  });

  const url = (path: string) => `http://127.0.0.1:${cancelDoor.port}${path}`;
  const inProgress = (model: string) =>
    pool.status().find((row) => row.model === model)?.requestsInProgress;

  /** Sends a chat request that the process will never answer, and resolves
   *  once the process has it. The reply is wrapped, so awaiting this does
   *  not wait for the reply. */
  async function hangingRequest(
    model: string,
    extra: Record<string, unknown> = {},
  ): Promise<{ reply: Promise<Response> }> {
    const before = hits;
    const reply = fetch(url("/v1/chat/completions"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model, messages: [], ...extra }),
    });
    await expect.poll(() => hits).toBe(before + 1);
    return { reply };
  }

  function cancelRoute(body: unknown, contentType = "application/json") {
    return fetch(url("/v1/agency/cancel"), {
      method: "POST",
      headers: { "content-type": contentType },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
  }

  it("gives a waiting client a 499, cuts the request to the process, and keeps serving", async () => {
    const { reply: pending } = await hangingRequest("org/image");
    const spawnedBefore = spawned;
    lines.length = 0;
    const cancelled = await cancelRoute({ model: "org/image" });
    expect(await cancelled.json()).toEqual({ cancelled: 1 });
    const res = await pending;
    expect(res.status).toBe(499);
    expect(await res.json()).toEqual({ error: { message: "Cancelled" } });
    await expect.poll(() => inProgress("org/image")).toBe(0);
    // An image process stops on its own when the connection closes, so it
    // is kept.
    expect(spawned).toBe(spawnedBefore);
    expect(killed).toBe(0);
    expect(lines.some((line) => / 499 /.test(line))).toBe(true);
    // The door is still up: the error handler for the cut request wrote
    // nothing more to a client that was already answered.
    const status = await fetch(url("/v1/agency/status"));
    expect(status.status).toBe(200);
  });

  it("restarts an mlx-vlm process whose non-streamed request was cancelled", async () => {
    const { reply: pending } = await hangingRequest("org/vlm");
    const spawnedBefore = spawned;
    const cancelled = await cancelRoute({ model: "org/vlm" });
    expect(await cancelled.json()).toEqual({ cancelled: 1 });
    expect((await pending).status).toBe(499);
    // Stopped, and loaded again, because it is not lazy.
    expect(killed).toBe(1);
    expect(spawned).toBe(spawnedBefore + 1);
    expect(pool.status().find((row) => row.model === "org/vlm")?.state).toBe("ready");
  });

  it("keeps an mlx-vlm process whose request was streamed", async () => {
    const { reply: pending } = await hangingRequest("org/vlm", { stream: true });
    const spawnedBefore = spawned;
    const killedBefore = killed;
    await cancelRoute({ model: "org/vlm" });
    expect((await pending).status).toBe(499);
    expect(killed).toBe(killedBefore);
    expect(spawned).toBe(spawnedBefore);
  });

  it("answers a request waiting for a lazy load, and leaves the model stopped", async () => {
    // Nothing has loaded org/lazy-vlm, so this request starts its load.
    const pending = fetch(url("/v1/chat/completions"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "org/lazy-vlm", messages: [] }),
    });
    await expect
      .poll(() => pool.status().find((row) => row.model === "org/lazy-vlm")?.state)
      .toBe("ready");
    // The request reached the process, and cancel cuts it. The process was
    // started for it and would keep generating, so it is stopped, and
    // not started again: a lazy model waits for its next request.
    await expect.poll(() => hits).toBeGreaterThan(0);
    const spawnedBefore = spawned;
    await cancelRoute({ model: "org/lazy-vlm" });
    expect((await pending).status).toBe(499);
    expect(pool.status().find((row) => row.model === "org/lazy-vlm")?.state).toBe("stopped");
    expect(spawned).toBe(spawnedBefore);
  });

  it("does nothing for a model with no request in progress", async () => {
    const spawnedBefore = spawned;
    const killedBefore = killed;
    const cancelled = await cancelRoute({ model: "org/idle" });
    expect(await cancelled.json()).toEqual({ cancelled: 0 });
    expect(spawned).toBe(spawnedBefore);
    expect(killed).toBe(killedBefore);
  });

  it("refuses a POST without the JSON content type, and a model it does not serve", async () => {
    expect((await cancelRoute('{"model":"org/idle"}', "text/plain")).status).toBe(415);
    expect((await cancelRoute({ model: "org/nope" })).status).toBe(404);
  });

  it("is on the handle too", async () => {
    const { reply: pending } = await hangingRequest("org/image");
    await cancelDoor.cancel("org/image");
    expect((await pending).status).toBe(499);
  });
});

describe("shutting down", () => {
  it("answers 503 to every request after refuseNew", async () => {
    const upstream = await fakeServer("org/a");
    const pool = await readyPool([
      {
        model: "org/a",
        upstreamModel: "/a",
        port: upstream.port,
        label: "mlx_lm.server for org/a",
      },
    ]);
    const closing = await startFrontDoor(0, pool);
    try {
      closing.refuseNew();
      const res = await fetch(`http://127.0.0.1:${closing.port}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "org/a", messages: [] }),
      });
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ error: { message: "This server is shutting down." } });
      expect((await fetch(`http://127.0.0.1:${closing.port}/v1/models`)).status).toBe(503);
      expect(upstream.hits).toHaveLength(0);
    } finally {
      await closing.close();
      upstream.server.close();
    }
  });

  it("answers the shutdown route, then calls back once", async () => {
    const pool = await readyPool([]);
    let calls = 0;
    const shutting = await startFrontDoor(0, pool, undefined, undefined, () => {
      calls += 1;
    });
    try {
      const res = await fetch(`http://127.0.0.1:${shutting.port}/v1/agency/shutdown`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      expect(res.status).toBe(200);
      await expect.poll(() => calls).toBe(1);
      const again = await fetch(`http://127.0.0.1:${shutting.port}/v1/agency/shutdown`, {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: "{}",
      });
      expect(again.status).toBe(415);
      expect(calls).toBe(1);
    } finally {
      await shutting.close();
    }
  });
});

describe("modelIdOf", () => {
  it("takes the whole rest of the path, encoded or not", () => {
    expect(modelIdOf("/v1/models/org/repo:Q4_K_M")).toEqual({
      raw: "org/repo:Q4_K_M",
      decoded: "org/repo:Q4_K_M",
    });
    expect(modelIdOf("/v1/models/org%2Frepo%3AQ4_K_M?x=1")).toEqual({
      raw: "org%2Frepo%3AQ4_K_M",
      decoded: "org/repo:Q4_K_M",
    });
    expect(modelIdOf("/v1/models//Users/me/m.gguf")?.decoded).toBe("/Users/me/m.gguf");
  });

  it("is null for the list and other paths", () => {
    expect(modelIdOf("/v1/models")).toBeNull();
    expect(modelIdOf("/v1/models/")).toBeNull();
    expect(modelIdOf("/v1/chat/completions")).toBeNull();
  });
});

describe("GET /v1/models/{model}", () => {
  let door: FrontDoor;

  /** A loaded model whose plan reports `contextWindow`, or no facts at all. */
  function planFor(model: string, contextWindow: number | null | undefined): ModelPlan {
    return {
      model,
      upstreamModel: model,
      label: model,
      kind: "chat",
      rules: null,
      lazy: false,
      needBytes: 0,
      stopsOnClose: () => true,
      ...(contextWindow === undefined ? {} : { facts: () => ({ contextWindow }) }),
    };
  }

  beforeAll(async () => {
    const plans = [
      planFor("org/tiny-GGUF:Q4_K_M", 262144),
      planFor("mlx-community/Qwen3-0.6B-4bit", null),
      planFor("/Users/me/m.gguf", undefined),
    ];
    const pool = createModelPool(plans, {
      now: Date.now,
      spawn: async () => ({ child: exitsWhenKilled(), port: 1 }),
      waitReady: async () => {},
      availableMemory: async () => ({ available: 1e12, total: 1e12 }),
      allowOvercommit: false,
      log: () => {},
      wait: async () => {},
    });
    for (const plan of plans) {
      await pool.load(plan.model);
    }
    door = await startFrontDoor(0, pool);
  });

  afterAll(async () => {
    await door.close();
  });

  async function asked(id: string): Promise<{ status: number; body: Record<string, unknown> }> {
    const res = await fetch(`http://127.0.0.1:${door.port}/v1/models/${id}`);
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  }

  it("reports a model's context, with the id raw or encoded", async () => {
    const expected = { id: "org/tiny-GGUF:Q4_K_M", object: "model", contextWindow: 262144 };
    expect(await asked("org/tiny-GGUF:Q4_K_M")).toEqual({ status: 200, body: expected });
    expect(await asked(encodeURIComponent("org/tiny-GGUF:Q4_K_M"))).toEqual({
      status: 200,
      body: expected,
    });
  });

  it("reports null for a model whose context the server does not know", async () => {
    expect((await asked("mlx-community/Qwen3-0.6B-4bit")).body.contextWindow).toBeNull();
    const byPath = await asked("/Users/me/m.gguf");
    expect(byPath).toEqual({
      status: 200,
      body: { id: "/Users/me/m.gguf", object: "model", contextWindow: null },
    });
  });

  it("answers 404 for a model it does not serve, naming the ones it does", async () => {
    const reply = await asked("org/other");
    expect(reply.status).toBe(404);
    expect(JSON.stringify(reply.body)).toContain("org/tiny-GGUF:Q4_K_M");
  });

  it("leaves the list of models as it was", async () => {
    const res = await fetch(`http://127.0.0.1:${door.port}/v1/models`);
    const body = (await res.json()) as { data: Record<string, unknown>[] };
    expect(body.data[0]).toEqual({ id: "org/tiny-GGUF:Q4_K_M", object: "model" });
  });
});
