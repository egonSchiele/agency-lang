import { MLX_VLM_VERSION, MLX_VLM_RULES, vlmServeArgs, imageChatExample } from "./vlmChat.js";
import type { RequestRules } from "./requestRules.js";
import { VLM_ARCHITECTURES } from "../stdlib/modelKind.js";
import { architectureOfModelDir, visionFamilyOf } from "../stdlib/modelDirKind.js";
import * as path from "node:path";
import * as net from "node:net";
import * as os from "node:os";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { realSpawn, pipedSpawn } from "./modelProcess.js";
import {
  parseServeConfig,
  readServeConfig,
  type ServeConfig,
  type ServedModel,
} from "../local/serveConfig.js";
import type { Backend } from "../stdlib/modelBackend.js";
export { spawnOptions, type ChildOutput } from "./modelProcess.js";
import prompts from "prompts";
import {
  isServedUri,
  parseServedUri,
  modelDirSizeBytes,
  modelDirEntries,
  readModelJson,
  type ServedBackend,
} from "../stdlib/modelBackend.js";
import { IMAGES_PATH } from "./serveLog.js";
import { choosePython, defaultMlxEnv } from "../stdlib/localPython.js";
export { choosePython, defaultMlxEnv } from "../stdlib/localPython.js";
import { VISION_ONNX_FILES, type VisionFamily } from "../stdlib/modelKind.js";
import {
  _resolveModel,
  _mlxServedName,
  _modelKind,
  _catalogKind,
  _listDownloadedModels,
  _findDownloadedServedModel,
  defaultCacheDir,
  configuredAdaptersDir,
  configuredControlnetsDir,
  readClientConfig,
  formatGB,
  type DownloadedModel,
  type ResolvedModel,
} from "../stdlib/localModels.js";
import type { ModelKind } from "../stdlib/modelKind.js";
import { startFrontDoor, servedModelFor, type FrontDoor } from "./mlxServer.js";
import { createLoader, type ServedAs } from "./loadModel.js";
import { createModelPool, type ModelPlan, type ModelPool, type ModelStatus } from "./modelPool.js";
import { availableMemory, estimatedNeed, type MemorySnapshot } from "./availableMemory.js";
import { formatElapsed } from "../eval/run/statusBoard.js";
import { color, plainColor, autoUseColor } from "../utils/termcolors.js";

export { formatElapsed };

export type ServeKind = ModelKind;

/** Inputs an embedding model accepts, in tokens: the Qwen3 Embedding
 *  card's value. */
const EMBED_MAX_LENGTH = 8192;

export type ChatServeOptions = {
  port: number;
  maxTokens: number;
  python?: string;
  logPrompts?: boolean;
};

/** The argv for one chat server process, after the Python path. The
 *  script is mlx_lm.server with structured output added; it takes
 *  mlx_lm.server's own options. */
export function serveArgs(
  script: string,
  modelDir: string,
  internalPort: number,
  settings: ChatServerSettings,
): string[] {
  const args = [
    script,
    "--model",
    modelDir,
    "--host",
    "127.0.0.1",
    "--port",
    String(internalPort),
    "--max-tokens",
    String(settings.maxTokens),
    "--prompt-cache-bytes",
    String(settings.promptCacheBytes),
    "--prefill-step-size",
    String(settings.prefillStepSize),
    "--log-level",
    "INFO",
  ];
  for (const [key, flag] of LIMIT_FLAGS) {
    const value = settings.limits[key];
    if (value !== undefined) {
      args.push(flag, String(value));
    }
  }
  if (settings.limits.limitAnswers === true) {
    args.push("--limit-answers");
  }
  if (settings.draft !== undefined) {
    args.push(
      "--draft-model",
      settings.draft.dir,
      "--num-draft-tokens",
      String(settings.draft.tokens),
    );
  }
  return args;
}

export type ChatServerSettings = {
  maxTokens: number;
  promptCacheBytes: number;
  prefillStepSize: number;
  limits: ReplyLimits;
  /** A smaller model of the same family that drafts tokens for this one to
   *  check (speculative decoding), and how many it drafts at a time. */
  draft?: { dir: string; tokens: number };
};

/** How many tokens the draft model guesses before the main model checks
 *  them. Too few and the check happens too often; too many and most of a
 *  guess is thrown away. mlx_lm's own default is 3; 4 is a little better
 *  on the prose most replies are. */
export const DEFAULT_DRAFT_TOKENS = 4;

/** How many tokens of prompt the server reads in one pass. A long prompt
 *  is read in chunks of this size. A bigger chunk keeps the GPU busier, so
 *  a long prompt is read sooner, but the attention scores of one chunk
 *  against the whole prompt have to fit in memory at once. mlx_lm's default
 *  of 2048 suits a small machine; a machine with the memory to spare reads
 *  a 20,000-token prompt noticeably faster in chunks of 8192. */
export function prefillStepSize(totalMemBytes: number): number {
  const gb = totalMemBytes / 1024 ** 3;
  if (gb >= 128) {
    return 8192;
  }
  if (gb >= 64) {
    return 4096;
  }
  return 2048;
}

/** How far a reply may go before the chat server cuts it short. Each is a
 *  count, 0 turns one off, and an absent one leaves the script's default.
 *  See the guide on local models for what each one watches. */
export type ReplyLimits = {
  reasoningBudget?: number;
  hedgeLimit?: number;
  repeatLimit?: number;
  /** Watch answers for hedging and repeats too, not only thinking. */
  limitAnswers?: boolean;
};

const LIMIT_FLAGS: ["reasoningBudget" | "hedgeLimit" | "repeatLimit", string][] = [
  ["reasoningBudget", "--reasoning-budget"],
  ["hedgeLimit", "--hedge-limit"],
  ["repeatLimit", "--repeat-limit"],
];

/** How much memory one chat server may spend on attention state: the
 *  replies it is generating plus its cache of recent prompts, which lets a
 *  follow-up on the same conversation skip re-reading it. mlx_lm.server
 *  keeps the last ten prompts and, with no byte limit, keeps them whatever
 *  their size; a few long prompts to a large model add tens of gigabytes to
 *  a process that already holds the whole model, and the server dies of
 *  GPU memory. A sixteenth of the machine's memory is enough for about
 *  eighty thousand tokens of a 235B model on a 256GB Mac, and about sixteen
 *  thousand tokens of an 8B model on a 32GB one. */
export function promptCacheBudget(totalMemBytes: number): number {
  return Math.floor(totalMemBytes / 16);
}

/** The argv for one embedding server process, after the Python path. */
export function embedServeArgs(
  script: string,
  modelDir: string,
  internalPort: number,
  maxLength: number,
): string[] {
  return [
    script,
    "--model",
    modelDir,
    "--host",
    "127.0.0.1",
    "--port",
    String(internalPort),
    "--max-length",
    String(maxLength),
  ];
}

/** The argv for one speech server process, after the Python path. The
 *  models directory is where the script looks for a companion repo the
 *  model loads by name, such as Orpheus's SNAC decoder. */
export function speechServeArgs(
  script: string,
  modelDir: string,
  internalPort: number,
  modelsDir: string,
): string[] {
  return [
    script,
    "--model",
    modelDir,
    "--host",
    "127.0.0.1",
    "--port",
    String(internalPort),
    "--models-dir",
    modelsDir,
  ];
}

/** The argv for one image server process, after the Python path. The
 *  adapters folder goes along when one is configured, so a request can
 *  name a LoRA adapter in it. */
