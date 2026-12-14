import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { safeDeleteDirectoryWithin } from "../utils.js";
import {
  serveArgs,
  promptCacheBudget,
  prefillStepSize,
  choosePython,
  notServedMessage,
  pythonMissingMessage,
  waitUntilLoaded,
  checkPython,
  freePort,
  formatElapsed,
  servingBanner,
  type BannerModel,
  serveTargets,
  configFromCommandLine,
  servedNameOf,
  spawnOptions,
  loggedDeps,
  serveChoices,
  embedServeArgs,
  speechServeArgs,
  imageServeArgs,
  pickModelsToServe,
  type ServeDeps,
  type ServeHandle,
  type ServeSettings,
  type Child,
  type PickDeps,
} from "./localServe.js";
import { CURATED_LOCAL_MODELS } from "../stdlib/localModels.js";
import { serveWithDeps } from "../local/serve.js";
import type { ServedModel } from "../local/serveConfig.js";
import { ggufModelDir, writeGgufModelRecord } from "../stdlib/ggufModelRecord.js";
import { MANIFEST_FILE } from "../stdlib/localModelManifest.js";
import { memoryWarning } from "./serveMemory.js";
import { createProgram } from "../../scripts/agency.js";

/** How the tests below name what to serve: plain names, models by kind,
 *  the lazy ones, and the drafts by model, as the command line used to
 *  take them. Each becomes an entry of a serve config. */
type ServeArgs = ServeSettings & {
  embedding?: string[];
  speech?: string[];
  image?: string[];
  vlm?: string[];
  lazy?: string[];
  options?: Record<string, { draft?: string; draftTokens?: number }>;
  hedgeLimit?: number;
};

/** The entries for `names` and `args`, in the order the command line
 *  listed them: plain names, then each kind. A name in `lazy` marks the
 *  entry of the same spelling lazy, or is an entry of its own. A
 *  `hedgeLimit` goes on the plain names. */
function entriesFrom(names: string[], args: ServeArgs): ServedModel[] {
  const draftOf = (model: string) => args.options?.[model] ?? {};
  const limits = args.hedgeLimit === undefined ? {} : { hedgeLimit: args.hedgeLimit };
  const entries: ServedModel[] = [
    ...names.map((model) => ({ model, ...limits, ...draftOf(model) })),
    ...(args.embedding ?? []).map((model) => ({ model, kind: "embedding" as const })),
    ...(args.image ?? []).map((model) => ({ model, kind: "image" as const })),
    ...(args.speech ?? []).map((model) => ({ model, kind: "speech" as const })),
    ...(args.vlm ?? []).map((model) => ({ model, vlm: true, ...draftOf(model) })),
  ];
  for (const model of args.lazy ?? []) {
    const named = entries.find((entry) => entry.model === model);
    if (named === undefined) {
      entries.push({ model, lazy: true, ...draftOf(model) });
    } else {
      named.lazy = true;
    }
  }
  return entries;
}

/** Serves what `names` and `args` name, with the server settings in `args`. */
function serveFrom(names: string[], args: ServeArgs, deps: ServeDeps): Promise<ServeHandle> {
  const settings: ServeSettings = {
    port: args.port,
    maxTokens: args.maxTokens,
    python: args.python,
    logPrompts: args.logPrompts,
  };
  return serveTargets(entriesFrom(names, args), settings, deps);
}

describe("serveArgs", () => {
  it("builds the chat server command line, with mlx_lm.server's options", () => {
    expect(
      serveArgs("/pkg/lib/cli/mlxChatServer.py", "/models/mlx/org--repo", 8081, {
        maxTokens: 16384,
        promptCacheBytes: 4_000_000_000,
        prefillStepSize: 2048,
        limits: {},
      }),
    ).toEqual([
      "/pkg/lib/cli/mlxChatServer.py",
      "--model",
      "/models/mlx/org--repo",
      "--host",
      "127.0.0.1",
      "--port",
      "8081",
      "--max-tokens",
      "16384",
      "--prompt-cache-bytes",
      "4000000000",
      "--prefill-step-size",
      "2048",
      "--log-level",
      "INFO",
    ]);
  });

  it("adds a flag for each reply limit the user set, and none for the rest", () => {
    const args = serveArgs("/pkg/s.py", "/models/m", 8081, {
      maxTokens: 16384,
      promptCacheBytes: 1000,
      prefillStepSize: 2048,
      limits: { reasoningBudget: 0, repeatLimit: 5 },
    });
    expect(args.slice(-4)).toEqual(["--reasoning-budget", "0", "--repeat-limit", "5"]);
    expect(args).not.toContain("--hedge-limit");
    expect(args).not.toContain("--limit-answers");
    const watched = serveArgs("/pkg/s.py", "/models/m", 8081, {
      maxTokens: 16384,
      promptCacheBytes: 1000,
      prefillStepSize: 2048,
      limits: { limitAnswers: true },
    });
    expect(watched.slice(-1)).toEqual(["--limit-answers"]);
  });

  it("names the draft model and how much it drafts", () => {
    const args = serveArgs("/pkg/s.py", "/models/m", 8081, {
      maxTokens: 16384,
      promptCacheBytes: 1000,
      prefillStepSize: 2048,
      limits: {},
      draft: { dir: "/models/small", tokens: 4 },
    });
    expect(args.slice(-4)).toEqual(["--draft-model", "/models/small", "--num-draft-tokens", "4"]);
  });
});

describe("prefillStepSize", () => {
  it("reads a long prompt in bigger chunks on a machine with more memory", () => {
    expect(prefillStepSize(32 * 1024 ** 3)).toBe(2048);
    expect(prefillStepSize(64 * 1024 ** 3)).toBe(4096);
    expect(prefillStepSize(256 * 1024 ** 3)).toBe(8192);
  });
});

describe("promptCacheBudget", () => {
  it("is a sixteenth of the machine's memory", () => {
    expect(promptCacheBudget(256 * 1024 ** 3)).toBe(16 * 1024 ** 3);
    expect(promptCacheBudget(1_000_000_000)).toBe(62_500_000);
  });
});

describe("embedServeArgs", () => {
  it("builds the embedding server command line", () => {
    expect(
      embedServeArgs("/pkg/lib/cli/mlxEmbedServer.py", "/models/mlx/org--emb", 8082, 8192),
    ).toEqual([
      "/pkg/lib/cli/mlxEmbedServer.py",
      "--model",
      "/models/mlx/org--emb",
      "--host",
      "127.0.0.1",
      "--port",
      "8082",
      "--max-length",
      "8192",
    ]);
  });
});

/** The `agency local serve` command as commander declares it. */
function serveCommand() {
  const local = createProgram().commands.find((command) => command.name() === "local");
  const serve = local?.commands.find((command) => command.name() === "serve");
  if (serve === undefined) {
    throw new Error("no local serve command");
  }
  return serve;
}

describe("configFromCommandLine", () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "serve-cli-")));
  });

  afterEach(() => {
    safeDeleteDirectoryWithin(os.tmpdir(), dir);
  });

  function configFile(config: object): string {
    const file = path.join(dir, "serve.json");
    fs.writeFileSync(file, JSON.stringify(config));
    return file;
  }

  it("declares only the names, --file, --port, --max-context and --log-prompts", () => {
    const longs = serveCommand().options.map((option) => option.long);
    expect(longs.sort()).toEqual(["--file", "--log-prompts", "--max-context", "--port"]);
  });

  it("--max-context overrides the file's ceiling", () => {
    const file = configFile({ maxContext: 65536, models: ["a"] });
    expect(configFromCommandLine([], { file })?.maxContext).toBe(65536);
    expect(configFromCommandLine([], { file, maxContext: 8192 })?.maxContext).toBe(8192);
    expect(configFromCommandLine(["a"], { maxContext: 4096 })?.maxContext).toBe(4096);
  });

  it("serves the named models, loaded at startup, on 8080", () => {
    expect(configFromCommandLine(["a", "b"], {})).toEqual({
      port: 8080,
      models: [{ model: "a" }, { model: "b" }],
    });
  });

  it("refuses names with --file", () => {
    const file = configFile({ models: ["a"] });
    expect(() => configFromCommandLine(["b"], { file })).toThrow(/--file/);
  });

  it("--port overrides the file's port", () => {
    const file = configFile({ port: 9000, models: ["a"] });
    expect(configFromCommandLine([], { file, port: 7000 })?.port).toBe(7000);
  });

  it("uses the file's port, and 8080 when neither gives one", () => {
    expect(
      configFromCommandLine([], { file: configFile({ port: 9000, models: ["a"] }) })?.port,
    ).toBe(9000);
    expect(configFromCommandLine([], { file: configFile({ models: ["a"] }) })?.port).toBe(8080);
  });

  it("turns --log-prompts on", () => {
    expect(configFromCommandLine(["a"], { logPrompts: true })?.logPrompts).toBe(true);
  });

  it("gives null with no names and no config, for the picker", () => {
    expect(configFromCommandLine([], {})).toBeNull();
  });
});

describe("imageServeArgs", () => {
  it("builds the image server command line", () => {
    expect(imageServeArgs("/x/diffusersImageServer.py", "/m/dir", 9003)).toEqual([
      "/x/diffusersImageServer.py",
      "--model",
      "/m/dir",
      "--host",
      "127.0.0.1",
      "--port",
      "9003",
    ]);
  });

  it("passes the adapters folder when one is configured", () => {
    const args = imageServeArgs("/x/s.py", "/m/dir", 9003, "/home/me/adapters");
    expect(args.slice(7)).toEqual(["--adapters-dir", "/home/me/adapters"]);
  });

  it("passes the ControlNets folder when one is configured", () => {
    const args = imageServeArgs("/x/s.py", "/m/dir", 9003, null, "/home/me/controlnets");
    expect(args.slice(7)).toEqual(["--controlnets-dir", "/home/me/controlnets"]);
  });
});

describe("speechServeArgs", () => {
  it("builds the speech server command line", () => {
    expect(speechServeArgs("/x/mlxSpeechServer.py", "/m/dir", 9002, "/home/me/models")).toEqual([
      "/x/mlxSpeechServer.py",
      "--model",
      "/m/dir",
      "--host",
      "127.0.0.1",
      "--port",
      "9002",
      "--models-dir",
      "/home/me/models",
    ]);
  });
});

describe("choosePython", () => {
  it("flag, then config, then env, then the default env", () => {
    expect(choosePython("/a/python", "/b/python", "/c/python", "/home")).toBe("/a/python");
    expect(choosePython(undefined, "/b/python", "/c/python", "/home")).toBe("/b/python");
    expect(choosePython(undefined, undefined, "/c/python", "/home")).toBe("/c/python");
    expect(choosePython(undefined, undefined, undefined, "/home")).toBe(
      "/home/.agency-agent/mlx-env/bin/python",
    );
  });

  it("treats an empty config or env value as unset", () => {
    expect(choosePython(undefined, "", "", "/home")).toBe("/home/.agency-agent/mlx-env/bin/python");
  });
});

describe("memoryWarning", () => {
  it("warns when the models do not fit, in GB", () => {
    expect(memoryWarning([150e9, 46.4e9], 64e9)).toBe(
      "Warning: these models total 196.40 GB and this machine has 64.00 GB of memory.",
    );
  });

  it("is silent when they fit", () => {
    expect(memoryWarning([44.9e9], 64e9)).toBeNull();
  });
});

