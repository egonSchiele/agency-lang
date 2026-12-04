import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import * as zlib from "node:zlib";
import { imageServerScript, modelPlanOf, planTarget } from "./localServe.js";
import { startFrontDoor, type FrontDoor } from "./mlxServer.js";
import { createModelPool, type ModelPlan } from "./modelPool.js";
import {
  cliIsBuilt,
  makeTempDir,
  removeTempDir,
  runAgency,
  type CliRun,
} from "./cliSpawnTestHelpers.js";
import { generateImage } from "../local/calls.js";

// The contract between the front door of `agency local serve` and the
// Python servers behind it. Every other test of the door uses a fake model
// process that accepts anything, so nothing compared what the door forwards
// with what the real servers accept. That is how the door came to add
// max_tokens to every image request, which the image server refuses (#1616).
//
// Here the requests come from a real Agency program, run with `agency run`,
// so they are built by the real std:: functions and the real LLM client (the
// helpers in image.test.ts and speech.test.ts swap in a mock client, which
// never reaches a door). The models are planned by serve's own planning
// code, the door is the real one, and each forwarded body goes to the real
// Python request check of the server that would receive it.

const CLI_DIR = path.dirname(imageServerScript());
const hasPython3 = spawnSync("python3", ["--version"], { stdio: "ignore" }).error === undefined;

/** Each fixture model folder: the files that make serve plan it as its
 *  kind. The weights are empty files; nothing loads them. */
const MODELS: Record<string, { kind: string; files: Record<string, unknown> }> = {
  sdxl: {
    kind: "image",
    files: {
      "model_index.json": {
        _class_name: "StableDiffusionXLPipeline",
        unet: ["diffusers", "UNet2DConditionModel"],
        vae: ["diffusers", "AutoencoderKL"],
      },
      "unet/diffusion_pytorch_model.safetensors": "",
    },
  },
  owlv2: {
    kind: "vision",
    files: {
      "config.json": { architectures: ["Owlv2ForObjectDetection"] },
      "model.safetensors": "",
    },
  },
  florence: {
    kind: "vision",
    files: {
      "config.json": { architectures: ["Florence2ForConditionalGeneration"] },
      "model.safetensors": "",
    },
  },
  dinov2: {
    kind: "vision",
    files: { "config.json": { architectures: ["Dinov2Model"] }, "model.safetensors": "" },
  },
  tts: {
    kind: "speech",
    files: {
      "config.json": { model_type: "qwen3_tts", tts_model_type: "custom_voice" },
      "model.safetensors": "",
    },
  },
  embedder: {
    kind: "embedding",
    files: { "config.json": { architectures: ["Qwen3Model"] }, "model.safetensors": "" },
  },
};

type Call = {
  label: string;
  /** The call, given the quoted path of a fixture model and the door's URL. */
  code: (model: (name: string) => string, door: string) => string;
  route: string;
};

/** The calls the program makes that return a Result, in order. speakLocal
 *  comes after them (it throws instead), asking for wav at speed 1, which
 *  needs no ffmpeg; the unit-test job has none. */
const CALLS: Call[] = [
  {
    label: "image",
    code: (m) => `generateImageLocal("a lighthouse", ${m("sdxl")})`,
    route: "/v1/images/generations",
  },
  {
    label: "controlnet",
    code: (m) =>
      `generateImageLocal("a lighthouse", ${m("sdxl")}, controlnet: "scribble", controlImage: "photo.png")`,
    route: "/v1/images/generations",
  },
  {
    label: "detectObjects",
    code: (m) => `detectObjects("photo.png", ["cat"], ${m("owlv2")})`,
    route: "/v1/vision/detections",
  },
  {
    label: "tagImage",
    code: (m) => `tagImage("photo.png", ${m("florence")})`,
    route: "/v1/vision/tags",
  },
  {
    label: "captionImage",
    code: (m) => `captionImage("photo.png", ${m("florence")})`,
    route: "/v1/vision/captions",
  },
  {
    label: "embedImage",
    code: (m) => `embedImage("photo.png", ${m("dinov2")})`,
    route: "/v1/vision/embeddings",
  },
  {
    label: "findRegions",
    code: (m) => `findRegions("photo.png", ${m("florence")})`,
    route: "/v1/vision/regions",
  },
  {
    label: "embed",
    code: (m, door) => `embed("hello", ${m("embedder")}, provider: "mlx", baseUrl: "${door}")`,
    route: "/v1/embeddings",
  },
];

const ROUTES = [...CALLS.map((c) => c.route), "/v1/audio/speech"];

/** The effects the program raises, approved; anything else is rejected, so
 *  an effect added later fails the run with a clear message instead of
 *  waiting for an answer until the timeout. */
const POLICY = {
  "std::readImage": [{ action: "approve" }],
  "std::vision": [{ action: "approve" }],
  "std::localSpeech": [{ action: "approve" }],
  "*": [{ action: "reject", rejectMessage: "not in the contract test's policy" }],
};