export function imageServeArgs(
  script: string,
  modelDir: string,
  internalPort: number,
  adaptersDir: string | null = null,
  controlnetsDir: string | null = null,
): string[] {
  const args = [script, "--model", modelDir, "--host", "127.0.0.1", "--port", String(internalPort)];
  if (adaptersDir !== null) {
    args.push("--adapters-dir", adaptersDir);
  }
  if (controlnetsDir !== null) {
    args.push("--controlnets-dir", controlnetsDir);
  }
  return args;
}

/** The argv for one process, by its kind. */
function argsFor(
  model: Planned,
  internalPort: number,
  settings: ChatServerSettings,
  modelsDir: string,
  adaptersDir: string | null,
  controlnetsDir: string | null,
): string[] {
  if (model.kind === "embedding") {
    return embedServeArgs(embedServerScript(), model.dir, internalPort, EMBED_MAX_LENGTH);
  }
  if (model.kind === "speech") {
    return speechServeArgs(speechServerScript(), model.dir, internalPort, modelsDir);
  }
  if (model.kind === "image") {
    return imageServeArgs(
      imageServerScript(),
      model.dir,
      internalPort,
      adaptersDir,
      controlnetsDir,
    );
  }
  if (model.kind === "vision") {
    return visionServeArgs(visionServerScript(), model.dir, internalPort);
  }
  return chatSpecOf(model)!.args({ modelDir: model.dir, port: internalPort, settings });
}

/** How a process is named in messages: which program, for which model. */
function labelOf(model: BannerModel): string {
  const { kind, name } = model;
  const chat = chatSpecOf(model);
  if (chat !== null) {
    return `${chat.program} for ${name}`;
  }
  if (kind === "embedding") {
    return `the embedding server for ${name}`;
  }
  if (kind === "speech") {
    return `the speech server for ${name}`;
  }
  if (kind === "image" || kind === "controlnet") {
    return `the image server for ${name}`;
  }
  if (kind === "vision") {
    return `the vision server for ${name}`;
  }
  return `mlx_lm.server for ${name}`;
}

/** The chat server shipped next to this file: mlx_lm.server with
 *  `response_format` honoured. `make build` copies it into dist, so the
 *  path holds for a development checkout and an install. */
export function chatServerScript(): string {
  return path.join(path.dirname(fileURLToPath(import.meta.url)), "mlxChatServer.py");
}

/** The mlx-lm release the chat server script was written against. The
 *  script reaches into mlx_lm.server's internals, so a new release needs
 *  those seams checked before the pin moves. */
export const MLX_LM_VERSION = "0.31.3";

/** The llguidance release the chat server enforces schemas with. */
export const LLGUIDANCE_VERSION = "1.8.0";

/** The embedding server shipped next to this file, copied into dist like
 *  the chat one. */
export function embedServerScript(): string {
  return path.join(path.dirname(fileURLToPath(import.meta.url)), "mlxEmbedServer.py");
}

/** The mlx-audio release the speech server's rules were written against.
 *  A test checks it matches MLX_AUDIO_VERSION in lib/cli/mlxSpeechRules.py;
 *  the server refuses any other version. */
export const MLX_AUDIO_VERSION = "0.5.4";

/** The speech server shipped next to this file, copied into dist like
 *  the embedding one. */
export function speechServerScript(): string {
  return path.join(path.dirname(fileURLToPath(import.meta.url)), "mlxSpeechServer.py");
}

/** The diffusers release the image server's rules were written against.
 *  A test checks it matches DIFFUSERS_VERSION in
 *  lib/cli/diffusersImageRules.py; the server refuses any other version. */
export const DIFFUSERS_VERSION = "0.40.0";

/** The releases the image server was tested with alongside diffusers. */
export const TORCH_VERSION = "2.14.0";
export const TORCHVISION_VERSION = "0.29.2";
export const TRANSFORMERS_VERSION = "5.17.0";
export const ACCELERATE_VERSION = "1.15.0";

/** Everything the image server needs, pinned to the versions it was tested
 *  with. sentencepiece and protobuf are Chroma's T5 tokenizer. torchvision
 *  is Qwen-Image-Edit's image processor, which transformers builds only with
 *  it. A missing image module is fixed by installing all of these at once. */
const IMAGE_REQUIREMENTS = [
  `torch==${TORCH_VERSION}`,
  `torchvision==${TORCHVISION_VERSION}`,
  `diffusers==${DIFFUSERS_VERSION}`,
  `transformers==${TRANSFORMERS_VERSION}`,
  `accelerate==${ACCELERATE_VERSION}`,
  "sentencepiece==0.2.2",
  "protobuf==7.36.2",
].join(" ");

/** The image server shipped next to this file, copied into dist like the
 *  speech one. */
export function imageServerScript(): string {
  return path.join(path.dirname(fileURLToPath(import.meta.url)), "diffusersImageServer.py");
}

/** The script that runs mlx_vlm.server, shipped next to this file and
 *  copied into dist like the others. */
export function vlmServerScript(): string {
  return path.join(path.dirname(fileURLToPath(import.meta.url)), "mlxVlmServer.py");
}

/** The vision server shipped next to this file, copied into dist like the
 *  image one. */
export function visionServerScript(): string {
  return path.join(path.dirname(fileURLToPath(import.meta.url)), "visionServer.py");
}

/** The argv for one vision server process, after the Python path. */
export function visionServeArgs(script: string, modelDir: string, internalPort: number): string[] {
  return [script, "--model", modelDir, "--host", "127.0.0.1", "--port", String(internalPort)];
}

/** The onnxruntime release the vision server's tagger family was tested
 *  with; `visionRules.py` pins the same one. */
export const ONNXRUNTIME_VERSION = "1.30.0";

/** The Python modules each kind of process imports. A vision model's
 *  depend on its family, so its entry is empty here and `modulesFor` reads
 *  the directory. */
const MODULES_FOR_KIND: Record<ServeKind, string[]> = {
  chat: [],
  embedding: ["mlx_lm"],
  speech: ["mlx_audio"],
  // accelerate is optional to diffusers, but without it a model loads
  // several times slower and with more memory.
  image: ["torch", "torchvision", "diffusers", "transformers", "accelerate"],
  vision: [],
  controlnet: [],
};

/** The modules one planned model's process imports. A vision model that
 *  is an ONNX tagger needs onnxruntime alone; one that is a transformers
 *  model needs torch and transformers. Which it is shows in its files, the
 *  same way its kind did. */
function modulesFor(model: Planned): string[] {
  const chat = chatSpecOf(model);
  if (chat !== null) {
    return chat.modules;
  }
  if (model.kind !== "vision") {
    return MODULES_FOR_KIND[model.kind];
  }
  const names = modelDirEntries(model.dir).map((entry) => entry.name);
  const isOnnx = VISION_ONNX_FILES.every((name) => names.includes(name));
  return isOnnx ? ["onnxruntime"] : ["torch", "transformers"];
}

/** The pip requirement that provides each module. */
const PIP_FOR_MODULE: Record<string, string> = {
  mlx_lm: `mlx-lm==${MLX_LM_VERSION}`,
  mlx_vlm: `mlx-vlm==${MLX_VLM_VERSION} mlx-audio==${MLX_AUDIO_VERSION}`,
  llguidance: `llguidance==${LLGUIDANCE_VERSION}`,
  mlx_audio: `mlx-audio==${MLX_AUDIO_VERSION}`,
  torch: IMAGE_REQUIREMENTS,
  torchvision: IMAGE_REQUIREMENTS,
  diffusers: IMAGE_REQUIREMENTS,
  transformers: IMAGE_REQUIREMENTS,
  accelerate: IMAGE_REQUIREMENTS,
  onnxruntime: `onnxruntime==${ONNXRUNTIME_VERSION}`,
};