describe("messages", () => {
  /** The two ways the 404 names: the command, and the load route. */
  const startOrLoad = (target: string) =>
    `Start it with: agency local serve ${target}, or load it into this server with ` +
    `POST /v1/agency/load {"model": "${target}"}`;

  it("notServedMessage names the served models, the command, and the load route", () => {
    const chat = "/v1/chat/completions";
    expect(notServedMessage(["a/one", "a/two"], "a/three", chat)).toBe(
      `This server is serving a/one and a/two. It is not serving a/three. ${startOrLoad("mlx:a/three")}`,
    );
    expect(notServedMessage(["a/one"], "a/three", chat)).toBe(
      `This server is serving a/one. It is not serving a/three. ${startOrLoad("mlx:a/three")}`,
    );
    expect(notServedMessage(["a/one", "a/two", "a/four"], "/m/dir", chat)).toBe(
      `This server is serving a/one, a/two and a/four. It is not serving /m/dir. ${startOrLoad("/m/dir")}`,
    );
  });

  it("notServedMessage names the URI prefix the request path needs", () => {
    // A bare repo id on the images path is a diffusers model: sending it to
    // `serve mlx:...` would download the whole repo unfiltered and still not serve.
    expect(notServedMessage(["a/chat"], "Tongyi-MAI/Z-Image-Turbo", "/v1/images/generations")).toBe(
      `This server is serving a/chat. It is not serving Tongyi-MAI/Z-Image-Turbo. ${startOrLoad("diffusers:Tongyi-MAI/Z-Image-Turbo")}`,
    );
    expect(notServedMessage(["a/chat"], "/m/zimage", "/v1/images/generations")).toBe(
      `This server is serving a/chat. It is not serving /m/zimage. ${startOrLoad("/m/zimage")}`,
    );
    // The kind is read from the model, so no other path needs more.
    expect(notServedMessage(["a/chat"], "SmilingWolf/wd", "/v1/vision/tags")).toBe(
      `This server is serving a/chat. It is not serving SmilingWolf/wd. ${startOrLoad("mlx:SmilingWolf/wd")}`,
    );
    expect(notServedMessage(["a/chat"], "mlx/tts", "/v1/audio/speech")).toBe(
      `This server is serving a/chat. It is not serving mlx/tts. ${startOrLoad("mlx:mlx/tts")}`,
    );
  });

  it("pythonMissingMessage shows the venv commands for the default environment", () => {
    const msg = pythonMissingMessage(
      "/usr/bin/python3",
      "/home/me",
      { kind: "cannot-import", module: "mlx_lm" },
      ["mlx_lm", "llguidance"],
    );
    expect(msg).toContain("/usr/bin/python3 cannot import mlx_lm.");
    expect(msg).toContain("python3.12 -m venv /home/me/.agency-agent/mlx-env");
    expect(msg).toContain(
      "/home/me/.agency-agent/mlx-env/bin/pip install mlx-lm==0.31.3 llguidance==1.8.0",
    );
    expect(msg).toContain("set client.mlx.python in agency.json, or AGENCY_MLX_PYTHON,");
    expect(msg).not.toContain("--python");
  });

  it("pythonMissingMessage names llguidance when only it is missing", () => {
    const msg = pythonMissingMessage("/usr/bin/python3", "/home/me", {
      kind: "cannot-import",
      module: "llguidance",
    });
    expect(msg).toContain("/usr/bin/python3 cannot import llguidance.");
    expect(msg).toContain("/home/me/.agency-agent/mlx-env/bin/pip install llguidance==1.8.0");
    expect(msg).not.toContain("venv");
  });

  it("pythonMissingMessage says when the Python itself is not there", () => {
    const msg = pythonMissingMessage("/home/me/.agency-agent/mlx-env/bin/python", "/home/me", {
      kind: "missing",
    });
    expect(msg).toContain("/home/me/.agency-agent/mlx-env/bin/python does not exist.");
    expect(msg).toContain("python3.12 -m venv /home/me/.agency-agent/mlx-env");
  });

  it("pythonMissingMessage shows the pip line for a Python without mlx-audio", () => {
    const msg = pythonMissingMessage("/py/bin/python", "/home/me", {
      kind: "cannot-import",
      module: "mlx_audio",
    });
    expect(msg).toContain("/py/bin/python cannot import mlx_audio.");
    expect(msg).toContain("/home/me/.agency-agent/mlx-env/bin/pip install mlx-audio==0.5.4");
  });

  it("pythonMissingMessage names the image module that failed and installs every image package", () => {
    const msg = pythonMissingMessage("/py/bin/python", "/home/me", {
      kind: "cannot-import",
      module: "diffusers",
    });
    expect(msg).toContain("/py/bin/python cannot import diffusers.");
    expect(msg).toContain(
      "/home/me/.agency-agent/mlx-env/bin/pip install torch==2.14.0 torchvision==0.29.2 diffusers==0.40.0 transformers==5.17.0 accelerate==1.15.0 sentencepiece==0.2.2 protobuf==7.36.2",
    );
    expect(msg).not.toContain("mlx-lm");
    expect(msg).not.toContain("mlx-audio");
  });

  it("pythonMissingMessage creates an environment with only the image packages for an image-only serve", () => {
    const msg = pythonMissingMessage("/py/bin/python", "/home/me", { kind: "missing" }, [
      "torch",
      "diffusers",
      "transformers",
      "accelerate",
    ]);
    expect(msg).toContain("python3.12 -m venv /home/me/.agency-agent/mlx-env");
    expect(msg).toContain(
      "/home/me/.agency-agent/mlx-env/bin/pip install torch==2.14.0 torchvision==0.29.2 diffusers==0.40.0 transformers==5.17.0 accelerate==1.15.0 sentencepiece==0.2.2 protobuf==7.36.2\n",
    );
    expect(msg).not.toContain("mlx-lm");
  });

  it("pythonMissingMessage installs what the planned kinds need", () => {
    const msg = pythonMissingMessage("/py/bin/python", "/home/me", { kind: "missing" }, [
      "mlx_lm",
      "mlx_audio",
    ]);
    expect(msg).toContain(
      "/home/me/.agency-agent/mlx-env/bin/pip install mlx-lm==0.31.3 mlx-audio==0.5.4",
    );
  });
});

describe("waitUntilLoaded", () => {
  it("sends a one-token completion naming the model and resolves when it answers", async () => {
    const calls: { url: string; body: Record<string, unknown> }[] = [];
    const fetchFn = (async (url: string, init: RequestInit) => {
      calls.push({ url, body: JSON.parse(init.body as string) });
      return new Response(JSON.stringify({ choices: [] }), { status: 200 });
    }) as unknown as typeof fetch;
    await waitUntilLoaded(8081, "/m/dir", { fetch: fetchFn });
    expect(calls).toEqual([
      {
        url: "http://127.0.0.1:8081/v1/chat/completions",
        body: { model: "/m/dir", messages: [{ role: "user", content: "hi" }], max_tokens: 1 },
      },
    ]);
  });

  it("probes an embedding process with an embeddings request", async () => {
    const calls: { url: string; body: Record<string, unknown> }[] = [];
    const fetchFn = (async (url: string, init: RequestInit) => {
      calls.push({ url, body: JSON.parse(init.body as string) });
      return new Response(JSON.stringify({ data: [] }), { status: 200 });
    }) as unknown as typeof fetch;
    await waitUntilLoaded(8082, "/m/emb", { fetch: fetchFn, kind: "embedding" });
    expect(calls).toEqual([
      {
        url: "http://127.0.0.1:8082/v1/embeddings",
        body: { model: "/m/emb", input: "hi" },
      },
    ]);
  });

  it("probes a speech process with GET /health, since it speaks once before opening its port", async () => {
    const seen: { url: string; method: string | undefined }[] = [];
    const fetchFn = (async (url: string, init: RequestInit) => {
      seen.push({ url, method: init.method });
      return new Response('{"status":"ok"}', { status: 200 });
    }) as unknown as typeof fetch;
    await waitUntilLoaded(9002, "/m/dir", { fetch: fetchFn, kind: "speech" });
    expect(seen).toEqual([{ url: "http://127.0.0.1:9002/health", method: "GET" }]);
  });

  it("retries while the port is not open yet, then resolves", async () => {
    let n = 0;
    const fetchFn = (async () => {
      n += 1;
      if (n < 3) throw new Error("ECONNREFUSED");
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;
    await waitUntilLoaded(8081, "/m/dir", { fetch: fetchFn, retryMs: 1 });
    expect(n).toBe(3);
  });

  it("stops retrying when told the process is gone", async () => {
    let n = 0;
    const gone = new Promise<string>((resolve) =>
      setTimeout(() => resolve("mlx_lm.server for /m/dir exited with 1"), 15),
    );
    const fetchFn = (async () => {
      n += 1;
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;
    await expect(
      waitUntilLoaded(8081, "/m/dir", { fetch: fetchFn, retryMs: 1, gone }),
    ).rejects.toThrow("mlx_lm.server for /m/dir exited with 1 before it was ready.");
    const after = n;
    await new Promise((r) => setTimeout(r, 10));
    expect(n).toBe(after);
  });

  it("stops waiting on a request still open when the process is gone", async () => {
    const gone = new Promise<string>((resolve) =>
      setTimeout(() => resolve("mlx_lm.server for /m/dir exited with 1"), 15),
    );
    const fetchFn = (() => new Promise<Response>(() => {})) as unknown as typeof fetch;
    await expect(waitUntilLoaded(8081, "/m/dir", { fetch: fetchFn, gone })).rejects.toThrow(
      "mlx_lm.server for /m/dir exited with 1 before it was ready.",
    );
  });

  it("fails with the status and body when the server refuses the request", async () => {
    const fetchFn = (async () =>
      new Response(JSON.stringify({ error: "chat template missing" }), {
        status: 400,
      })) as unknown as typeof fetch;
    await expect(waitUntilLoaded(8081, "/m/dir", { fetch: fetchFn })).rejects.toThrow(
      'mlx_lm.server for /m/dir answered 400 to the readiness request: {"error":"chat template missing"}',
    );
  });
});

describe("checkPython", () => {
  it("ok when `python -c import mlx_lm` exits 0, else says which problem", () => {
    const seen: string[][] = [];
    const exec = (cmd: string, args: string[]) => {
      seen.push([cmd, ...args]);
      return { status: 0 };
    };
    expect(checkPython("/x/python", exec)).toBe("ok");
    expect(seen).toEqual([["/x/python", "-c", "import mlx_lm"]]);
    expect(checkPython("/x/python", () => ({ status: 1 }))).toEqual({
      kind: "cannot-import",
      module: "mlx_lm",
    });
    expect(checkPython("/x/python", () => ({ status: null, error: { code: "ENOENT" } }))).toEqual({
      kind: "missing",
    });
  });

  it("reports a Python that does not exist", () => {
    expect(checkPython("/no/such/python")).toEqual({ kind: "missing" });
  });

  it("checks each module it is asked for, and names the first that fails", () => {
    const asked: string[] = [];
    const exec = (_cmd: string, args: string[]) => {
      asked.push(args[1]);
      return { status: args[1] === "import mlx_audio" ? 1 : 0 };
    };
    expect(checkPython("py", exec, ["mlx_lm", "mlx_audio"])).toEqual({
      kind: "cannot-import",
      module: "mlx_audio",
    });
    expect(asked).toEqual(["import mlx_lm", "import mlx_audio"]);
    expect(checkPython("py", exec, ["mlx_lm"])).toBe("ok");
  });
});

describe("freePort", () => {
  it("returns a port nothing is listening on", async () => {
    const port = await freePort();
    expect(port).toBeGreaterThan(0);
    const again = await freePort();
    expect(again).toBeGreaterThan(0);
  });
});

describe("formatElapsed", () => {
  it("prints seconds, then minutes and seconds", () => {
    expect(formatElapsed(48_400)).toBe("48s");
    expect(formatElapsed(134_000)).toBe("2m 14s");
  });
});

describe("servingBanner", () => {
  it("lists the models and shows the run and agent commands", () => {
    expect(
      servingBanner(8080, [
        { name: "org/a", kind: "chat" },
        { name: "/m/dir", kind: "chat" },
      ]),
    ).toEqual([
      "Serving 2 models on http://127.0.0.1:8080/v1:",
      "  org/a",
      "  /m/dir",
      "",
      "  agency run --local mlx:org/a your.agency",
      "  agency agent --local mlx:org/a",
    ]);
    const dirOnly = servingBanner(8080, [{ name: "/m/dir", kind: "chat" }]);
    expect(dirOnly[0]).toBe("Serving 1 model on http://127.0.0.1:8080/v1:");
    expect(dirOnly[3]).toBe("  agency run --local /m/dir your.agency");
  });

  it("marks image models and shows the generateImageLocal call for the first", () => {
    expect(servingBanner(8080, [{ name: "org/img", kind: "image" }])).toEqual([
      "Serving 1 model on http://127.0.0.1:8080/v1:",
      "  org/img  (images)",
      "",
      "  In Agency code:",
      `    import { generateImageLocal } from "std::image"`,
      `    generateImageLocal("a lighthouse in a storm", "org/img")`,
    ]);
  });

  it("passes a picture in the example for a model that only edits", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "banner-"));
    fs.writeFileSync(
      path.join(dir, "model_index.json"),
      JSON.stringify({ _class_name: "QwenImageEditPlusPipeline" }),
    );
    expect(servingBanner(8080, [{ name: "/m/qwen-edit", kind: "image", dir }]).slice(-1)).toEqual([
      `    generateImageLocal("put a red hat on the cat", "/m/qwen-edit", images: ["cat.png"])`,
    ]);
    safeDeleteDirectoryWithin(os.tmpdir(), dir);
  });

  it("marks speech models and shows the speakLocal call for the first", () => {
    expect(servingBanner(8080, [{ name: "org/tts", kind: "speech" }])).toEqual([
      "Serving 1 model on http://127.0.0.1:8080/v1:",
      "  org/tts  (speech)",
      "",
      "  In Agency code:",
      `    import { speakLocal } from "std::speech"`,
      `    speakLocal("Hello there.", "org/tts")`,
    ]);
  });

  it("suggests a vision function each vision family answers", () => {
    const made: string[] = [];
    const dirWith = (architecture: string) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "banner-"));
      made.push(dir);
      fs.writeFileSync(
        path.join(dir, "config.json"),
        JSON.stringify({ architectures: [architecture] }),
      );
      return dir;
    };
    const tryLine = (model: BannerModel) => servingBanner(8080, [model]).slice(-2);
    expect(tryLine({ name: "org/dino", kind: "vision", dir: dirWith("Dinov2Model") })).toEqual([
      `    import { embedImage } from "std::vision"`,
      `    embedImage("drawing.png", "org/dino")`,
    ]);
    expect(
      tryLine({ name: "org/owl", kind: "vision", dir: dirWith("Owlv2ForObjectDetection") }),
    ).toEqual([
      `    import { detectObjects } from "std::vision"`,
      `    detectObjects("drawing.png", ["cat"], "org/owl")`,
    ]);
    // The ONNX tagger has no config.json, and tags.
    const tagger = fs.mkdtempSync(path.join(os.tmpdir(), "banner-"));
    expect(tryLine({ name: "org/tagger", kind: "vision", dir: tagger })).toEqual([
      `    import { tagImage } from "std::vision"`,
      `    tagImage("drawing.png", "org/tagger")`,
    ]);
    for (const dir of made) {
      safeDeleteDirectoryWithin(os.tmpdir(), dir);
    }
    safeDeleteDirectoryWithin(os.tmpdir(), tagger);
  });

  it("marks embedding models and shows the memory config for the first", () => {
    expect(
      servingBanner(8080, [
        { name: "org/a", kind: "chat" },
        { name: "org/emb", kind: "embedding" },
      ]),
    ).toEqual([
      "Serving 2 models on http://127.0.0.1:8080/v1:",
      "  org/a",
      "  org/emb  (embeddings)",
      "",
      "  agency run --local mlx:org/a your.agency",
      "  agency agent --local mlx:org/a",
      "",
      "  For memory, set in agency.json:",
      '    "memory": { "dir": ".agency-memory", "embeddings": { "model": "org/emb", "provider": "mlx" } }',
    ]);
    expect(servingBanner(8080, [{ name: "org/emb", kind: "embedding" }])).toEqual([
      "Serving 1 model on http://127.0.0.1:8080/v1:",
      "  org/emb  (embeddings)",
      "",
      "  For memory, set in agency.json:",
      '    "memory": { "dir": ".agency-memory", "embeddings": { "model": "org/emb", "provider": "mlx" } }',
    ]);
  });
});