/** A 64x64 black PNG: big enough for the image server's size checks. */
function png(): Buffer {
  const table = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (bytes: Buffer) => {
    let c = 0xffffffff;
    for (const byte of bytes) c = table[(c ^ byte) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const typed = Buffer.concat([Buffer.from(type), data]);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc(typed));
    return Buffer.concat([length, typed, sum]);
  };
  const side = 64;
  const header = Buffer.alloc(13);
  header.writeUInt32BE(side, 0);
  header.writeUInt32BE(side, 4);
  header[8] = 8; // bit depth
  header[9] = 2; // truecolor
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", zlib.deflateSync(Buffer.alloc(side * (side * 3 + 1)))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** The smallest reply the stdlib accepts on each route. */
function fakeReply(route: string): { type: string; body: string | Buffer } | null {
  if (route === "/v1/audio/speech") {
    // speakLocal asks for raw PCM and wraps it itself.
    return { type: "audio/pcm", body: Buffer.alloc(480) };
  }
  const replies: Record<string, unknown> = {
    "/v1/images/generations": { data: [{ b64_json: png().toString("base64"), seed: 1 }] },
    "/v1/vision/detections": { detections: [] },
    "/v1/vision/tags": { tags: [] },
    "/v1/vision/captions": { caption: "a picture" },
    "/v1/vision/embeddings": { embeddings: [[0.1, 0.2]] },
    "/v1/vision/regions": { regions: [] },
    "/v1/embeddings": {
      object: "list",
      data: [{ object: "embedding", index: 0, embedding: [0.1, 0.2, 0.3] }],
      model: "embedder",
      usage: { prompt_tokens: 1, total_tokens: 1 },
    },
  };
  return route in replies
    ? { type: "application/json", body: JSON.stringify(replies[route]) }
    : null;
}

type Recorded = { route: string; body: Record<string, unknown> };

/** Runs each recorded body through the request check of the server it is
 *  for, the way that server calls it, and prints "accepted" or the refusal
 *  for each. `body.model` is the model's folder: the door replaces the name
 *  with it. The image server only names the ControlNets folder here;
 *  whether the ControlNet exists is checked when one loads. */
const PYTHON_CHECK = `
import json, os, sys
sys.path.insert(0, sys.argv[1])
import diffusersImageRules as image
import visionRules as vision
import mlxSpeechRules as speech

def config(model_dir, name):
    with open(os.path.join(model_dir, name)) as f:
        return json.load(f)

job = json.load(sys.stdin)
results = []
for request in job["requests"]:
    route, body = request["route"], request["body"]
    model_dir = body["model"]
    try:
        if route == "/v1/images/generations":
            rules = image.FAMILIES[config(model_dir, "model_index.json")["_class_name"]]
            image.check_request(rules, body, None, job["controlnets_dir"])
        elif route.startswith("/v1/vision/"):
            rules = vision.family_of(os.listdir(model_dir), config(model_dir, "config.json"))
            vision.check_request(rules, vision.route_of_path(route), body)
        elif route == "/v1/audio/speech":
            family = speech.family_of(config(model_dir, "config.json"))
            speech.check_request(family, job["speakers"], body)
        else:
            raise ValueError(f"no Python check for {route}")
        results.append("accepted")
    except Exception as e:
        results.append(f"refused: {e}")
print(json.dumps(results))
`;

function pythonVerdicts(requests: Recorded[], controlnetsDir: string): string[] {
  const run = spawnSync("python3", ["-c", PYTHON_CHECK, CLI_DIR], {
    input: JSON.stringify({ requests, controlnets_dir: controlnetsDir, speakers: ["vivian"] }),
    // No __pycache__ next to the source.
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
  });
  expect(run.stderr.toString()).toBe("");
  return JSON.parse(run.stdout.toString());
}

describe.skipIf(!cliIsBuilt)(
  "agency local serve: what the door forwards, the servers accept",
  () => {
    let root: string;
    let modelsDir: string;
    let upstream: http.Server;
    let door: FrontDoor;
    let plans: ModelPlan[];
    let run: CliRun;
    const recorded: Recorded[] = [];
    const model = (name: string) => path.join(modelsDir, name);

    beforeAll(async () => {
      root = makeTempDir("serve-contract-");
      modelsDir = path.join(root, "models");
      for (const [name, { files }] of Object.entries(MODELS)) {
        for (const [file, content] of Object.entries(files)) {
          const target = path.join(modelsDir, name, file);
          fs.mkdirSync(path.dirname(target), { recursive: true });
          fs.writeFileSync(target, typeof content === "string" ? content : JSON.stringify(content));
        }
      }

      // One fake model process for every model: it records each request and
      // answers it.
      upstream = http.createServer((req, res) => {
        let raw = "";
        req.on("data", (chunk) => (raw += chunk));
        req.on("end", () => {
          const route = req.url ?? "";
          recorded.push({ route, body: raw === "" ? {} : JSON.parse(raw) });
          const reply = fakeReply(route);
          res.writeHead(reply ? 200 : 404, { "content-type": reply?.type ?? "application/json" });
          res.end(
            reply?.body ?? JSON.stringify({ error: { message: `no fake reply for ${route}` } }),
          );
        });
      });
      await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", () => resolve()));
      const upstreamPort = (upstream.address() as { port: number }).port;

      // Planned the way serve plans them, so the kind the door decides by
      // comes from the real planning code.
      plans = Object.keys(MODELS).map((name) =>
        modelPlanOf(planTarget({ model: model(name) }, modelsDir)),
      );
      const pool = createModelPool(plans, {
        now: Date.now,
        spawn: async () => ({ child: { on: () => {}, kill: () => {} }, port: upstreamPort }),
        waitReady: async () => {},
        availableMemory: async () => ({ available: 1e12, total: 1e12 }),
        allowOvercommit: false,
        log: () => {},
        wait: async () => {},
      });
      for (const plan of plans) {
        await pool.load(plan.model);
      }
      // 16384 is the reply limit `agency local serve` gives the door.
      door = await startFrontDoor(0, pool, undefined, 16384);
      const doorUrl = `http://127.0.0.1:${door.port}/v1`;

      // The program runs in a project of its own with a HOME of its own, so
      // no agency.json on this machine can point it at a real server.
      const project = path.join(root, "project");
      fs.mkdirSync(path.join(project, "home"), { recursive: true });
      fs.writeFileSync(path.join(project, "agency.json"), "{}");
      fs.writeFileSync(path.join(project, "photo.png"), png());
      fs.writeFileSync(path.join(project, "policy.json"), JSON.stringify(POLICY));
      const quoted = (name: string) => JSON.stringify(model(name));
      fs.writeFileSync(
        path.join(project, "main.agency"),
        [
          `import { generateImageLocal } from "std::image"`,
          `import { detectObjects, tagImage, captionImage, embedImage, findRegions } from "std::vision"`,
          `import { speakLocal } from "std::speech"`,
          `import { embed } from "std::embedding"`,
          ``,
          `def report(label: string, r: any) {`,
          `  if (r is failure(why)) {`,
          `    print("FAIL \${label}: \${why}")`,
          `  } else {`,
          `    print("OK \${label}")`,
          `  }`,
          `}`,
          ``,
          `node main() {`,
          ...CALLS.map((c) => `  report("${c.label}", ${c.code(quoted, doorUrl)})`),
          `  speakLocal("Hello.", ${quoted("tts")}, outputFile: "hello.wav", format: "wav")`,
          `  print("OK speakLocal")`,
          `}`,
          ``,
        ].join("\n"),
      );
      run = await runAgency(project, ["run", "--policy", "policy.json", "main.agency"], {
        HOME: path.join(project, "home"),
        MLX_BASE_URL: doorUrl,
      });
    }, 90_000);

    afterAll(async () => {
      await door?.close();
      await new Promise<void>((resolve) =>
        upstream ? upstream.close(() => resolve()) : resolve(),
      );
      if (root) {
        removeTempDir(root);
      }
    });

    it("plans each fixture as the kind it is", () => {
      expect(plans.map((plan) => plan.kind)).toEqual(Object.values(MODELS).map((m) => m.kind));
    });

    it("runs every call through the door", () => {
      const labels = [...CALLS.map((c) => c.label), "speakLocal"];
      expect(run.stdout.split("\n").filter((line) => /^(OK|FAIL) /.test(line))).toEqual(
        labels.map((label) => `OK ${label}`),
      );
      expect(run.code, run.stderr).toBe(0);
    });

    it("sends each call to its model once, on its route", () => {
      // A call that stops reaching the door fails here, instead of leaving
      // nothing for the checks below to look at.
      expect(recorded.slice(0, ROUTES.length).map((r) => r.route)).toEqual(ROUTES);
    });

    it("adds no reply length to a request for a model that is not a chat model", () => {
      for (const { body } of recorded) {
        expect(body).not.toHaveProperty("max_tokens");
        expect(body).not.toHaveProperty("max_completion_tokens");
      }
    });

    it.skipIf(!hasPython3)(
      "forwards image, vision, and speech requests the Python servers accept",
      () => {
        // The embedding server has no request check of its own; the test above
        // covers what the door could add to it.
        const checked = recorded
          .slice(0, ROUTES.length)
          .filter((r) => r.route !== "/v1/embeddings");
        const verdicts = pythonVerdicts(checked, path.join(root, "controlnets"));
        expect(checked.map((r, i) => `${r.route}: ${verdicts[i]}`)).toEqual(
          checked.map((r) => `${r.route}: accepted`),
        );
      },
    );

    it.skipIf(!hasPython3)(
      "forwards what agency-lang/local's generateImage sends, and the server accepts it",
      async () => {
        const before = recorded.length;
        const out = await generateImage({
          model: model("sdxl"),
          prompt: "a lighthouse",
          baseUrl: `http://127.0.0.1:${door.port}/v1`,
        });
        expect(out.success).toBe(true);
        expect(recorded.length).toBe(before + 1);
        const request = recorded[before];
        expect(request.route).toBe("/v1/images/generations");
        expect(pythonVerdicts([request], path.join(root, "controlnets"))).toEqual(["accepted"]);
      },
    );
  },
);