/** The pip requirements for `modules`, each once. The image modules share
 *  one requirement line. */
function requirementsFor(modules: string[]): string[] {
  return modules
    .map((m) => PIP_FOR_MODULE[m])
    .filter((requirement, index, all) => all.indexOf(requirement) === index);
}

/** A line to print when the models add up to more than the machine has.
 *  Null when they fit. The caller prints it and continues. */
export function memoryWarning(sizesBytes: number[], totalMemBytes: number): string | null {
  const total = sizesBytes.reduce((sum, n) => sum + n, 0);
  if (total <= totalMemBytes) {
    return null;
  }
  return `Warning: these models total ${formatGB(total)} and this machine has ${formatGB(totalMemBytes)} of memory.`;
}

function joinNames(names: string[]): string {
  if (names.length <= 1) {
    return names.join("");
  }
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/** The URI prefix a bare repo id takes, by the path it was asked for on.
 *  A path not listed here is a chat request, which is an MLX model. */
const BACKEND_FOR_PATH: Record<string, ServedBackend> = {
  [IMAGES_PATH]: "diffusers",
};

/** The 404 body for a request naming a model this server was not started
 *  with. The path the request came in on says, for a bare repo id, which
 *  URI prefix it takes; a directory is named by its path. The kind is
 *  read from the model, so the command needs no more. */
export function notServedMessage(served: string[], requested: string, requestPath: string): string {
  const backend = BACKEND_FOR_PATH[requestPath] ?? "mlx";
  const target =
    path.isAbsolute(requested) || isServedUri(requested) ? requested : `${backend}:${requested}`;
  return (
    `This server is serving ${joinNames(served)}. It is not serving ${requested}. ` +
    `Start it with: agency local serve ${target}, or load it into this server with ` +
    `POST /v1/agency/load {"model": "${target}"}`
  );
}

/** Why a Python cannot serve: it is not there, or it cannot import a module
 *  one of the planned kinds needs. */
export type PythonProblem =
  { kind: "missing" } | { kind: "cannot-import" | "wrong-version"; module: string };

/** What to print when the chosen Python is not there, or cannot import a
 *  module the planned kinds need. The venv commands create the default
 *  environment with every module in `modules`; a user who pointed --python
 *  at their own Python is told the flag is the other way out. */
export function pythonMissingMessage(
  python: string,
  home: string,
  problem: PythonProblem,
  modules: string[] = ["mlx_lm"],
): string {
  const venv = defaultMlxEnv(home);
  const pip = path.join(venv, "bin", "pip");
  if (problem.kind === "wrong-version") {
    const pin = VERSION_CHECKED[problem.module];
    return [
      `${python} has a version of ${pin.distribution} other than ${pin.version}.`,
      `Agency's request rules were written against ${pin.version}. Install it:`,
      "",
      `  ${python} -m pip install ${PIP_FOR_MODULE[problem.module]}`,
    ].join("\n");
  }
  // A Python that has mlx_lm but not another module is an environment the
  // user made and only needs one more package. Any other problem gets the
  // commands that create the default environment from nothing.
  if (problem.kind === "cannot-import" && problem.module !== "mlx_lm") {
    const requirement = PIP_FOR_MODULE[problem.module];
    return [
      `${python} cannot import ${problem.module}.`,
      "Agency does not install Python. Install it once:",
      "",
      `  ${pip} install ${requirement}`,
      "",
      `Or point --python at a Python that has ${requirement} installed.`,
    ].join("\n");
  }
  const what =
    problem.kind === "missing" ? `${python} does not exist.` : `${python} cannot import mlx_lm.`;
  return [
    what,
    "Agency does not install Python. Create an environment once:",
    "",
    `  python3.12 -m venv ${venv}`,
    `  ${pip} install ${requirementsFor(modules).join(" ")}`,
    "",
    "Python 3.11 or newer is required. Or point --python at a Python that has",
    `${requirementsFor(modules).join(" and ")} installed.`,
  ].join("\n");
}

export type ReadinessOptions = {
  fetch?: typeof fetch;
  retryMs?: number;
  /** Resolves with what happened ("mlx_lm.server for X exited with 1") when
   *  the process exits. Readiness stops waiting and rejects. */
  gone?: Promise<string>;
  /** An embedding process cannot answer a chat completion, so it is probed
   *  with an embeddings request instead, and a speech process with GET
   *  /health. Default chat. */
  kind?: ServeKind;
  label?: string;
};

type Probe = { method: "GET" | "POST"; path: string; body?: string };

/** The one-request probe for each kind of process. The chat and embedding
 *  probes name the model the process was started with and ask for as little
 *  work as possible. The speech and image scripts generate once before they
 *  open their port, so an answer on /health already means they can
 *  generate; which family needs what stays in the Python rules modules. */
function readinessRequest(kind: ServeKind, upstreamModel: string): Probe {
  if (kind === "embedding") {
    return {
      method: "POST",
      path: "/v1/embeddings",
      body: JSON.stringify({ model: upstreamModel, input: "hi" }),
    };
  }
  if (kind === "speech" || kind === "image" || kind === "vision" || kind === "controlnet") {
    return { method: "GET", path: "/health" };
  }
  return {
    method: "POST",
    path: "/v1/chat/completions",
    body: JSON.stringify({
      model: upstreamModel,
      messages: [{ role: "user", content: "hi" }],
      max_tokens: 1,
    }),
  };
}

/** `mlx_lm.server` prints nothing when its model has loaded. The only
 *  readiness signal is a completion request that answers. Send a one-token
 *  one, naming the model the process was started with, and retry while the
 *  port is not open. A reply other than 2xx is a misconfigured server, and
 *  the wait fails with the status and body. */
export async function waitUntilLoaded(
  port: number,
  upstreamModel: string,
  options: ReadinessOptions = {},
): Promise<void> {
  const fetchFn = options.fetch ?? fetch;
  const retryMs = options.retryMs ?? 500;
  // Raced against every attempt, so a process that exits while a request is
  // still open (the server blocks while loading) ends the wait at once.
  const goneFails: Promise<never> =
    options.gone === undefined
      ? new Promise<never>(() => {})
      : options.gone.then((why) => Promise.reject(new Error(`${why} before it was ready.`)));
  goneFails.catch(() => {});
  const kind = options.kind ?? "chat";
  const probe = readinessRequest(kind, upstreamModel);
  const attempt = async (): Promise<"ready" | "retry"> => {
    let res: Response;
    try {
      res = await fetchFn(`http://127.0.0.1:${port}${probe.path}`, {
        method: probe.method,
        headers: { "content-type": "application/json" },
        body: probe.body,
      });
    } catch {
      return "retry";
    }
    if (res.ok) {
      return "ready";
    }
    const text = (await res.text()).slice(0, 500);
    throw new Error(
      `${options.label ?? labelOf({ kind, name: upstreamModel })} answered ${res.status} to the readiness request: ${text}`,
    );
  };
  for (;;) {
    const outcome = await Promise.race([attempt(), goneFails]);
    if (outcome === "ready") {
      return;
    }
    await Promise.race([new Promise((r) => setTimeout(r, retryMs)), goneFails]);
  }
}

export type ExecResult = { status: number | null; error?: { code?: string } };
export type Exec = (cmd: string, args: string[]) => ExecResult;

function execSync(cmd: string, args: string[]): ExecResult {
  const run = spawnSync(cmd, args, { stdio: "ignore" });
  return { status: run.status, error: run.error as { code?: string } | undefined };
}

type PinnedPackage = { distribution: string; version: string };
const VERSION_CHECKED: Record<string, PinnedPackage> = {
  mlx_vlm: { distribution: "mlx-vlm", version: MLX_VLM_VERSION },
};

/** Whether `python` exists and can import each module. The first missing
 *  module names the problem. */
export function checkPython(
  python: string,
  exec: Exec = execSync,
  modules: string[] = ["mlx_lm"],
): PythonProblem | "ok" {
  for (const module of modules) {
    const run = exec(python, ["-c", `import ${module}`]);
    if (run.error?.code === "ENOENT") {
      return { kind: "missing" };
    }
    if (run.status !== 0) {
      return { kind: "cannot-import", module };
    }
  }
  for (const module of modules) {
    const pin = VERSION_CHECKED[module];
    if (pin === undefined) {
      continue;
    }
    const code = `from importlib.metadata import version; import sys; sys.exit(0 if version('${pin.distribution}') == '${pin.version}' else 1)`;
    if (exec(python, ["-c", code]).status !== 0) {
      return { kind: "wrong-version", module };
    }
  }
  return "ok";
}

/** A port nothing is listening on right now, for one mlx_lm.server. */
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.on("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const port = (probe.address() as { port: number }).port;
      probe.close(() => resolve(port));
    });
  });
}