describe("serveTargets", () => {
  let dir: string;
  let cacheDir: string;
  let spawned: string[][];
  let killed: number;
  let log: string[];
  let deps: ServeDeps;
  const CHAT_CONFIG = JSON.stringify({ architectures: ["Qwen3ForCausalLM"] });
  const IMAGE_INDEX = JSON.stringify({ _class_name: "ZImagePipeline" });

  /** The config.json that says what a fixture model is, so `serve` reads
   *  its kind from the files the way a real download's would be read. */
  const CONFIG_FOR_KIND: Record<string, string> = {
    chat: CHAT_CONFIG,
    embedding: JSON.stringify({ architectures: ["Qwen3Model"] }),
    speech: JSON.stringify({ model_type: "qwen3_tts", tts_model_type: "custom_voice" }),
    vision: JSON.stringify({ architectures: ["Florence2ForConditionalGeneration"] }),
  };

  /** A downloaded model under <cacheDir>/mlx with a complete record. */
  function recordedModel(repo: string, complete: boolean, kind: string = "chat"): string {
    const model = path.join(cacheDir, "mlx", repo.replace("/", "--"));
    const config = CONFIG_FOR_KIND[kind];
    fs.mkdirSync(model, { recursive: true });
    fs.writeFileSync(path.join(model, "config.json"), config);
    fs.writeFileSync(path.join(model, "model.safetensors"), "xxxxxxxx");
    fs.writeFileSync(
      path.join(model, ".agency-model.json"),
      JSON.stringify({
        repo,
        revision: "abc",
        files: {
          "config.json": { size: config.length, complete: true },
          "model.safetensors": { size: 600e6, complete },
        },
      }),
    );
    return model;
  }

  /** A downloaded diffusers model under <cacheDir>/diffusers with a
   *  complete record. */
  function diffusersModel(repo: string): string {
    const model = path.join(cacheDir, "diffusers", repo.replace("/", "--"));
    fs.mkdirSync(path.join(model, "transformer"), { recursive: true });
    fs.writeFileSync(path.join(model, "model_index.json"), IMAGE_INDEX);
    fs.writeFileSync(path.join(model, "transformer", "model.safetensors"), "xxxxxxxx");
    fs.writeFileSync(
      path.join(model, ".agency-model.json"),
      JSON.stringify({
        repo,
        revision: "abc",
        files: {
          "model_index.json": { size: IMAGE_INDEX.length, complete: true },
          "transformer/model.safetensors": { size: 600e6, complete: true },
        },
      }),
    );
    return model;
  }

  /** A process that never exits on its own. `killed` counts the processes
   *  told to stop, once each: one that ignores SIGTERM is sent SIGKILL
   *  too, and that is not a second process. */
  function fakeChild(): Child & { exit: (code: number | null) => void } {
    const listeners: ((code: number | null, signal: NodeJS.Signals | null) => void)[] = [];
    let told = false;
    return {
      on: (_ev, cb) => listeners.push(cb),
      kill: (signal?: NodeJS.Signals) => {
        if (!told) {
          told = true;
          killed += 1;
        }
        // SIGTERM is ignored. SIGKILL is not a request.
        if (signal === "SIGKILL") {
          listeners.forEach((cb) => cb(null, "SIGKILL"));
        }
      },
      exit: (code) => listeners.forEach((cb) => cb(code, null)),
    };
  }

  beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "serve-")));
    cacheDir = path.join(dir, "models");
    spawned = [];
    killed = 0;
    log = [];
    let next = 9000;
    deps = {
      spawn: (python, args) => {
        spawned.push([python, ...args]);
        return fakeChild();
      },
      fetch: (async () => new Response("{}", { status: 200 })) as unknown as typeof fetch,
      exec: () => ({ status: 0 }),
      totalmem: () => 1e9,
      availableMemory: async () => ({ available: 1e12, total: 1e12 }),
      wait: async () => {},
      log: (line) => log.push(line),
      freePort: async () => next++,
      cacheDir,
      home: "/home/me",
      env: {},
      configuredPython: undefined,
      probeLlamaServer: () => ({ fits: true, deviceFreeMiB: null }),
      adaptersDir: null,
      controlnetsDir: null,
      useColor: false,
    };
  });

  afterEach(() => {
    safeDeleteDirectoryWithin(os.tmpdir(), dir);
  });

  function visionChatModel(): string {
    const model = recordedModel("org/vlm", true);
    fs.writeFileSync(
      path.join(model, "config.json"),
      JSON.stringify({ architectures: ["Qwen3_5ForConditionalGeneration"] }),
    );
    return model;
  }

  it("selects vision chat only with the flag and preserves model identity", async () => {
    const model = visionChatModel();
    const text = await serveFrom([model], { port: 0 }, deps);
    await text.close();
    expect(spawned[0][1]).toMatch(/mlxChatServer.py$/);
    const vision = await serveFrom([], { port: 0, vlm: [model] }, deps);
    try {
      expect(vision.models).toEqual([model]);
      expect(spawned[1][1]).toMatch(/mlxVlmServer.py$/);
      expect(spawned[1].slice(2, 4)).toEqual(["--model", model]);
      expect(spawned[1]).not.toContain("--prefill-step-size");
      expect(log.join("\n")).toContain("(chat with images)");
    } finally {
      await vision.close();
    }
  });

  it("serves text and vision chat together and checks both dependencies", async () => {
    visionChatModel();
    recordedModel("org/text", true);
    const calls: string[] = [];
    deps.exec = (_python, args) => {
      calls.push(args.join(" "));
      return { status: 0 };
    };
    const handle = await serveFrom(
      ["mlx:org/text"],
      { port: 0, vlm: ["mlx:org/vlm"], hedgeLimit: 2 },
      deps,
    );
    try {
      expect(handle.models).toEqual(["org/text", "org/vlm"]);
      expect(calls.join("\n")).toContain("import mlx_vlm");
      expect(calls.join("\n")).toContain("import mlx_lm");
      expect(calls.join("\n")).toContain("import llguidance");
    } finally {
      await handle.close();
    }
  });

  it("refuses unsupported architectures before spawning", async () => {
    const model = recordedModel("org/vlm", true);
    await expect(serveFrom([], { vlm: [model] }, deps)).rejects.toThrow("has been tested with");
    expect(spawned).toEqual([]);
  });

  it("refuses reply limits and drafts on vision chat", async () => {
    const model = visionChatModel();
    await expect(
      serveTargets([{ model, vlm: true, hedgeLimit: 2 }], { port: 0 }, deps),
    ).rejects.toThrow("hedgeLimit is not taken by mlx_vlm.server");
    await expect(
      serveTargets([{ model, vlm: true, draft: model }], { port: 0 }, deps),
    ).rejects.toThrow("draft is not taken by mlx_vlm.server");
    expect(spawned).toEqual([]);
  });

  it("refuses a context ceiling on an MLX model, whose cache grows as it goes", async () => {
    const model = recordedModel("org/a", true);
    await expect(serveTargets([{ model, maxContext: 8192 }], { port: 0 }, deps)).rejects.toThrow(
      "maxContext is not taken by mlx_lm.server",
    );
    expect(spawned).toEqual([]);
  });

  it("names the vision runtime when startup fails and kills its child", async () => {
    visionChatModel();
    deps.spawn = () => {
      const child = fakeChild();
      setTimeout(() => child.exit(1), 5);
      return child;
    };
    deps.fetch = (async () => {
      throw new Error("ECONNREFUSED");
    }) as typeof fetch;
    await expect(serveFrom([], { vlm: ["mlx:org/vlm"], port: 0 }, deps)).rejects.toThrow(
      "mlx_vlm.server for org/vlm exited with 1 before it was ready.",
    );
    expect(killed).toBe(1);
  });

  it("refuses a non-chat model for the vision runtime", async () => {
    const model = recordedModel("org/embed", true, "embedding");
    await expect(serveFrom([], { vlm: [model] }, deps)).rejects.toThrow("embedding");
    await expect(serveFrom([], { vlm: ["z-image-turbo"] }, deps)).rejects.toThrow("image");
    expect(spawned).toEqual([]);
  });

  it("reports missing or incompatible vision dependencies before spawning", async () => {
    const model = visionChatModel();
    deps.exec = () => ({ status: 1 });
    await expect(serveFrom([], { vlm: [model] }, deps)).rejects.toThrow(
      "mlx-vlm==0.7.0 mlx-audio==0.5.4",
    );
    deps.exec = (_python, args) => ({ status: args[1].startsWith("import ") ? 0 : 1 });
    await expect(serveFrom([], { vlm: [model] }, deps)).rejects.toThrow("other than 0.7.0");
    expect(spawned).toEqual([]);
  });

  it("checks the pinned vision runtime version", () => {
    expect(
      checkPython(
        "/python",
        (_python, args) => ({ status: args[1].startsWith("import mlx_vlm") ? 0 : 1 }),
        ["mlx_vlm"],
      ),
    ).toEqual({ kind: "wrong-version", module: "mlx_vlm" });
    expect(
      pythonMissingMessage("/python", "/home/me", { kind: "wrong-version", module: "mlx_vlm" }),
    ).toContain("mlx-vlm==0.7.0 mlx-audio==0.5.4");
  });

  it("drafts for the model an option was written after, and counts that draft's memory once", async () => {
    recordedModel("org/a", true);
    recordedModel("org/b", true);
    const d = recordedModel("org/d", true);
    const handle = await serveFrom(
      ["mlx:org/a", "mlx:org/b"],
      { port: 0, options: { "mlx:org/a": { draft: "mlx:org/d", draftTokens: 3 } } },
      deps,
    );
    expect(spawned[0].slice(-4)).toEqual(["--draft-model", d, "--num-draft-tokens", "3"]);
    expect(spawned[1]).not.toContain("--draft-model");
    // Two 0.6 GB models plus the 0.6 GB draft loaded by one of them, on a
    // 1 GB machine.
    expect(log[0]).toBe(
      "Warning: these models total 1.80 GB and this machine has 1.00 GB of memory.",
    );
    expect(log).toContain("Drafting for org/a with org/d (0.60 GB)");
    await handle.close();
  });

  it("refuses a draft for a model that is not a chat model, and a draft that is not one", async () => {
    diffusersModel("org/img");
    recordedModel("org/a", true);
    recordedModel("org/tts", true, "speech");
    await expect(
      serveFrom(
        ["diffusers:org/img"],
        { port: 0, options: { "diffusers:org/img": { draft: "mlx:org/a" } } },
        deps,
      ),
    ).rejects.toThrow("draft is not taken by the image server for org/img (diffusers:org/img).");
    await expect(
      serveFrom(
        ["mlx:org/a"],
        { port: 0, options: { "mlx:org/a": { draft: "mlx:org/tts" } } },
        deps,
      ),
    ).rejects.toThrow(
      "mlx:org/tts is a speech model, not a chat model. Serve it with: agency local serve mlx:org/tts",
    );
    expect(spawned).toEqual([]);
  });

  it("resolves, warns, starts one process per model, waits, then opens the door", async () => {
    const a = recordedModel("org/a", true);
    const b = recordedModel("org/b", true);
    const handle = await serveFrom(["mlx:org/a", "mlx:org/b"], { port: 0 }, deps);
    expect(spawned[0][1].endsWith("/lib/cli/mlxChatServer.py")).toBe(true);
    expect(spawned[1][1].endsWith("/lib/cli/mlxChatServer.py")).toBe(true);
    expect(spawned.map((args) => [args[0], ...args.slice(2)])).toEqual([
      [
        "/home/me/.agency-agent/mlx-env/bin/python",
        "--model",
        a,
        "--host",
        "127.0.0.1",
        "--port",
        "9000",
        "--max-tokens",
        "16384",
        "--prompt-cache-bytes",
        "62500000",
        "--prefill-step-size",
        "2048",
        "--log-level",
        "INFO",
      ],
      [
        "/home/me/.agency-agent/mlx-env/bin/python",
        "--model",
        b,
        "--host",
        "127.0.0.1",
        "--port",
        "9001",
        "--max-tokens",
        "16384",
        "--prompt-cache-bytes",
        "62500000",
        "--prefill-step-size",
        "2048",
        "--log-level",
        "INFO",
      ],
    ]);
    expect(log[0]).toBe(
      "Warning: these models total 1.20 GB and this machine has 1.00 GB of memory.",
    );
    expect(log[1]).toBe("Loading org/a (0.60 GB)…");
    expect(log[2]).toMatch(/^ {2}ready in \d+s$/);
    expect(log[5]).toBe(`Serving 2 models on http://127.0.0.1:${handle.port}/v1:`);
    expect(handle.models).toEqual(["org/a", "org/b"]);
    const res = await fetch(`http://127.0.0.1:${handle.port}/v1/models`);
    expect((await res.json()).data.map((m: { id: string }) => m.id)).toEqual(["org/a", "org/b"]);
    await handle.close();
    expect(killed).toBe(2);
  });

  it("serves an embedding model with the embedding server, probed on /v1/embeddings", async () => {
    const a = recordedModel("org/a", true);
    const emb = recordedModel("org/emb", true, "embedding");
    const probes: string[] = [];
    deps.fetch = (async (url: string) => {
      probes.push(url);
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;
    const handle = await serveFrom(["mlx:org/a"], { port: 0, embedding: ["mlx:org/emb"] }, deps);
    expect(spawned.length).toBe(2);
    expect(spawned[0][1].endsWith("/lib/cli/mlxChatServer.py")).toBe(true);
    expect(spawned[0].slice(2, 4)).toEqual(["--model", a]);
    expect(spawned[1][1].endsWith("/lib/cli/mlxEmbedServer.py")).toBe(true);
    expect(spawned[1].slice(2)).toEqual([
      "--model",
      emb,
      "--host",
      "127.0.0.1",
      "--port",
      "9001",
      "--max-length",
      "8192",
    ]);
    expect(probes).toEqual([
      "http://127.0.0.1:9000/v1/chat/completions",
      "http://127.0.0.1:9001/v1/embeddings",
    ]);
    expect(handle.models).toEqual(["org/a", "org/emb"]);
    expect(log).toContain("  org/emb  [mlx]  (embeddings)");
    expect(log).toContain(
      '    "memory": { "dir": ".agency-memory", "embeddings": { "model": "org/emb", "provider": "mlx" } }',
    );
    await handle.close();
  });

  it("refuses a catalog chat model passed with --embedding, before looking for its files", async () => {
    await expect(
      serveFrom([], { port: 0, embedding: ["qwen3-coder-next-mlx"] }, deps),
    ).rejects.toThrow(
      "qwen3-coder-next-mlx is a chat model, not an embedding model. Serve it with: agency local serve qwen3-coder-next-mlx",
    );
    expect(spawned).toEqual([]);
  });

  it("refuses an empty plan", async () => {
    await expect(serveFrom([], { port: 0 }, deps)).rejects.toThrow("Name at least one model");
  });

  it("serves a model directory under the name run --local sends", async () => {
    const model = path.join(dir, "snapshot");
    fs.mkdirSync(model);
    fs.writeFileSync(path.join(model, "config.json"), CHAT_CONFIG);
    fs.writeFileSync(path.join(model, "model.safetensors"), "");
    const handle = await serveFrom(
      [model],
      { port: 0, maxTokens: 4096, python: "/my/python" },
      deps,
    );
    expect(spawned[0]).toContain("/my/python");
    expect(spawned[0]).toContain("4096");
    expect(handle.models).toEqual([model]);
    expect(log.some((l) => l.startsWith("Warning"))).toBe(false);
    await handle.close();
  });

  /** A Hugging Face cache under the models directory, as another tool wrote it. */
  function hubModel(repo: string, sha: string): string {
    const folder = path.join(cacheDir, `models--${repo.replace("/", "--")}`);
    const snapshot = path.join(folder, "snapshots", sha);
    fs.mkdirSync(snapshot, { recursive: true });
    fs.writeFileSync(path.join(snapshot, "config.json"), CHAT_CONFIG);
    fs.writeFileSync(path.join(snapshot, "model.safetensors"), "xxxxxxxx");
    fs.mkdirSync(path.join(folder, "refs"), { recursive: true });
    fs.writeFileSync(path.join(folder, "refs", "main"), sha);
    return snapshot;
  }

  it("serves a model in a Hugging Face cache under its repo id", async () => {
    const snapshot = hubModel("org/hub", "abc123");
    const handle = await serveFrom(["mlx:org/hub"], { port: 0 }, deps);
    // The process starts on the snapshot, but the model is named by its repo
    // id, which is what `run --local mlx:org/hub` sends.
    expect(spawned[0]).toContain(snapshot);
    expect(handle.models).toEqual(["org/hub"]);
    await handle.close();
  });

  it("serves a pinned revision that is not the one refs/main names", async () => {
    hubModel("org/hub", "abc123");
    const older = path.join(cacheDir, "models--org--hub", "snapshots", "def456");
    fs.mkdirSync(older, { recursive: true });
    fs.writeFileSync(path.join(older, "config.json"), CHAT_CONFIG);
    fs.writeFileSync(path.join(older, "model.safetensors"), "xxxxxxxx");
    const handle = await serveFrom(["mlx:org/hub@def456"], { port: 0 }, deps);
    expect(spawned[0]).toContain(older);
    await handle.close();
  });

  it("refuses a pinned revision the cache does not hold", async () => {
    hubModel("org/hub", "abc123");
    await expect(serveFrom(["mlx:org/hub@ffffff"], { port: 0 }, deps)).rejects.toThrow(
      /holds org\/hub at abc123, and you asked for ffffff/,
    );
  });

  it("refuses a catalog GGUF model that is not downloaded, without downloading it", async () => {
    await expect(serveFrom(["smollm2-135m"], {}, deps)).rejects.toThrow(
      "smollm2-135m is not downloaded. Run:\n  agency local download smollm2-135m",
    );
    expect(fs.readdirSync(dir)).not.toContain("gguf");
  });

  it("refuses a model that is not downloaded, or only partly", async () => {
    await expect(serveFrom(["mlx:org/missing"], {}, deps)).rejects.toThrow(
      "org/missing is not downloaded. Run:\n  agency local download mlx:org/missing",
    );
    recordedModel("org/half", false);
    await expect(serveFrom(["mlx:org/half"], {}, deps)).rejects.toThrow(
      "org/half is not downloaded. Run:\n  agency local download mlx:org/half",
    );
    expect(spawned).toEqual([]);
  });

  it("refuses a Python without mlx_lm, or without a Python, before starting anything", async () => {
    recordedModel("org/a", true);
    await expect(
      serveFrom(["mlx:org/a"], {}, { ...deps, exec: () => ({ status: 1 }) }),
    ).rejects.toThrow(/cannot import mlx_lm/);
    await expect(
      serveFrom(
        ["mlx:org/a"],
        {},
        { ...deps, exec: () => ({ status: null, error: { code: "ENOENT" } }) },
      ),
    ).rejects.toThrow("/home/me/.agency-agent/mlx-env/bin/python does not exist.");
    expect(spawned).toEqual([]);
  });

  it("refuses a pinned revision the record does not match, and keeps the pin in the command", async () => {
    const model = recordedModel("org/a", true);
    await expect(serveFrom(["mlx:org/a@9c1f0a2"], {}, deps)).rejects.toThrow(
      `${model} holds org/a at abc, and you asked for 9c1f0a2. Run:\n  agency local download mlx:org/a@9c1f0a2`,
    );
    await expect(serveFrom(["mlx:org/b@abc"], {}, deps)).rejects.toThrow(
      "org/b is not downloaded. Run:\n  agency local download mlx:org/b@abc",
    );
    const handle = await serveFrom(["mlx:org/a@ab"], { port: 0 }, deps);
    expect(handle.models).toEqual(["org/a"]);
    await handle.close();
  });

  it("refuses the same model twice", async () => {
    recordedModel("org/a", true);
    await expect(serveFrom(["mlx:org/a", "mlx:org/a"], {}, deps)).rejects.toThrow(
      "org/a is named twice.",
    );
  });

  it("stops everything when a process exits before it is ready", async () => {
    recordedModel("org/a", true);
    recordedModel("org/b", true);
    const children: ReturnType<typeof fakeChild>[] = [];
    const failing: ServeDeps = {
      ...deps,
      spawn: () => {
        const child = fakeChild();
        children.push(child);
        if (children.length === 2) {
          setTimeout(() => child.exit(1), 5);
        }
        return child;
      },
      fetch: (async (url: string) => {
        if (url.includes(":9000/")) return new Response("{}", { status: 200 });
        throw new Error("ECONNREFUSED");
      }) as unknown as typeof fetch,
    };
    await expect(serveFrom(["mlx:org/a", "mlx:org/b"], { port: 0 }, failing)).rejects.toThrow(
      "mlx_lm.server for org/b exited with 1 before it was ready.",
    );
    expect(killed).toBe(2);
  });

  it("stops everything when an earlier process dies while a later one is loading", async () => {
    recordedModel("org/a", true);
    recordedModel("org/b", true);
    const children: ReturnType<typeof fakeChild>[] = [];
    const failing: ServeDeps = {
      ...deps,
      spawn: () => {
        const child = fakeChild();
        children.push(child);
        return child;
      },
      fetch: (async (url: string) => {
        if (url.includes(":9000/")) return new Response("{}", { status: 200 });
        // b never answers; a dies meanwhile.
        setTimeout(() => children[0].exit(9), 5);
        return new Promise<Response>(() => {});
      }) as unknown as typeof fetch,
    };
    await expect(serveFrom(["mlx:org/a", "mlx:org/b"], { port: 0 }, failing)).rejects.toThrow(
      "mlx_lm.server for org/a exited with 9 before it was ready.",
    );
    // Only b is told to stop: a had already exited.
    expect(killed).toBe(1);
  });

  it("does not report a child that exits just before close(), as on Ctrl-C", async () => {
    recordedModel("org/a", true);
    let child: ReturnType<typeof fakeChild> | undefined;
    const handle = await serveFrom(
      ["mlx:org/a"],
      { port: 0 },
      {
        ...deps,
        spawn: () => {
          child = fakeChild();
          return child;
        },
      },
    );
    child!.exit(130);
    await handle.close();
    const outcome = await Promise.race([
      handle.failure,
      new Promise<string>((r) => setTimeout(() => r("quiet"), 400)),
    ]);
    expect(outcome).toBe("quiet");
  });

  it("reports a process that dies after it was ready, and stays quiet after close", async () => {
    recordedModel("org/a", true);
    let child: ReturnType<typeof fakeChild> | undefined;
    const handle = await serveFrom(
      ["mlx:org/a"],
      { port: 0 },
      {
        ...deps,
        spawn: () => {
          child = fakeChild();
          return child;
        },
      },
    );
    child!.exit(137);
    expect(await handle.failure).toBe("mlx_lm.server for org/a exited with 137.");
    await handle.close();
  });

  it("serves a speech model with the speech server, probed on /health", async () => {
    const tts = recordedModel("org/tts", true, "speech");
    const probes: string[] = [];
    const imports: string[] = [];
    deps.fetch = (async (url: string) => {
      probes.push(url);
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;
    deps.exec = (_cmd, args) => {
      imports.push(args[1]);
      return { status: 0 };
    };
    const handle = await serveFrom([], { port: 0, speech: ["mlx:org/tts"] }, deps);
    expect(imports).toEqual(["import mlx_audio"]);
    expect(spawned.length).toBe(1);
    expect(spawned[0][1].endsWith("/lib/cli/mlxSpeechServer.py")).toBe(true);
    expect(spawned[0].slice(2)).toEqual([
      "--model",
      tts,
      "--host",
      "127.0.0.1",
      "--port",
      "9000",
      "--models-dir",
      cacheDir,
    ]);
    expect(probes).toEqual(["http://127.0.0.1:9000/health"]);
    expect(handle.models).toEqual(["org/tts"]);
    expect(log).toContain("  org/tts  [mlx]  (speech)");
    await handle.close();
  });

  it("serves a diffusers model with the image server, probed on /health, importing only image modules", async () => {
    const img = diffusersModel("org/img");
    const probes: string[] = [];
    const imports: string[] = [];
    deps.fetch = (async (url: string) => {
      probes.push(url);
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;
    deps.exec = (_cmd, args) => {
      imports.push(args[1]);
      return { status: 0 };
    };
    const handle = await serveFrom([], { port: 0, image: ["diffusers:org/img"] }, deps);
    expect(imports).toEqual([
      "import torch",
      "import torchvision",
      "import diffusers",
      "import transformers",
      "import accelerate",
    ]);
    expect(spawned[0][1].endsWith("/lib/cli/diffusersImageServer.py")).toBe(true);
    expect(spawned[0].slice(2)).toEqual(["--model", img, "--host", "127.0.0.1", "--port", "9000"]);
    expect(probes).toEqual(["http://127.0.0.1:9000/health"]);
    expect(log).toContain("Loading org/img (0.60 GB)…");
    expect(log).toContain("  org/img  [diffusers]  (images)");
    await handle.close();
  });

  it("serves a tagger with the vision server, importing onnxruntime alone, and Florence-2 with torch", async () => {
    const tagger = path.join(cacheDir, "mlx", "org--tagger");
    fs.mkdirSync(tagger, { recursive: true });
    fs.writeFileSync(path.join(tagger, "model.onnx"), "onnx");
    fs.writeFileSync(path.join(tagger, "selected_tags.csv"), "tag_id,name");
    fs.writeFileSync(path.join(tagger, "config.json"), "{}");
    fs.writeFileSync(path.join(tagger, "model.safetensors"), "x");
    fs.writeFileSync(
      path.join(tagger, ".agency-model.json"),
      JSON.stringify({ repo: "org/tagger", revision: "abc", files: {} }),
    );
    const florence = recordedModel("org/florence", true, "vision");
    const probes: string[] = [];
    const imports: string[] = [];
    deps.fetch = (async (url: string) => {
      probes.push(url);
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;
    deps.exec = (_cmd, args) => {
      imports.push(args[1]);
      return { status: 0 };
    };
    const handle = await serveFrom(["mlx:org/tagger", "mlx:org/florence"], { port: 0 }, deps);
    expect(imports).toEqual(["import onnxruntime", "import torch", "import transformers"]);
    expect(spawned[0][1].endsWith("/lib/cli/visionServer.py")).toBe(true);
    expect(spawned[0].slice(2)).toEqual([
      "--model",
      tagger,
      "--host",
      "127.0.0.1",
      "--port",
      "9000",
    ]);
    expect(spawned[1].slice(2)).toEqual([
      "--model",
      florence,
      "--host",
      "127.0.0.1",
      "--port",
      "9001",
    ]);
    expect(probes).toEqual(["http://127.0.0.1:9000/health", "http://127.0.0.1:9001/health"]);
    expect(log).toContain("  org/tagger  [mlx]  (vision)");
    expect(log).toContain(`    tagImage("drawing.png", "org/tagger")`);
    await handle.close();
  });

  it("hands the adapters folder to an image server, and to no other kind", async () => {
    const img = diffusersModel("org/img");
    recordedModel("org/a", true);
    deps.adaptersDir = "/home/me/adapters";
    const handle = await serveFrom(["diffusers:org/img", "mlx:org/a"], { port: 0 }, deps);
    expect(spawned[0].slice(2)).toEqual([
      "--model",
      img,
      "--host",
      "127.0.0.1",
      "--port",
      "9000",
      "--adapters-dir",
      "/home/me/adapters",
    ]);
    expect(spawned[1]).not.toContain("--adapters-dir");
    await handle.close();
  });

  it("refuses to serve a ControlNet, naming where it is loaded from", async () => {
    await expect(serveFrom(["controlnet-scribble-sdxl"], { port: 0 }, deps)).rejects.toThrow(
      "controlnet-scribble-sdxl is a ControlNet, which is not served: an SDXL image server loads it from client.controlnetsDir when a request names it. Serve the image model instead.",
    );
    const dir = path.join(cacheDir, "cn");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "config.json"),
      JSON.stringify({ _class_name: "ControlNetModel" }),
    );
    fs.writeFileSync(path.join(dir, "diffusion_pytorch_model.safetensors"), "x");
    await expect(serveFrom([dir], { port: 0 }, deps)).rejects.toThrow(
      `${dir} is a ControlNet directory, which is not served`,
    );
    expect(spawned).toEqual([]);
  });

  it("serves a diffusers model named without a flag, reading its kind from its files", async () => {
    const img = diffusersModel("org/img");
    const handle = await serveFrom(["diffusers:org/img"], { port: 0 }, deps);
    expect(spawned[0][1].endsWith("/lib/cli/diffusersImageServer.py")).toBe(true);
    expect(spawned[0].slice(2)).toEqual(["--model", img, "--host", "127.0.0.1", "--port", "9000"]);
    expect(log).toContain("  org/img  [diffusers]  (images)");
    await handle.close();
  });

  /** A model directory whose files match no kind rule. */
  function mysteryModel(): string {
    const model = path.join(cacheDir, "mystery");
    fs.mkdirSync(model, { recursive: true });
    fs.writeFileSync(path.join(model, "config.json"), "{}");
    fs.writeFileSync(path.join(model, "model.safetensors"), "xxxxxxxx");
    return model;
  }

  it("refuses a directory whose files say nothing, naming the config entries that say it", async () => {
    const model = mysteryModel();
    const refusal = serveFrom([model], { port: 0 }, deps);
    await expect(refusal).rejects.toThrow(
      `agency cannot tell from its files what kind of model ${model} is.`,
    );
    await expect(refusal).rejects.toThrow(`{"model": "${model}", "kind": "embedding"}`);
    await expect(refusal).rejects.not.toThrow("download --kind");
    expect(spawned).toEqual([]);
  });

  it("takes the kind from a flag when the files say nothing", async () => {
    const model = mysteryModel();
    const handle = await serveFrom([], { port: 0, embedding: [model] }, deps);
    expect(spawned[0][1].endsWith("/lib/cli/mlxEmbedServer.py")).toBe(true);
    await handle.close();
  });

  it("takes the kind from a flag over the files, which can be wrong", async () => {
    // An embedding model whose config names a ForCausalLM class, which the
    // file rules read as chat.
    recordedModel("org/emb-causal", true);
    const handle = await serveFrom([], { port: 0, embedding: ["mlx:org/emb-causal"] }, deps);
    expect(spawned[0][1].endsWith("/lib/cli/mlxEmbedServer.py")).toBe(true);
    await handle.close();
  });

  it("refuses a kind the catalog disagrees with", async () => {
    await expect(serveFrom([], { port: 0, image: ["qwen3-tts-mlx"] }, deps)).rejects.toThrow(
      "qwen3-tts-mlx is a speech model, not an image model. Serve it with: agency local serve qwen3-tts-mlx",
    );
    expect(spawned).toEqual([]);
  });

  it("asks for mlx_lm and llguidance for a chat model, and mlx_audio for speech", async () => {
    recordedModel("org/a", true);
    recordedModel("org/tts", true, "speech");
    const imports: string[] = [];
    deps.exec = (_cmd, args) => {
      imports.push(args[1]);
      return { status: 0 };
    };
    const handle = await serveFrom(["mlx:org/a"], { port: 0, speech: ["mlx:org/tts"] }, deps);
    expect(imports).toEqual(["import mlx_lm", "import llguidance", "import mlx_audio"]);
    await handle.close();
  });

  it("refuses a chat model given the kind speech, and a speech model given the kind embedding", async () => {
    await expect(
      serveFrom([], { port: 0, speech: ["qwen3-coder-next-mlx"] }, deps),
    ).rejects.toThrow(
      "qwen3-coder-next-mlx is a chat model, not a speech model. Serve it with: agency local serve qwen3-coder-next-mlx",
    );
    await expect(serveFrom([], { port: 0, embedding: ["qwen3-tts-mlx"] }, deps)).rejects.toThrow(
      "qwen3-tts-mlx is a speech model, not an embedding model. Serve it with: agency local serve qwen3-tts-mlx",
    );
    expect(spawned).toEqual([]);
  });

  it("names the speech server when it exits before it is ready", async () => {
    recordedModel("org/tts", true, "speech");
    const failing: ServeDeps = {
      ...deps,
      spawn: () => {
        const child = fakeChild();
        setTimeout(() => child.exit(1), 5);
        return child;
      },
      fetch: (async () => {
        throw new Error("ECONNREFUSED");
      }) as unknown as typeof fetch,
    };
    await expect(serveFrom([], { port: 0, speech: ["mlx:org/tts"] }, failing)).rejects.toThrow(
      "the speech server for org/tts exited with 1 before it was ready.",
    );
  });

  /** Dependencies whose processes exit when they are told to stop, as
   *  real ones do, so `unload` can wait for the exit. */
  function exitingDeps(): ServeDeps {
    return {
      ...deps,
      spawn: (python, args) => {
        spawned.push([python, ...args]);
        const listeners: ((code: number | null, signal: NodeJS.Signals | null) => void)[] = [];
        return {
          on: (_ev, cb) => listeners.push(cb),
          kill: () => {
            killed += 1;
            listeners.forEach((cb) => cb(null, "SIGTERM"));
          },
        };
      },
    };
  }

  describe("serveTargets from entries", () => {
    function argsFor(repo: string): string[] {
      const dir = path.join(cacheDir, "mlx", repo.replace("/", "--"));
      const found = spawned.find((args) => args.includes(dir));
      if (found === undefined) {
        throw new Error(`nothing spawned for ${repo}`);
      }
      return found;
    }

    it("gives each model its own reply limits", async () => {
      recordedModel("org/a", true);
      recordedModel("org/b", true);
      const handle = await serveTargets(
        [{ model: "mlx:org/a", hedgeLimit: 5 }, { model: "mlx:org/b" }],
        { port: 0 },
        deps,
      );
      try {
        const a = argsFor("org/a");
        expect(a[a.indexOf("--hedge-limit") + 1]).toBe("5");
        expect(argsFor("org/b")).not.toContain("--hedge-limit");
      } finally {
        await handle.close();
      }
    });

    it("shows each model's backend in the banner", async () => {
      recordedModel("org/chat", true);
      const handle = await serveTargets([{ model: "mlx:org/chat" }], { port: 0 }, deps);
      try {
        const line = log.find((entry) => entry.includes("  org/chat"));
        expect(line).toContain("[mlx]");
      } finally {
        await handle.close();
      }
    });

    it("refuses llama-cpp for an MLX repo", async () => {
      recordedModel("org/a", true);
      await expect(
        serveTargets([{ model: "mlx:org/a", backend: "llama-cpp" }], { port: 0 }, deps),
      ).rejects.toThrow(/mlx:org\/a[\s\S]*"mlx"/);
      expect(spawned).toEqual([]);
    });

    it("refuses reply limits on a model that isn't an mlx_lm chat model", async () => {
      recordedModel("org/voice", true, "speech");
      await expect(
        serveTargets([{ model: "mlx:org/voice", hedgeLimit: 2 }], { port: 0 }, deps),
      ).rejects.toThrow(/hedgeLimit[\s\S]*org\/voice/);
      const vision = visionChatModel();
      await expect(
        serveTargets([{ model: vision, vlm: true, hedgeLimit: 2 }], { port: 0 }, deps),
      ).rejects.toThrow(/hedgeLimit/);
      expect(spawned).toEqual([]);
    });

    it("refuses vlm on a model that isn't an MLX chat model", async () => {
      recordedModel("org/voice", true, "speech");
      await expect(
        serveTargets([{ model: "mlx:org/voice", vlm: true }], { port: 0 }, deps),
      ).rejects.toThrow(/speech model/);
    });

    it("refuses draft on a model that isn't a chat model", async () => {
      recordedModel("org/voice", true, "speech");
      recordedModel("org/small", true);
      await expect(
        serveTargets([{ model: "mlx:org/voice", draft: "mlx:org/small" }], { port: 0 }, deps),
      ).rejects.toThrow(/draft/);
    });

    it("refuses one model named twice under two spellings", async () => {
      recordedModel("mlx-community/Qwen3-Coder-30B-A3B-Instruct-4bit", true);
      await expect(
        serveTargets(
          [
            { model: "qwen3-coder-30b-a3b-mlx" },
            { model: "mlx:mlx-community/Qwen3-Coder-30B-A3B-Instruct-4bit" },
          ],
          { port: 0 },
          deps,
        ),
      ).rejects.toThrow("named twice");
    });

    it("serves a chat model on mlx-vlm with vlm: true", async () => {
      const model = visionChatModel();
      const handle = await serveTargets([{ model, vlm: true }], { port: 0 }, deps);
      try {
        expect(spawned[0][1]).toMatch(/mlxVlmServer.py$/);
      } finally {
        await handle.close();
      }
    });
  });

  describe("GGUF models", () => {
    const URI = "hf:org/tiny-GGUF:Q4_K_M";

    /** A downloaded GGUF model in Agency's own layout, with its record. */
    function ggufModel(uri: string): string {
      const folder = ggufModelDir(cacheDir, uri);
      fs.mkdirSync(folder, { recursive: true });
      const file = path.join(folder, "tiny-Q4_K_M.gguf");
      fs.writeFileSync(file, "xxxxxxxx");
      writeGgufModelRecord(folder, uri, "tiny-Q4_K_M.gguf");
      return file;
    }

    it("serves a downloaded GGUF model with llama-server through the wrapper", async () => {
      const file = ggufModel(URI);
      deps.configuredLlamaServer = "/opt/llama-server";
      const probes: string[] = [];
      deps.fetch = (async (url: string, init?: RequestInit) => {
        probes.push(`${init?.method} ${new URL(url).pathname}`);
        return new Response("{}", { status: 200 });
      }) as unknown as typeof fetch;
      const handle = await serveTargets([{ model: URI }], { port: 0 }, deps);
      try {
        expect(spawned[0][0]).toBe(process.execPath);
        expect(spawned[0][1]).toMatch(/llamaServerWrapper\.mjs$/);
        expect(spawned[0][2]).toBe("/opt/llama-server");
        expect(spawned[0].slice(3, 5)).toEqual(["-m", file]);
        expect(probes).toEqual(["GET /health", "GET /props"]);
        expect(handle.models).toEqual(["org/tiny-GGUF:Q4_K_M"]);
        expect(log.join("\n")).toContain("  org/tiny-GGUF:Q4_K_M  [llama-cpp]");
      } finally {
        await handle.close();
      }
    });

    it("waits through 503 from /health", async () => {
      ggufModel(URI);
      deps.configuredLlamaServer = "/opt/llama-server";
      let probes = 0;
      deps.fetch = (async (url: string) => {
        if (new URL(url).pathname !== "/health") {
          return new Response("{}", { status: 200 });
        }
        probes += 1;
        return new Response("{}", { status: probes < 3 ? 503 : 200 });
      }) as unknown as typeof fetch;
      const handle = await serveTargets([{ model: URI }], { port: 0 }, deps);
      await handle.close();
      expect(probes).toBe(3);
    });

    /** A fake llama-server that answers /health, and /props with `context`. */
    function answeringProps(context: number): typeof fetch {
      return (async (url: string) => {
        const body =
          new URL(url).pathname === "/props"
            ? { default_generation_settings: { n_ctx: context } }
            : {};
        return new Response(JSON.stringify(body), { status: 200 });
      }) as unknown as typeof fetch;
    }

    it("leaves the context to --fit, with a margin, and passes a ceiling as -c", async () => {
      ggufModel(URI);
      deps.configuredLlamaServer = "/opt/llama-server";
      const fitted = await serveTargets([{ model: URI }], { port: 0 }, deps);
      await fitted.close();
      expect(spawned[0]).not.toContain("-c");
      expect(spawned[0]).toEqual(expect.arrayContaining(["--fit", "on", "--fit-target"]));

      spawned = [];
      const capped = await serveTargets([{ model: URI, maxContext: 8192 }], { port: 0 }, deps);
      await capped.close();
      const at = spawned[0].indexOf("-c");
      expect(spawned[0].slice(at, at + 2)).toEqual(["-c", "8192"]);
    });

    it("takes the server's ceiling for a model whose entry gives none", async () => {
      ggufModel(URI);
      deps.configuredLlamaServer = "/opt/llama-server";
      const handle = await serveTargets([{ model: URI }], { port: 0, maxContext: 4096 }, deps);
      await handle.close();
      const at = spawned[0].indexOf("-c");
      expect(spawned[0].slice(at, at + 2)).toEqual(["-c", "4096"]);
    });

    it("reports the context llama-server chose at GET /v1/models/{model}", async () => {
      ggufModel(URI);
      deps.configuredLlamaServer = "/opt/llama-server";
      deps.fetch = answeringProps(262144);
      const handle = await serveTargets([{ model: URI }], { port: 0 }, deps);
      try {
        const res = await fetch(`${handle.url}/models/${encodeURIComponent(handle.models[0])}`);
        expect(await res.json()).toEqual({
          id: "org/tiny-GGUF:Q4_K_M",
          object: "model",
          contextWindow: 262144,
        });
        expect(log.join("\n")).toContain("org/tiny-GGUF:Q4_K_M: 262,144 tokens of context");
      } finally {
        await handle.close();
      }
    });

    it("reports no context for a lazy GGUF model that has not loaded", async () => {
      ggufModel(URI);
      deps.configuredLlamaServer = "/opt/llama-server";
      deps.fetch = answeringProps(262144);
      const handle = await serveTargets([{ model: URI, lazy: true }], { port: 0 }, deps);
      try {
        const res = await fetch(`${handle.url}/models/org/tiny-GGUF:Q4_K_M`);
        expect((await res.json()).contextWindow).toBeNull();
      } finally {
        await handle.close();
      }
    });

    it("refuses a llama-server without --fit before loading anything", async () => {
      ggufModel(URI);
      deps.configuredLlamaServer = "/opt/llama-server";
      deps.probeLlamaServer = () => ({ fits: false, deviceFreeMiB: null });
      await expect(serveTargets([{ model: URI }], { port: 0 }, deps)).rejects.toThrow(
        "brew upgrade llama.cpp",
      );
      expect(spawned).toEqual([]);
    });

    // The margin from available memory applies where the GPU shares it.
    it.skipIf(process.platform !== "darwin")(
      "leaves room for a lazy model in the same config that has not loaded",
      async () => {
        ggufModel(URI);
        const lazyMlx = recordedModel("org/a", true);
        deps.configuredLlamaServer = "/opt/llama-server";
        deps.probeLlamaServer = () => ({ fits: true, deviceFreeMiB: 48 * 1024 });
        deps.availableMemory = async () => ({ available: 40 * 1024 ** 3, total: 64 * 1024 ** 3 });
        const fitTarget = (args: string[]) => Number(args[args.indexOf("--fit-target") + 1]);

        const alone = await serveTargets([{ model: URI }], { port: 0 }, deps);
        await alone.close();
        const both = await serveTargets(
          [{ model: URI }, { model: lazyMlx, lazy: true }],
          { port: 0 },
          deps,
        );
        await both.close();
        const ggufSpawns = spawned.filter((args) => args.includes("--fit-target"));
        // The MLX model needs its 8 bytes on disk plus 1 GiB of headroom,
        // which the margin rounds to whole MiB.
        const kept = fitTarget(ggufSpawns[1]) - fitTarget(ggufSpawns[0]);
        expect([1024, 1025]).toContain(kept);
      },
    );

    it("serves a GGUF model downloaded before the folders, from the manifest's loose file", async () => {
      // The layout `agency local download` used before each model got a
      // folder: a loose file, named in downloads.json. The download command
      // hands this file back, so `serve` must find it too.
      fs.mkdirSync(cacheDir, { recursive: true });
      const file = path.join(cacheDir, "hf_org_tiny.Q4_K_M.gguf");
      fs.writeFileSync(file, "xxxxxxxx");
      fs.writeFileSync(
        path.join(cacheDir, MANIFEST_FILE),
        JSON.stringify({ [URI]: "hf_org_tiny.Q4_K_M.gguf" }),
      );
      deps.configuredLlamaServer = "/opt/llama-server";
      const handle = await serveTargets([{ model: URI }], { port: 0 }, deps);
      try {
        expect(spawned[0].slice(3, 5)).toEqual(["-m", file]);
        expect(handle.models).toEqual(["org/tiny-GGUF:Q4_K_M"]);
      } finally {
        await handle.close();
      }
    });

    it("refuses a GGUF model that is not downloaded, naming the download command", async () => {
      deps.configuredLlamaServer = "/opt/llama-server";
      await expect(
        serveTargets([{ model: "hf:org/missing-GGUF:Q4_K_M" }], { port: 0 }, deps),
      ).rejects.toThrow("agency local download hf:org/missing-GGUF:Q4_K_M");
      expect(spawned).toEqual([]);
    });

    it("refuses a GGUF model of another kind than chat", async () => {
      ggufModel(URI);
      await expect(
        serveTargets([{ model: URI, kind: "embedding" }], { port: 0 }, deps),
      ).rejects.toThrow(/chat/);
    });

    it("refuses vlm and reply limits on a GGUF model", async () => {
      ggufModel(URI);
      await expect(serveTargets([{ model: URI, vlm: true }], { port: 0 }, deps)).rejects.toThrow(
        /vlm/,
      );
      await expect(
        serveTargets([{ model: URI, hedgeLimit: 3 }], { port: 0 }, deps),
      ).rejects.toThrow("hedgeLimit is not taken by llama-server");
    });

    it("refuses an https: GGUF URL, saying to download it", async () => {
      await expect(
        serveTargets([{ model: "https://example.com/m.gguf" }], { port: 0 }, deps),
      ).rejects.toThrow(/download/);
    });

    it("says how to install llama-server when none is found", async () => {
      ggufModel(URI);
      deps.findOnPath = () => null;
      await expect(serveTargets([{ model: URI }], { port: 0 }, deps)).rejects.toThrow(
        "brew install llama.cpp",
      );
    });

    it("does not look for llama-server when no GGUF model is served", async () => {
      recordedModel("org/a", true);
      let looked = 0;
      deps.findOnPath = () => {
        looked += 1;
        return null;
      };
      const handle = await serveTargets([{ model: "mlx:org/a" }], { port: 0 }, deps);
      await handle.close();
      expect(looked).toBe(0);
    });
  });

  describe("--lazy", () => {
    it("spawns only the models that are not lazy before the door opens", async () => {
      recordedModel("org/a", true);
      recordedModel("org/b", true);
      const handle = await serveFrom(["mlx:org/a"], { port: 0, lazy: ["mlx:org/b"] }, deps);
      try {
        expect(spawned).toHaveLength(1);
        expect(handle.models).toEqual(["org/a", "org/b"]);
        expect(handle.status().map((row) => row.state)).toEqual(["ready", "stopped"]);
        expect(log.join("\n")).toContain("  org/b  [mlx]  (on demand)");
      } finally {
        await handle.close();
      }
    });

    it("opens the door at once when every model is lazy, and loads one on its first request", async () => {
      recordedModel("org/a", true);
      const handle = await serveFrom([], { port: 0, lazy: ["mlx:org/a"] }, deps);
      try {
        expect(spawned).toEqual([]);
        // The fake process answers nothing, so the forwarded request fails;
        // what matters is that the request made the model load.
        await fetch(`${handle.url}/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: "org/a", messages: [] }),
        });
        expect(spawned).toHaveLength(1);
        expect(handle.status()[0].state).toBe("ready");
      } finally {
        await handle.close();
      }
    });

    it("leaves lazy models out of the memory warning", async () => {
      recordedModel("org/a", true);
      recordedModel("org/b", true);
      // Each fixture model records 600 MB; the machine has 1 GB.
      const handle = await serveFrom(["mlx:org/a"], { port: 0, lazy: ["mlx:org/b"] }, deps);
      try {
        expect(log.join("\n")).not.toContain("Warning: these models total");
      } finally {
        await handle.close();
      }
    });

    it("warns when the handle pins a model that does not fit with those loaded, and not for a lazy one", async () => {
      recordedModel("org/a", true);
      recordedModel("org/b", true);
      recordedModel("org/c", true);
      const warnings = () => log.filter((line) => line.startsWith("Warning: these models total"));
      // Each fixture model records 600 MB; the machine has 1 GB.
      const handle = await serveFrom(["mlx:org/a"], { port: 0 }, deps);
      try {
        expect(warnings()).toEqual([]);
        await handle.load({ model: "mlx:org/c", lazy: true });
        expect(warnings()).toEqual([]);
        await handle.load("mlx:org/b");
        // org/a and org/c are loaded, so three models count with org/b.
        expect(warnings()).toEqual([
          "Warning: these models total 1.80 GB and this machine has 1.00 GB of memory.",
        ]);
      } finally {
        await handle.close();
      }
    });
  });

  describe("close", () => {
    it("waits for every process to exit, and refuses requests meanwhile", async () => {
      recordedModel("org/a", true);
      let release: () => void = () => {};
      const handle = await serveFrom(
        ["mlx:org/a"],
        { port: 0 },
        {
          ...deps,
          wait: () => new Promise(() => {}),
          spawn: (python, args) => {
            spawned.push([python, ...args]);
            const listeners: ((code: number | null, signal: NodeJS.Signals | null) => void)[] = [];
            return {
              on: (_ev, cb) => listeners.push(cb),
              kill: () => {
                killed += 1;
                release = () => listeners.forEach((cb) => cb(null, "SIGTERM"));
              },
            };
          },
        },
      );
      let closed = false;
      const closing = handle.close().then(() => {
        closed = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(killed).toBe(1);
      expect(closed).toBe(false);
      const res = await fetch(`${handle.url}/models`);
      expect(res.status).toBe(503);
      release();
      await closing;
      expect(closed).toBe(true);
    });

    it("is one close however many times it is asked for", async () => {
      recordedModel("org/a", true);
      const handle = await serveFrom(["mlx:org/a"], { port: 0 }, exitingDeps());
      await Promise.all([handle.close(), handle.close()]);
      expect(killed).toBe(1);
    });

    it("closes on the shutdown route, and says a shutdown was requested", async () => {
      recordedModel("org/a", true);
      const handle = await serveFrom(["mlx:org/a"], { port: 0 }, exitingDeps());
      const res = await fetch(`${handle.url}/agency/shutdown`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      expect(res.status).toBe(200);
      await handle.shutdownRequested;
      await handle.close();
      expect(killed).toBe(1);
      expect(handle.status()[0].state).toBe("stopped");
    });
  });

  it("reports the port the operating system chose, and the matching address", async () => {
    recordedModel("org/a", true);
    const handle = await serveFrom(["mlx:org/a"], { port: 0 }, deps);
    try {
      expect(handle.port).toBeGreaterThan(0);
      expect(handle.url).toBe(`http://127.0.0.1:${handle.port}/v1`);
    } finally {
      await handle.close();
    }
  });

  it("reports each model's state, and unloads and loads one on request", async () => {
    recordedModel("org/a", true);
    recordedModel("org/b", true);
    const handle = await serveFrom(["mlx:org/a", "mlx:org/b"], { port: 0 }, exitingDeps());
    try {
      const states = () => handle.status().map((row) => [row.model, row.state]);
      expect(states()).toEqual([
        ["org/a", "ready"],
        ["org/b", "ready"],
      ]);
      await handle.unload("org/a");
      expect(states()).toEqual([
        ["org/a", "stopped"],
        ["org/b", "ready"],
      ]);
      expect(killed).toBe(1);
      await handle.load("org/a");
      expect(states()[0]).toEqual(["org/a", "ready"]);
      expect(spawned).toHaveLength(3);
    } finally {
      await handle.close();
    }
  });

  describe("serve, from agency-lang/local", () => {
    it("serves a model named by a string, on a port of its own", async () => {
      recordedModel("org/a", true);
      const server = await serveWithDeps({ port: 0, models: ["mlx:org/a"] }, {}, deps);
      try {
        expect(server.models).toEqual(["org/a"]);
        expect(server.port).toBeGreaterThan(0);
        expect(server.url).toBe(`http://127.0.0.1:${server.port}/v1`);
        const listed = (await (await fetch(`${server.url}/models`)).json()) as {
          data: { id: string }[];
        };
        expect(listed.data.map((row) => row.id)).toEqual(["org/a"]);
      } finally {
        await server.close();
      }
    });

    it("gives a model its draft", async () => {
      recordedModel("org/big", true);
      const small = recordedModel("org/small", true);
      const server = await serveWithDeps(
        { models: [{ model: "mlx:org/big", draft: "mlx:org/small", draftTokens: 3 }] },
        {},
        deps,
      );
      try {
        expect(spawned[0].slice(-4)).toEqual(["--draft-model", small, "--num-draft-tokens", "3"]);
      } finally {
        await server.close();
      }
    });

    it("serves a chat model with mlx-vlm when vlm is set", async () => {
      const model = visionChatModel();
      const server = await serveWithDeps({ models: [{ model, vlm: true }] }, {}, deps);
      try {
        expect(spawned[0][1]).toMatch(/mlxVlmServer.py$/);
        expect(spawned[0].slice(2, 4)).toEqual(["--model", model]);
      } finally {
        await server.close();
      }
    });

    it("serves a model as the kind it is given", async () => {
      // The files of this model say chat. The caller says embedding.
      recordedModel("org/emb", true);
      const server = await serveWithDeps(
        { models: [{ model: "mlx:org/emb", kind: "embedding" }] },
        {},
        deps,
      );
      try {
        expect(spawned[0][1]).toMatch(/mlxEmbedServer.py$/);
      } finally {
        await server.close();
      }
    });

    it("unloads a model on request, and says so in its status", async () => {
      recordedModel("org/a", true);
      const server = await serveWithDeps({ models: ["mlx:org/a"] }, {}, exitingDeps());
      try {
        await server.unload("org/a");
        expect(server.status()).toMatchObject([{ model: "org/a", state: "stopped" }]);
      } finally {
        await server.close();
      }
    });

    it("unloads a model named by its catalog name", async () => {
      diffusersModel("Tongyi-MAI/Z-Image-Turbo");
      const server = await serveWithDeps({ models: ["z-image-turbo"] }, {}, exitingDeps());
      try {
        await server.unload("z-image-turbo");
        expect(server.status()).toMatchObject([
          { model: "Tongyi-MAI/Z-Image-Turbo", state: "stopped" },
        ]);
      } finally {
        await server.close();
      }
    });

    it("does not check Python again for a loaded model whose modules were checked", async () => {
      recordedModel("org/a", true);
      recordedModel("org/b", true);
      const checks: string[] = [];
      const counting = exitingDeps();
      counting.exec = (_python, args) => {
        checks.push(args.join(" "));
        return { status: 0 };
      };
      const server = await serveWithDeps({ models: ["mlx:org/a"] }, {}, counting);
      try {
        const atStartup = checks.length;
        expect(atStartup).toBeGreaterThan(0);
        await server.load("mlx:org/b");
        expect(checks).toHaveLength(atStartup);
      } finally {
        await server.close();
      }
    });

    it("loads a model it does not serve through the handle, and lists it", async () => {
      recordedModel("org/a", true);
      recordedModel("org/b", true);
      const server = await serveWithDeps({ models: ["mlx:org/a"] }, {}, exitingDeps());
      try {
        expect(await server.load("mlx:org/b")).toBe("org/b");
        expect(server.models).toEqual(["org/a", "org/b"]);
        expect(server.status()).toMatchObject([
          { model: "org/a", state: "ready" },
          { model: "org/b", state: "ready" },
        ]);
      } finally {
        await server.close();
      }
    });

    it("refuses a name it does not serve, naming what it serves", async () => {
      recordedModel("org/a", true);
      const server = await serveWithDeps({ models: ["mlx:org/a"] }, {}, exitingDeps());
      try {
        await expect(server.unload("org/b")).rejects.toThrow("It is not serving org/b");
      } finally {
        await server.close();
      }
    });

    it("serves a lazy model with its runtime, and spawns nothing for it until a request", async () => {
      const model = visionChatModel();
      const server = await serveWithDeps({ models: [{ model, lazy: true, vlm: true }] }, {}, deps);
      try {
        expect(spawned).toEqual([]);
        expect(server.status()).toMatchObject([{ model, state: "stopped" }]);
        await server.load(model);
        expect(spawned[0][1]).toMatch(/mlxVlmServer.py$/);
      } finally {
        await server.close();
      }
    });

    it("sends what the server would print to log", async () => {
      recordedModel("org/a", true);
      const server = await serveWithDeps({ models: ["mlx:org/a"] }, {}, deps);
      await server.close();
      expect(log.join("\n")).toContain("Serving 1 model on");
    });

    it("refuses a bad config with the zod path", async () => {
      await expect(
        serveWithDeps({ models: [{ model: "a", backend: "ollama" as "mlx" }] }, {}, deps),
      ).rejects.toThrow(/models\[0\]\.backend/);
      expect(spawned).toEqual([]);
    });

    it("listens on a free port when the config gives none", async () => {
      recordedModel("org/a", true);
      const server = await serveWithDeps({ models: ["mlx:org/a"] }, {}, deps);
      try {
        expect(server.port).toBeGreaterThan(0);
        expect(server.port).not.toBe(8080);
      } finally {
        await server.close();
      }
    });

    it("passes its python option on", async () => {
      recordedModel("org/a", true);
      const server = await serveWithDeps({ models: ["mlx:org/a"] }, { python: "/my/python" }, deps);
      try {
        expect(spawned[0][0]).toBe("/my/python");
      } finally {
        await server.close();
      }
    });
  });
});

describe("servedNameOf", () => {
  it("finds a listed name as is", () => {
    expect(servedNameOf(["org/a", "org/b"], "org/b")).toBe("org/b");
  });

  it("finds a catalog name by its repo id", () => {
    expect(
      servedNameOf(["mlx-community/Qwen3-Coder-30B-A3B-Instruct-4bit"], "qwen3-coder-30b-a3b-mlx"),
    ).toBe("mlx-community/Qwen3-Coder-30B-A3B-Instruct-4bit");
  });

  it("finds a GGUF served name that _resolveModel can't resolve", () => {
    expect(
      servedNameOf(["unsloth/Qwen3.5-0.8B-GGUF:Q4_K_M"], "unsloth/Qwen3.5-0.8B-GGUF:Q4_K_M"),
    ).toBe("unsloth/Qwen3.5-0.8B-GGUF:Q4_K_M");
  });

  it("is undefined for a name not served, or one that resolves to nothing", () => {
    expect(servedNameOf(["org/a"], "qwen3-coder-30b-a3b-mlx")).toBeUndefined();
    expect(servedNameOf(["org/a"], "no-such-model-anywhere")).toBeUndefined();
  });
});

describe("serveChoices", () => {
  const downloaded = [
    {
      name: "smollm2.gguf",
      path: "/m/smollm2.gguf",
      sizeBytes: 1e9,
      backend: "llama-cpp" as const,
      complete: true,
      layout: "gguf" as const,
    },
    {
      name: "org/b",
      path: "/m/mlx/org--b",
      sizeBytes: 4.2e9,
      backend: "mlx" as const,
      complete: true,
      layout: "agency" as const,
      kind: "chat" as const,
    },
    {
      name: "org/a",
      path: "/m/mlx/org--a",
      sizeBytes: 12.4e9,
      backend: "mlx" as const,
      complete: true,
      layout: "hub" as const,
      kind: "chat" as const,
    },
    {
      name: "org/half",
      path: "/m/mlx/org--half",
      sizeBytes: 1e9,
      backend: "mlx" as const,
      complete: false,
      layout: "agency" as const,
      kind: "chat" as const,
    },
    {
      name: "org/unknown",
      path: "/m/mlx/org--unknown",
      sizeBytes: 1e9,
      backend: "mlx" as const,
      complete: true,
      layout: "agency" as const,
    },
  ];

  it("offers downloaded GGUF chat models, by URI or by file", () => {
    const gguf = [
      {
        name: "hf:org/tiny-GGUF:Q4_K_M",
        path: "/m/gguf/org--tiny",
        sizeBytes: 1e9,
        backend: "llama-cpp" as const,
        complete: true,
        layout: "agency" as const,
        kind: "chat" as const,
      },
      {
        name: "loose.gguf",
        path: "/m/loose.gguf",
        sizeBytes: 2e9,
        backend: "llama-cpp" as const,
        complete: true,
        layout: "gguf" as const,
        kind: "chat" as const,
      },
    ];
    expect(serveChoices(gguf)).toEqual([
      { title: "hf:org/tiny-GGUF:Q4_K_M  (1.00 GB, chat)", value: "hf:org/tiny-GGUF:Q4_K_M" },
      { title: "loose.gguf  (2.00 GB, chat)", value: "/m/loose.gguf" },
    ]);
  });

  it("does not offer a GGUF model the catalog says is not a chat model", () => {
    // The downloaded-models list calls every GGUF model chat; the catalog
    // knows nomic-embed-text is an embedding model, which serve refuses.
    const embedding = {
      name: "hf:nomic-ai/nomic-embed-text-v1.5-GGUF:Q4_K_M",
      path: "/m/gguf/nomic",
      sizeBytes: 1e8,
      backend: "llama-cpp" as const,
      complete: true,
      layout: "agency" as const,
      kind: "chat" as const,
    };
    expect(serveChoices([embedding])).toEqual([]);
  });

  it("offers the complete served models by repo id, whichever layout holds them", () => {
    expect(serveChoices(downloaded)).toEqual([
      { title: "org/a  (12.40 GB, chat)", value: "mlx:org/a" },
      { title: "org/b  (4.20 GB, chat)", value: "mlx:org/b" },
    ]);
  });

  it("names each model's kind, and offers every kind", () => {
    const emb = CURATED_LOCAL_MODELS["qwen3-embedding-4b-mlx"].uri.slice("mlx:".length);
    const withEmb = [
      ...downloaded,
      {
        name: emb,
        path: `/m/mlx/${emb.replace("/", "--")}`,
        sizeBytes: 2.28e9,
        backend: "mlx" as const,
        complete: true,
        layout: "agency" as const,
        kind: "embedding" as const,
      },
      {
        name: "org/img",
        path: "/m/diffusers/org--img",
        sizeBytes: 3e9,
        backend: "diffusers" as const,
        complete: true,
        layout: "agency" as const,
        kind: "image" as const,
      },
    ];
    expect(serveChoices(withEmb)).toEqual([
      { title: `${emb}  (2.28 GB, embedding)`, value: `mlx:${emb}` },
      { title: "org/a  (12.40 GB, chat)", value: "mlx:org/a" },
      { title: "org/b  (4.20 GB, chat)", value: "mlx:org/b" },
      { title: "org/img  (3.00 GB, image)", value: "diffusers:org/img" },
    ]);
  });

  it("offers one row for a repo that both layouts hold", () => {
    const both = [
      {
        name: "org/a",
        path: "/m/mlx/org--a",
        sizeBytes: 1e9,
        backend: "mlx" as const,
        complete: true,
        layout: "agency" as const,
        kind: "chat" as const,
      },
      {
        name: "org/a",
        path: "/m/hub/models--org--a/snapshots/abc",
        sizeBytes: 1e9,
        backend: "mlx" as const,
        complete: true,
        layout: "hub" as const,
        kind: "chat" as const,
      },
    ];
    expect(serveChoices(both).map((c) => c.value)).toEqual(["mlx:org/a"]);
  });

  it("leaves out GGUF models, half-downloaded ones, and ones of no known kind", () => {
    const titles = serveChoices(downloaded).map((c) => c.title);
    expect(titles.some((t) => t.includes("smollm2"))).toBe(false);
    expect(titles.some((t) => t.includes("half"))).toBe(false);
    // serve would refuse it unflagged, and the picker cannot pass a flag.
    expect(titles.some((t) => t.includes("unknown"))).toBe(false);
  });
});

describe("pickModelsToServe", () => {
  const mlx = (name: string, complete = true) => ({
    name,
    path: `/m/mlx/${name.replace("/", "--")}`,
    sizeBytes: 1e9,
    backend: "mlx" as const,
    complete,
    layout: "agency" as const,
    kind: "chat" as const,
  });

  function deps(over: Partial<PickDeps> = {}): PickDeps {
    return {
      downloaded: () => [mlx("org/a"), mlx("org/b")],
      tty: true,
      ask: async () => ["mlx:org/a"],
      ...over,
    };
  }

  it("returns what was picked", async () => {
    expect(await pickModelsToServe(deps())).toEqual(["mlx:org/a"]);
  });

  it("passes the choices to the prompt", async () => {
    let seen: { value: string }[] = [];
    await pickModelsToServe(
      deps({
        ask: async (choices) => {
          seen = choices;
          return [];
        },
      }),
    );
    expect(seen.map((c) => c.value)).toEqual(["mlx:org/a", "mlx:org/b"]);
  });

  it("returns nothing when the prompt is cancelled or nothing is ticked", async () => {
    expect(await pickModelsToServe(deps({ ask: async () => null }))).toEqual([]);
    expect(await pickModelsToServe(deps({ ask: async () => [] }))).toEqual([]);
  });

  it("says what to run when no model is downloaded", async () => {
    await expect(
      pickModelsToServe(deps({ downloaded: () => [mlx("org/half", false)] })),
    ).rejects.toThrow("No models are downloaded");
  });

  it("off a terminal, names the models it could have served and fails", async () => {
    await expect(pickModelsToServe(deps({ tty: false }))).rejects.toThrow(
      /Pass a model: agency local serve <name>[\s\S]*mlx:org\/a/,
    );
  });
});

it("shows text and image chat examples together", () => {
  const banner = servingBanner(8080, [
    { name: "text", kind: "chat", runtime: "mlx-lm" },
    { name: "vision", kind: "chat", runtime: "mlx-vlm" },
  ]).join("\n");
  expect(banner).toContain("agency run --local mlx:text");
  expect(banner).toContain("vision  (chat with images)");
  expect(banner).toContain('image("photo.png")');
});

describe("spawnOptions", () => {
  it("lets a process write to this terminal, or pipes its output unbuffered", () => {
    expect(spawnOptions("inherit").stdio).toEqual(["pipe", "inherit", "inherit"]);
    expect(spawnOptions("inherit").env.PYTHONUNBUFFERED).toBe(process.env.PYTHONUNBUFFERED);
    const piped = spawnOptions("pipe");
    expect(piped.stdio).toEqual(["pipe", "pipe", "pipe"]);
    expect(piped.env.PYTHONUNBUFFERED).toBe("1");
    expect(piped.env.HF_HUB_OFFLINE).toBe("1");
    // Both variants ask the server script to exit when this process does.
    expect(piped.env.AGENCY_EXIT_WITH_PARENT).toBe("1");
    expect(spawnOptions("inherit").env.AGENCY_EXIT_WITH_PARENT).toBe("1");
  });
});

describe("loggedDeps", () => {
  it("hands each line a process writes, to either stream, to log", async () => {
    const lines: string[] = [];
    const script =
      "process.stdout.write('loading 1/2\\rloading 2/2\\n'); process.stderr.write('oops\\n');";
    const child = loggedDeps((line) => lines.push(line)).spawn(process.execPath, ["-e", script]);
    await new Promise((resolve) => child.on("exit", resolve));
    await expect.poll(() => [...lines].sort()).toEqual(["loading 1/2", "loading 2/2", "oops"]);
  });
});