// ---------------------------------------------------------------------------
// The picker: what `agency local serve` offers when it is given no model.
// ---------------------------------------------------------------------------

export type ServeChoice = { title: string; value: string };

/** The models `serve` can start without downloading anything: every model
 *  under the models directory whose record says every file is there, of
 *  any kind. A GGUF model runs in the Agency process instead, so it is
 *  never a choice here. Nor is a model whose kind nothing says: the picker
 *  cannot pass the flag that `serve` would need for it. */
export function serveChoices(downloaded: DownloadedModel[]): ServeChoice[] {
  // One row per repo id. The same model can sit in both layouts, and two rows
  // with the same value would let you pick it twice, which `serveTargets` refuses.
  const byRepo: Record<string, DownloadedModel> = {};
  for (const model of downloaded) {
    if (
      model.backend !== "llama-cpp" &&
      model.complete &&
      model.kind !== undefined &&
      byRepo[model.name] === undefined
    ) {
      byRepo[model.name] = model;
    }
  }
  return Object.values(byRepo)
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((m) => ({
      title: `${m.name}  (${formatGB(m.sizeBytes)}, ${m.kind})`,
      value: `${m.backend}:${m.name}`,
    }));
}

export type PickDeps = {
  downloaded: () => DownloadedModel[];
  /** Both ends of the terminal are a TTY, so a prompt can be drawn and read. */
  tty: boolean;
  /** Asks which models to serve. Null when the prompt was cancelled. */
  ask: (choices: ServeChoice[]) => Promise<string[] | null>;
};

/** The models to serve when the command line named none. An empty array
 *  means the user cancelled or ticked nothing, and the caller should exit
 *  without serving. Throws when there is nothing to offer, or when there is
 *  no terminal to ask on. */
export async function pickModelsToServe(deps: PickDeps): Promise<string[]> {
  const choices = serveChoices(deps.downloaded());
  if (choices.length === 0) {
    throw new Error("No models are downloaded. Run:\n  agency local download <name>");
  }
  if (!deps.tty) {
    // A script asked for a server and named no model. Say what it could
    // have named rather than waiting on a prompt nobody can answer.
    const names = choices.map((c) => `  ${c.value}`).join("\n");
    throw new Error(`Pass a model: agency local serve <name>\nDownloaded models:\n${names}`);
  }
  const picked = await deps.ask(choices);
  return picked ?? [];
}

function realPickDeps(cacheDir: string): PickDeps {
  return {
    downloaded: () => _listDownloadedModels(cacheDir),
    tty: process.stdin.isTTY === true && process.stdout.isTTY === true,
    ask: async (choices) => {
      const answer = await prompts({
        type: "multiselect",
        name: "models",
        message: "Which models do you want to serve?",
        hint: "space to select, enter to confirm",
        instructions: false,
        choices,
      });
      // Cancellation can surface as a missing key or as null.
      return (answer.models as string[] | undefined) ?? null;
    },
  };
}

// ---------------------------------------------------------------------------
// serveTargets: resolve, check, start one process per model, open the door.
// ---------------------------------------------------------------------------

export type Child = {
  on: (ev: "exit", cb: (code: number | null, signal: NodeJS.Signals | null) => void) => unknown;
  /** SIGTERM when no signal is given. */
  kill: (signal?: NodeJS.Signals) => unknown;
};

export type ServeDeps = {
  spawn: (python: string, args: string[]) => Child;
  fetch: typeof fetch;
  exec: Exec;
  totalmem: () => number;
  /** The memory a lazy model may take now. */
  availableMemory: () => Promise<MemorySnapshot>;
  /** Resolves after `ms`. Tests pass one that does not wait. */
  wait: (ms: number) => Promise<void>;
  log: (line: string) => void;
  freePort: () => Promise<number>;
  cacheDir: string;
  home: string;
  env: Record<string, string | undefined>;
  configuredPython: string | undefined;
  /** `client.adaptersDir`, absolute, or null when unset. */
  adaptersDir: string | null;
  /** `client.controlnetsDir`, absolute, or null when unset. */
  controlnetsDir: string | null;
  /** Whether the request log is colored. Off when stdout is not a terminal. */
  useColor: boolean;
};

export type ServeHandle = {
  port: number;
  /** The server's address, for a client's base URL: `http://127.0.0.1:<port>/v1`. */
  url: string;
  /** The served names, as of now: a model loaded later is listed too. */
  readonly models: string[];
  /** Resolves with a message when a process dies after it was ready. */
  failure: Promise<string>;
  /** Each model's state, the same list `GET /v1/agency/status` returns. */
  status: () => ModelStatus[];
  /** Starts a model's process and resolves with its served name when the
   *  model is ready. A model it does not serve is added: every field of
   *  the entry is honoured, and with no `lazy` the model is pinned. A model
   *  it serves is loaded as it is served; an entry that asks for it another
   *  way is refused. Takes a catalog name or a served name. Rejects with a
   *  `PoolRefusal`. */
  load: (model: string | ServedModel) => Promise<string>;
  /** Stops a model's process. It stays stopped until `load`. Takes a
   *  catalog name or a served name. */
  unload: (model: string) => Promise<void>;
  /** Ends every request running on a model, and restarts the model's
   *  process when that is the only way to stop its work. */
  cancel: (model: string) => Promise<void>;
  /** Resolves when `POST /v1/agency/shutdown` is called. The server is
   *  closing by then. */
  shutdownRequested: Promise<void>;
  /** Refuses new requests, stops every process and waits for it to exit,
   *  then closes the port. Calling it again returns the same promise. */
  close: () => Promise<void>;
};

/** The settings of a server as a whole, as opposed to those of one model
 *  it serves. The reply limits and the prefill step are per model, on the
 *  model's entry. */
export type ServeSettings = {
  /** The port to listen on. 0 asks the operating system for a free one. */
  port?: number;
  maxTokens?: number;
  /** The Python to run the model servers with. `serve()` takes it; the
   *  serve file does not, since it is a setting for the machine
   *  (`client.mlx.python`). */
  python?: string;
  /** Print each request's prompt and reply under its summary line. The CLI
   *  spells this `--log-prompts`, since `--verbose` is already the whole
   *  CLI's own flag. */
  logPrompts?: boolean;
};

/** The `serve` command line as commander parsed it. Everything else about
 *  what to serve is in the config file. */
export type ServeCommandLine = {
  /** A serve config file. It is `--file`, since the whole CLI's `--config`
   *  already names an agency.json. */
  file?: string;
  /** Overrides the file's port. */
  port?: number;
  logPrompts?: boolean;
};

/** The port `agency local serve` listens on when nothing names one. */
export const DEFAULT_SERVE_PORT = 8080;

/** The dependencies of a server started from TypeScript: everything it
 *  would print goes to `log`, the model processes' output included. */
export function loggedDeps(log: (line: string) => void): ServeDeps {
  return { ...realDeps(), log, spawn: pipedSpawn(log), useColor: false };
}

function realDeps(): ServeDeps {
  return {
    spawn: realSpawn,
    fetch,
    exec: execSync,
    totalmem: os.totalmem,
    availableMemory: () => availableMemory(console.log),
    wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    log: console.log,
    freePort,
    cacheDir: defaultCacheDir(),
    home: os.homedir(),
    env: process.env,
    configuredPython: readClientConfig().mlx?.python,
    adaptersDir: configuredAdaptersDir(),
    controlnetsDir: configuredControlnetsDir(),
    useColor: autoUseColor(),
  };
}

type Planned = {
  name: string;
  dir: string;
  sizeBytes: number;
  kind: ServeKind;
  runtime: ChatRuntime | null;
  backend: Backend;
  lazy: boolean;
  /** The reply limits and prefill step its entry gives, for its own chat
   *  server. */
  limits: ReplyLimits;
  prefillStep: number | undefined;
  /** The chat model that drafts for this one, planned the same way. */
  draft?: { name: string; dir: string; sizeBytes: number; tokens: number };
};

function anArticle(word: string): string {
  return /^[aeiou]/.test(word) ? `an ${word}` : `a ${word}`;
}

/** The serve config entry that serves `value` as `kind`, for a model whose
 *  files do not say what it is. */
export function kindEntry(value: string, kind: ServeKind): string {
  return `{"model": "${value}", "kind": "${kind}"}`;
}

/** A model the catalog knows must be served as that kind. Serving an
 *  embedding model as a chat model, or the reverse, fails only after a long
 *  load, so an entry whose kind disagrees is refused up front. The catalog
 *  knows the kind, so the plain command works. */
function assertKind(value: string, actual: ServeKind, given: ServeKind): void {
  if (actual !== given) {
    throw new Error(
      `${value} is ${anArticle(actual)} model, not ${anArticle(given)} model. ` +
        `Serve it with: agency local serve ${value}`,
    );
  }
}

/** The directory a resolved served model is in, at the revision asked for,
 *  in whichever layout holds it: our own directory with a record, or a
 *  Hugging Face cache someone else downloaded into. */
function servedModelLocation(
  resolved: ResolvedModel,
  cacheDir: string,
): { dir: string; sizeBytes: number } {
  if (!isServedUri(resolved.target)) {
    const dir = path.resolve(resolved.target);
    return { dir, sizeBytes: modelDirSizeBytes(dir) };
  }
  const { backend, repo, revision } = parseServedUri(resolved.target);
  const found = _findDownloadedServedModel(backend, repo, cacheDir, revision);
  if (found !== null) {
    return { dir: found.path, sizeBytes: found.sizeBytes };
  }
  const anyRevision = _findDownloadedServedModel(backend, repo, cacheDir);
  if (anyRevision === null) {
    throw new Error(`${repo} is not downloaded. Run:\n  agency local download ${resolved.target}`);
  }
  const at = (anyRevision.revision ?? "").slice(0, 7);
  throw new Error(
    `${anyRevision.path} holds ${repo} at ${at}, and you asked for ${revision}. Run:\n` +
      `  agency local download ${resolved.target}`,
  );
}

/** One model to serve: the name requests will use, the directory to start
 *  the process on, its size for the memory warning, and its kind, which
 *  picks the program that serves it.
 *
 *  `flagged` is the kind the entry gave it, if any. The catalog outranks
 *  it, since it knows the models whose files mislead. It outranks the
 *  download's record and the files: it is the user saying what the model
 *  is, and the file rules can be wrong (an embedding model whose config
 *  names a `ForCausalLM` class). With no kind given, the kind comes from
 *  the catalog, the record, or the files, in that order. `backend`, when
 *  the entry gives one, must be the backend the model's name resolves to. */
function planModel(
  value: string,
  cacheDir: string,
  flagged?: ServeKind,
  backend?: Backend,
): Planned {
  const listed = _catalogKind(value);
  if (listed === "controlnet" || flagged === "controlnet") {
    throw new Error(
      `${value} is a ControlNet, which is not served: an SDXL image server loads it from ` +
        `client.controlnetsDir when a request names it. Serve the image model instead.`,
    );
  }
  if (flagged !== undefined && listed !== undefined) {
    // Refuse before the files are even looked for.
    assertKind(value, listed, flagged);
  }
  const resolved = _resolveModel(value);
  if (backend !== undefined && backend !== resolved.backend) {
    throw new Error(
      `${value} is ${anArticle(resolved.backend)} model: its backend is "${resolved.backend}", ` +
        `not "${backend}". Leave backend out, or write "${resolved.backend}".`,
    );
  }
  if (resolved.backend === "llama-cpp") {
    throw new Error(
      `"${value}" is a GGUF model. agency local serve is for MLX and diffusers models; ` +
        `run it with agency run --local ${value} instead.`,
    );
  }
  const name = _mlxServedName(resolved);
  const { dir, sizeBytes } = servedModelLocation(resolved, cacheDir);
  const found = _modelKind(value, dir);
  if (found === "controlnet") {
    throw new Error(
      `${value} is a ControlNet directory, which is not served: an SDXL image server loads it ` +
        `from client.controlnetsDir when a request names it. Serve the image model instead.`,
    );
  }
  const kind = flagged ?? found;
  if (kind === null) {
    throw new Error(unknownKindMessage(value));
  }
  return {
    name,
    dir,
    sizeBytes,
    kind,
    runtime: kind === "chat" ? "mlx-lm" : null,
    backend: resolved.backend,
    lazy: false,
    limits: {},
    prefillStep: undefined,
  };
}

/** A required kind cannot override what the installed files say. */
function planRequired(
  value: string,
  cacheDir: string,
  kind: ServeKind,
  backend?: Backend,
): Planned {
  const model = planModel(value, cacheDir, kind, backend);
  const found = _modelKind(value, model.dir);
  if (found !== null) {
    assertKind(value, found, kind);
  }
  return model;
}

/** The plan for one entry: what kind of model it is, where its files are,
 *  its draft, and the settings it gives its own process. An entry with no
 *  kind is served as whatever it is. One with a kind is served as that
 *  kind, unless the catalog says otherwise. One with `vlm` must be a chat
 *  model mlx-vlm has been tested with. */
export function planTarget(entry: ServedModel, cacheDir: string): Planned {
  const undrafted = planUndrafted(entry, cacheDir);
  checkEntryFields(undrafted, entry);
  const planned = withDraft(undrafted, entry, cacheDir);
  return {
    ...planned,
    lazy: entry.lazy === true,
    limits: limitsOf(entry),
    prefillStep: entry.prefillStep,
  };
}

/** The reply limits an entry gives, leaving out the ones it does not. */
function limitsOf(entry: ServedModel): ReplyLimits {
  const limits: ReplyLimits = {};
  if (entry.reasoningBudget !== undefined) limits.reasoningBudget = entry.reasoningBudget;
  if (entry.hedgeLimit !== undefined) limits.hedgeLimit = entry.hedgeLimit;
  if (entry.repeatLimit !== undefined) limits.repeatLimit = entry.repeatLimit;
  if (entry.limitAnswers !== undefined) limits.limitAnswers = entry.limitAnswers;
  return limits;
}

/** The entry fields that only some chat runtimes take, by the name each
 *  has in `CHAT_RUNTIMES[runtime].flags`. */
const RUNTIME_FIELDS: ChatFlag[] = [
  "reasoningBudget",
  "hedgeLimit",
  "repeatLimit",
  "limitAnswers",
  "prefillStep",
  "draft",
];

/** Refuses a field the planned model's runtime does not take. Which
 *  runtime takes which field is `CHAT_RUNTIMES[runtime].flags`, the table
 *  `withDraft` reads too; a model that is not a chat model takes none. */
function checkEntryFields(planned: Planned, entry: ServedModel): void {
  const takes = chatSpecOf(planned)?.flags ?? [];
  for (const field of RUNTIME_FIELDS) {
    if (entry[field] !== undefined && !takes.includes(field)) {
      throw new Error(`${field} is not taken by ${labelOf(planned)} (${entry.model}).`);
    }
  }
}

/** Refuses a model named twice. Names are compared after planning, so two
 *  spellings of one model are caught. */
function refuseDuplicates(planned: Planned[]): void {
  const seen: string[] = [];
  for (const plan of planned) {
    if (seen.includes(plan.name)) {
      throw new Error(`${plan.name} is named twice.`);
    }
    seen.push(plan.name);
  }
}

function planUndrafted(entry: ServedModel, cacheDir: string): Planned {
  const { model: value, kind, backend } = entry;
  if (entry.vlm !== true) {
    return planModel(value, cacheDir, kind, backend);
  }
  if (kind !== undefined && kind !== "chat") {
    throw new Error(`vlm is for a chat model, and ${value} is given the kind "${kind}".`);
  }
  const model = planRequired(value, cacheDir, "chat", backend);
  const architecture = architectureOfModelDir(model.dir);
  if (!VLM_ARCHITECTURES.includes(architecture)) {
    throw new Error(
      `${model.dir} has the architecture ${architecture || "(missing)"}.\n` +
        `"vlm": true has been tested with: ${VLM_ARCHITECTURES.join(", ")}.`,
    );
  }
  return { ...model, runtime: "mlx-vlm" };
}

/** The planned model with its draft attached, when its entry names one.
 *  The draft is planned like a served model, so it is found, checked, and
 *  sized the same way, but it gets no route: requests go to the model it
 *  drafts for. `checkEntryFields` has already refused a draft for a model
 *  whose runtime takes none. */
function withDraft(model: Planned, entry: ServedModel, cacheDir: string): Planned {
  if (entry.draft === undefined) {
    return model;
  }
  // Nobody named the draft's kind, so "chat" is a requirement here: a
  // draft the record or files say is something else is refused, and one
  // whose kind nothing says is taken as chat.
  const draft = planRequired(entry.draft, cacheDir, "chat");
  return {
    ...model,
    draft: {
      name: draft.name,
      dir: draft.dir,
      sizeBytes: draft.sizeBytes,
      tokens: entry.draftTokens ?? DEFAULT_DRAFT_TOKENS,
    },
  };
}

/** The chat server settings for one model: the machine's, with its own
 *  reply limits, prefill step and draft. */
function settingsFor(model: Planned, shared: ChatServerSettings): ChatServerSettings {
  const own: ChatServerSettings = {
    ...shared,
    limits: model.limits,
    prefillStepSize: model.prefillStep ?? shared.prefillStepSize,
  };
  if (model.draft === undefined) {
    return own;
  }
  return { ...own, draft: { dir: model.draft.dir, tokens: model.draft.tokens } };
}

/** What to do about a model whose kind nothing says. A config entry can
 *  name any kind. A chat model is told what the files need. */
function unknownKindMessage(value: string): string {
  return [
    `agency cannot tell from its files what kind of model ${value} is.`,
    `If it is an embedding, speech, or image model, name the kind in a serve config`,
    `(agency local serve --file <file>), with one of these in "models":`,
    `  ${kindEntry(value, "embedding")}`,
    `  ${kindEntry(value, "speech")}`,
    `  ${kindEntry(value, "image")}`,
    `A chat model needs a config.json whose "architectures" names a class ending in ` +
      `ForCausalLM or ForConditionalGeneration.`,
  ].join("\n");
}

/** A model in the banner. `dir` is where it was found, when there is one,
 *  so the banner can read which vision family it is. */
export type BannerModel = {
  name: string;
  kind: ServeKind;
  dir?: string;
  runtime?: ChatRuntime | null;
  backend?: Backend;
  lazy?: boolean;
};

/** The line of Agency code the banner suggests for each vision function,
 *  given the served model's name. */
const TRY_VISION: Record<VisionFamily["tryIt"], (name: string) => string> = {
  tagImage: (name) => `tagImage("drawing.png", "${name}")`,
  detectObjects: (name) => `detectObjects("drawing.png", ["cat"], "${name}")`,
  embedImage: (name) => `embedImage("drawing.png", "${name}")`,
};

/** The image families that only edit pictures: they refuse a prompt with
 *  no picture, so the banner's example passes one. These are the rows of
 *  `FAMILIES` in diffusersImageRules.py with no plain class, and a test
 *  compares the two. */
export const EDIT_ONLY_IMAGE_FAMILIES = ["QwenImageEditPlusPipeline"];

/** The `generateImageLocal` call the banner suggests for an image model,
 *  read from the `_class_name` in its model_index.json. */
function tryImage(model: BannerModel): string {
  const className =
    model.dir === undefined ? undefined : readModelJson(model.dir, "model_index.json")?._class_name;
  if (typeof className === "string" && EDIT_ONLY_IMAGE_FAMILIES.includes(className)) {
    return `generateImageLocal("put a red hat on the cat", "${model.name}", images: ["cat.png"])`;
  }
  return `generateImageLocal("a lighthouse in a storm", "${model.name}")`;
}

/** The suffix after a model's name in the banner. Chat models get none. */
const BANNER_SUFFIX: Record<ServeKind, string> = {
  chat: "",
  embedding: "  (embeddings)",
  speech: "  (speech)",
  image: "  (images)",
  vision: "  (vision)",
  controlnet: "  (controlnet)",
};

/** What `serve` prints once every process is ready: the models, in plan
 *  order, and a sample command for the first model of each kind. */
export function servingBanner(port: number, models: BannerModel[]): string[] {
  const count = models.length;
  const lines = [`Serving ${count} model${count === 1 ? "" : "s"} on http://127.0.0.1:${port}/v1:`];
  for (const model of models) {
    const note = chatSpecOf(model)?.bannerNote ?? BANNER_SUFFIX[model.kind];
    const backend = model.backend === undefined ? "" : `  [${model.backend}]`;
    lines.push(`  ${model.name}${backend}${note}${model.lazy === true ? "  (on demand)" : ""}`);
  }
  const first = (kind: ServeKind) => models.find((model) => model.kind === kind)?.name;
  for (const [runtime, spec] of Object.entries(CHAT_RUNTIMES)) {
    const model = models.find((m) => m.kind === "chat" && (m.runtime ?? "mlx-lm") === runtime);
    if (model !== undefined) {
      lines.push(...spec.example(model.name));
    }
  }
  const embedding = first("embedding");
  if (embedding !== undefined) {
    lines.push(
      "",
      "  For memory, set in agency.json:",
      `    "memory": { "dir": ".agency-memory", "embeddings": { "model": "${embedding}", "provider": "mlx" } }`,
    );
  }
  const speech = first("speech");
  if (speech !== undefined) {
    lines.push(
      "",
      "  In Agency code:",
      `    import { speakLocal } from "std::speech"`,
      `    speakLocal("Hello there.", "${speech}")`,
    );
  }
  const image = models.find((model) => model.kind === "image");
  if (image !== undefined) {
    lines.push(
      "",
      "  In Agency code:",
      `    import { generateImageLocal } from "std::image"`,
      `    ${tryImage(image)}`,
    );
  }
  const vision = models.find((model) => model.kind === "vision");
  if (vision !== undefined) {
    // The ONNX tagger has no config, and so no family here: it tags.
    const family = vision.dir === undefined ? undefined : visionFamilyOf(vision.dir);
    const tryIt = family?.tryIt ?? "tagImage";
    lines.push(
      "",
      "  In Agency code:",
      `    import { ${tryIt} } from "std::vision"`,
      `    ${TRY_VISION[tryIt](vision.name)}`,
    );
  }
  return lines;
}

/** The config an `agency local serve` command line asks for: the names,
 *  each loaded at startup, or the `--file` serve config. `--port` outranks
 *  the file's port, and 8080 is used when neither gives one. Null when it
 *  names nothing, so the picker asks. Names and `--file` together are
 *  refused: one place says what is served. */
export function configFromCommandLine(
  values: string[],
  opts: ServeCommandLine,
): ServeConfig | null {
  if (values.length > 0 && opts.file !== undefined) {
    throw new Error(
      `Name models on the command line or in --file ${opts.file}, not both. ` +
        `Put ${values.join(", ")} in the file's "models".`,
    );
  }
  const base: ServeConfig | null =
    opts.file !== undefined
      ? readServeConfig(opts.file)
      : values.length > 0
        ? parseServeConfig({ models: values }, process.cwd())
        : null;
  if (base === null) {
    return null;
  }
  const config: ServeConfig = { ...base, port: opts.port ?? base.port ?? DEFAULT_SERVE_PORT };
  if (opts.logPrompts === true) {
    config.logPrompts = true;
  }
  return config;
}

/** Serves what a serve config names: its models and its settings. */
export function serveConfig(
  config: ServeConfig,
  deps: ServeDeps = realDeps(),
): Promise<ServeHandle> {
  const settings: ServeSettings = {
    port: config.port,
    maxTokens: config.maxTokens,
    logPrompts: config.logPrompts,
  };
  return serveTargets(config.models, settings, deps);
}

/** The loader behind the load route and the handle's `load`: it plans an
 *  entry the way `serve` does, records the plan for the pool's spawn, and
 *  checks the planned kind's Python modules before the model is added. */
function loaderFor(args: {
  pool: ModelPool;
  servedAs: Record<string, ServedAs>;
  plannedByName: Record<string, Planned>;
  python: string;
  deps: ServeDeps;
}): (entry: ServedModel) => Promise<string> {
  const { pool, servedAs, plannedByName, python, deps } = args;
  return createLoader({
    pool,
    servedAs,
    plan: (entry) => {
      const model = planTarget(entry, deps.cacheDir);
      // A model served now keeps its plan; another spelling of it must not
      // change how its next spawn starts.
      if (pool.plan(model.name) === undefined) {
        plannedByName[model.name] = model;
      }
      return { plan: modelPlanOf(model), servedAs: servedAsOf(entry, model) };
    },
    checkRuntime: (plan) => {
      const needs = modulesFor(plannedByName[plan.model]);
      const missing = checkPython(python, deps.exec, needs);
      return missing === "ok" ? null : pythonMissingMessage(python, deps.home, missing, needs);
    },
  });
}

/** How a planned model is served, for a later load to compare with. */
function servedAsOf(entry: ServedModel, model: Planned): ServedAs {
  return { entry, kind: model.kind, backend: model.backend, runtime: model.runtime };
}

/** What the pool needs to know about a planned model. */
function modelPlanOf(model: Planned): ModelPlan {
  return {
    model: model.name,
    upstreamModel: model.dir,
    label: labelOf(model),
    kind: model.kind,
    rules: chatSpecOf(model)?.rules ?? null,
    lazy: model.lazy,
    needBytes: estimatedNeed(model),
    stopsOnClose: chatSpecOf(model)?.stopsOnClose ?? (() => true),
  };
}

/** Resolve, check, start one process per model, and open the door. */
export async function serveTargets(
  models: ServedModel[],
  settings: ServeSettings,
  deps: ServeDeps = realDeps(),
): Promise<ServeHandle> {
  const maxTokens = settings.maxTokens ?? 16384;
  const planned = models.map((entry) => planTarget(entry, deps.cacheDir));
  refuseDuplicates(planned);
  if (planned.length === 0) {
    throw new Error("Name at least one model to serve.");
  }
  // A draft is loaded by the server of the model it drafts for, so the
  // memory warning counts it with that model. A lazy model is loaded on
  // demand, so it is not counted: the warning is about what loads together.
  const warning = memoryWarning(
    planned
      .filter((p) => !p.lazy)
      .flatMap((p) => (p.draft === undefined ? [p.sizeBytes] : [p.sizeBytes, p.draft.sizeBytes])),
    deps.totalmem(),
  );
  if (warning !== null) {
    deps.log(warning);
  }
  const python = choosePython(
    settings.python,
    deps.configuredPython,
    deps.env.AGENCY_MLX_PYTHON,
    deps.home,
  );
  // The modules the planned kinds import, each once, in plan order.
  const modules = planned
    .flatMap(modulesFor)
    .filter((module, index, all) => all.indexOf(module) === index);
  const problem = checkPython(python, deps.exec, modules);
  if (problem !== "ok") {
    throw new Error(pythonMissingMessage(python, deps.home, problem, modules));
  }

  const shared: ChatServerSettings = {
    maxTokens,
    promptCacheBytes: promptCacheBudget(deps.totalmem()),
    prefillStepSize: prefillStepSize(deps.totalmem()),
    limits: {},
  };
  const plannedByName: Record<string, Planned> = Object.fromEntries(
    planned.map((model) => [model.name, model]),
  );
  const servedAs: Record<string, ServedAs> = Object.fromEntries(
    planned.map((model, index) => [model.name, servedAsOf(models[index], model)]),
  );
  const pool = createModelPool(planned.map(modelPlanOf), {
    now: Date.now,
    availableMemory: deps.availableMemory,
    allowOvercommit: deps.env.AGENCY_ALLOW_MEMORY_OVERCOMMIT === "1",
    log: deps.log,
    wait: deps.wait,
    spawn: async (plan) => {
      const model = plannedByName[plan.model];
      const port = await deps.freePort();
      if (model.draft !== undefined) {
        deps.log(
          `Drafting for ${model.name} with ${model.draft.name} (${formatGB(model.draft.sizeBytes)})`,
        );
      }
      const args = argsFor(
        model,
        port,
        settingsFor(model, shared),
        deps.cacheDir,
        deps.adaptersDir,
        deps.controlnetsDir,
      );
      return { child: deps.spawn(python, args), port };
    },
    waitReady: (plan, running, gone) =>
      waitUntilLoaded(running.port, plan.upstreamModel, {
        fetch: deps.fetch,
        gone,
        kind: plan.kind,
        label: plan.label,
      }),
  });
  for (const model of planned.filter((p) => !p.lazy)) {
    deps.log(`Loading ${model.name} (${formatGB(model.sizeBytes)})…`);
    const started = Date.now();
    try {
      await pool.load(model.name);
    } catch (err) {
      await pool.stopAll();
      throw err;
    }
    deps.log(`  ready in ${formatElapsed(Date.now() - started)}`);
  }

  const load = loaderFor({ pool, servedAs, plannedByName, python, deps });

  let requestShutdown: () => void = () => {};
  const shutdownRequested = new Promise<void>((resolve) => {
    requestShutdown = resolve;
  });
  let door: FrontDoor;
  try {
    door = await startFrontDoor(
      settings.port ?? 0,
      pool,
      {
        log: deps.log,
        verbose: settings.logPrompts === true,
        color: deps.useColor ? color : plainColor,
      },
      maxTokens,
      () => requestShutdown(),
      load,
    );
  } catch (err) {
    await pool.stopAll();
    throw err;
  }
  // The same close, however many times it is asked for: the shutdown
  // route, Ctrl-C, and the caller may each ask.
  let closing: Promise<void> | null = null;
  const close = (): Promise<void> => {
    if (closing === null) {
      closing = (async () => {
        door.refuseNew();
        await pool.stopAll();
        await door.close();
      })();
    }
    return closing;
  };
  void shutdownRequested.then(close);
  for (const line of servingBanner(door.port, planned)) {
    deps.log(line);
  }
  /** The served name `name` stands for, or the front door's 404 message. */
  const served = (name: string): string => {
    const found = servedNameOf(pool.models(), name);
    if (found === undefined) {
      throw new Error(notServedMessage(pool.models(), name, ""));
    }
    return found;
  };
  return {
    port: door.port,
    url: `http://127.0.0.1:${door.port}/v1`,
    get models() {
      return pool.models();
    },
    failure: pool.failure,
    status: pool.status,
    load: (model) => load(typeof model === "string" ? { model } : model),
    unload: async (model) => pool.unload(served(model)),
    cancel: async (model) => {
      await door.cancel(served(model));
    },
    shutdownRequested,
    close,
  };
}

/** The served name `name` stands for: `name` itself when it is served (or
 *  `default_model` on a one-model server), else the name it resolves to,
 *  when that is served. Undefined otherwise. It resolves without planning:
 *  nothing is downloaded and a name that resolves to nothing is not served.
 *  Requests do not use this; they name a served model. */
export function servedNameOf(served: string[], name: string): string | undefined {
  const listed = servedModelFor(served, name);
  if (listed !== undefined) {
    return listed;
  }
  let resolved: string;
  try {
    resolved = _mlxServedName(_resolveModel(name));
  } catch {
    return undefined;
  }
  return served.includes(resolved) ? resolved : undefined;
}

/** The config for the models the picker's person ticks, or null when they
 *  tick none. */
async function pickedConfig(opts: ServeCommandLine): Promise<ServeConfig | null> {
  const picked = await pickModelsToServe(realPickDeps(defaultCacheDir()));
  return picked.length === 0 ? null : configFromCommandLine(picked, opts);
}

/** The CLI entry: serve until Ctrl-C, or until a process dies. With no
 *  model named and no config, ask which of the downloaded ones to serve. */
export async function localServe(values: string[], opts: ServeCommandLine): Promise<void> {
  let handle: ServeHandle;
  try {
    const config = configFromCommandLine(values, opts) ?? (await pickedConfig(opts));
    if (config === null) {
      // Cancelled, or nothing ticked: nothing to serve, and nothing wrong.
      return;
    }
    handle = await serveConfig(config);
  } catch (err) {
    console.error((err as Error).message);
    process.exit(1);
  }
  const stop = () => {
    void handle.close().then(() => process.exit(0));
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  const ended = await Promise.race([
    handle.failure.then((why) => ({ why })),
    handle.shutdownRequested.then(() => ({ why: null })),
  ]);
  if (ended.why !== null) {
    console.error(ended.why);
  }
  await handle.close();
  process.exit(ended.why === null ? 0 : 1);
}

export type ChatRuntime = "mlx-lm" | "mlx-vlm";
export type ChatFlag =
  "reasoningBudget" | "hedgeLimit" | "repeatLimit" | "limitAnswers" | "prefillStep" | "draft";
export type ChatLaunch = { modelDir: string; port: number; settings: ChatServerSettings };
export type ChatRuntimeSpec = {
  program: string;
  modules: string[];
  args: (launch: ChatLaunch) => string[];
  flags: ChatFlag[];
  bannerNote: string;
  example: (name: string) => string[];
  rules: RequestRules | null;
  /** Whether the runtime stops generating when the connection to it
   *  closes, for a request with this body. What happens after a client
   *  leaves, by kind of model:
   *
   *  image                          stops after the step in progress
   *  speech                         stops at the next check for a closed
   *                                 connection
   *  vision                         a request waiting its turn is dropped;
   *                                 one that started finishes in seconds
   *  embedding                      finishes, in under a second
   *  chat on mlx-lm                 stops; the server looks at the
   *                                 connection on a clock
   *  chat on mlx-vlm, streamed      stops
   *  chat on mlx-vlm, not streamed  keeps generating until the reply is
   *                                 complete
   *
   *  Only the last row is false, and `cancel` stops that process. */
  stopsOnClose: (body: Record<string, unknown>) => boolean;
};

function runLocalExample(name: string): string[] {
  const spelled = path.isAbsolute(name) ? name : `mlx:${name}`;
  return ["", `  agency run --local ${spelled} your.agency`, `  agency agent --local ${spelled}`];
}

export const CHAT_RUNTIMES: Record<ChatRuntime, ChatRuntimeSpec> = {
  "mlx-lm": {
    program: "mlx_lm.server",
    modules: ["mlx_lm", "llguidance"],
    args: (launch) => serveArgs(chatServerScript(), launch.modelDir, launch.port, launch.settings),
    flags: ["reasoningBudget", "hedgeLimit", "repeatLimit", "limitAnswers", "prefillStep", "draft"],
    bannerNote: "",
    example: runLocalExample,
    rules: null,
    stopsOnClose: () => true,
  },
  "mlx-vlm": {
    program: "mlx_vlm.server",
    modules: ["mlx_vlm"],
    args: (launch) =>
      vlmServeArgs(vlmServerScript(), launch.modelDir, launch.port, launch.settings.maxTokens),
    flags: [],
    bannerNote: "  (chat with images)",
    example: imageChatExample,
    rules: MLX_VLM_RULES,
    stopsOnClose: (body) => body.stream === true,
  },
};

function chatSpecOf(model: BannerModel): ChatRuntimeSpec | null {
  return model.kind === "chat" ? CHAT_RUNTIMES[model.runtime ?? "mlx-lm"] : null;
}
