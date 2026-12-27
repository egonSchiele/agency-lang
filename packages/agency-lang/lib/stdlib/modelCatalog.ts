import type { Backend } from "./modelBackend.js";
import type { ModelKind } from "./modelKind.js";
import { isInGgufModelDir } from "./ggufModelDir.js";

/** The built-in model catalog: every entry `agency local list` shows
 *  without a download, with its backend, size, and license. */

/** The one field a catalog entry used to carry for both what a model
 *  returns and what it is good for. Split into `kind` and `tags`. Still
 *  read, from a remote catalog or an alias written before the split, and
 *  mapped by `kindOfCategory` and `tagsOfCategory` in `localModels.ts`. */
export type ModelCategory =
  | "general" // general-purpose chat / instruct
  | "coding" // SWE-tuned specialists
  | "reasoning" // chain-of-thought / R1-style distills
  | "writing" // prose and fiction
  | "science" // research and science questions
  | "uncensored" // refusals removed
  | "embedding" // returns vectors, not text
  | "speech" // returns audio, not text
  | "image"; // returns images, not text

/** What a chat model is good for, or what an image model does with a picture
 *  it is given. Free-form words for the list and the picker, never for
 *  routing; the kind does that. */
export type ModelTag = string;

export type ModelInfo = {
  /** Which engine runs the model. Required; must agree with `uri`. */
  backend: Backend;
  /** For llama-cpp, an `hf:` URI passed to `node-llama-cpp`'s
   *  `resolveModelFile`. For mlx, an `mlx:` URI naming a Hugging Face repo. */
  uri: string;
  /** Human-readable parameter count, e.g. "1.7B" or "70B". */
  params: string;
  /** Approximate download size in bytes: the Q4_K_M file, or the whole
   *  MLX repo at whatever quantization the entry names. */
  sizeBytes: number;
  /** What the model takes and returns. Decides which server runs it. */
  kind: ModelKind;
  /** For a chat model, what it is good for: "coding", "reasoning",
   *  "uncensored". Empty for a general one.
   *
   *  For an image model, what it does with a picture, named for the
   *  `generateImageLocal` parameter that takes it: "edits" follows an
   *  instruction about the pictures in `images`, and "redraws" draws over
   *  `startImage`. `diffusersImageRules.py` decides which a model takes,
   *  and a test in `diffusersImageServer.test.ts` keeps the two in step.
   *
   *  Empty for every other kind. */
  tags: ModelTag[];
  /** One-line "what is it good for" — shown by `agency local alias list`. */
  description: string;
  /** Native context window in tokens. For an image model, the longest
   *  prompt its text encoder reads, in tokens; a longer one is cut off. */
  contextWindow: number;
  /** The model's license, as a short lowercase name: an SPDX id such as
   *  `apache-2.0` or `mit`, or the name the model card gives a custom
   *  license, such as `qwen-community-1.0`. `agency local list` shows it.
   *  Never `other` or `unknown`, which say nothing about the terms.
   *
   *  Any license may be listed, once it is added to `knownLicenses` in the
   *  catalog shape test (`localModels.test.ts`), marked permissive or
   *  restricted. A new license fails that test until someone adds it on
   *  purpose. When it restricts who may use the model, the description
   *  says who needs the maker's permission (the test checks for the word
   *  "permission"). For example, `qwen3.8-flash-next`'s says a business
   *  that sells model hosting, or an AI coding or office assistant, needs
   *  Qwen's permission to use it commercially.
   *
   *  This must be the license the model itself DECLARES, never one inferred
   *  from its base model. Apache-2.0 is permissive, not copyleft — its §4 lets
   *  a derivative work carry different terms — so a fine-tune of an
   *  apache-2.0 base is not thereby apache-2.0. A model whose card declares no
   *  license (the Dolphin 3.0 Mistral fine-tunes, for one) does not belong
   *  here at all; add it locally with `agency local alias add` instead. */
  license: string;
  /** Pinned content SHA-256 (hex) of the resolved single-file GGUF, used to
   *  verify the download. Absent for sharded models (see issue #348). */
  sha256?: string;
  /** Other repos this model loads by name at runtime, as mlx: URIs.
   *  `agency local download` fetches them after the model into the same
   *  layout. The speech server finds them by repo id. */
  companions?: string[];
  /** How the model card says to sample: the temperature, and the top-p
   *  and top-k cut-offs on the tokens it may pick from. A call that names
   *  no temperature gets these on a local backend (see `withLocalDefaults`).
   *  An entry without them gets Agency's own local default. */
  sampling?: Sampling;
};

/** Sampling settings from a model card. `temperature` is required because
 *  a card that says anything says that; the cut-offs are optional. */
export type Sampling = {
  temperature: number;
  topP?: number;
  topK?: number;
};

/** Curated short-name → ModelInfo catalog. Each entry names its license;
 *  see `license` for what a restrictive one must say.
 *  Every repo comes from an uploader known to be legitimate: the lab
 *  that made the model, unsloth or ggml-org (the llama.cpp project) for
 *  GGUF, or mlx-community for MLX.
 *  One MLX entry, `glm-5.3-flash-mlx`, comes from Jundot, who wrote the
 *  oMLX server that runs it; mlx-community has no build of that model
 *  that runs well on a Mac.
 *  Ordered roughly by size within each grouping. */
export const CURATED_LOCAL_MODELS: Record<string, ModelInfo> = {
  // ── General ─────────────────────────────────────────────────────────────
  "smollm2-135m": {
    backend: "llama-cpp",
    uri: "hf:unsloth/SmolLM2-135M-Instruct-GGUF:Q4_K_M",
    params: "135M",
    sizeBytes: 105000000,
    kind: "chat",
    tags: [],
    contextWindow: 8192,
    license: "apache-2.0",
    description:
      "Smallest practical chat model. Used by the Agency integration tests, runs anywhere.",
    sha256: "ed5fa30c487b282ec156c29062f1222e5c20875a944ac98289dbd242e947f747",
  },
  "qwen3.5-0.8b": {
    backend: "llama-cpp",
    uri: "hf:unsloth/Qwen3.5-0.8B-GGUF:Q4_K_M",
    params: "0.8B",
    sizeBytes: 500000000,
    kind: "chat",
    tags: [],
    contextWindow: 131072,
    license: "apache-2.0",
    description: "Tiny model from Alibaba's current generation. Good edge-device default.",
    sha256: "bd258782e35f7f458f8aced1adc053e6e92e89bc735ba3be89d38a06121dc517",
    sampling: { temperature: 1.0, topP: 0.95, topK: 20 },
  },
  "qwen3.5-2b": {
    backend: "llama-cpp",
    uri: "hf:unsloth/Qwen3.5-2B-GGUF:Q4_K_M",
    params: "2B",
    sizeBytes: 1280000000,
    kind: "chat",
    tags: [],
    contextWindow: 131072,
    license: "apache-2.0",
    description: "Most popular modern small general model. Runs on CPU comfortably.",
    sha256: "aaf42c8b7c3cab2bf3d69c355048d4a0ee9973d48f16c731c0520ee914699223",
    sampling: { temperature: 1.0, topP: 0.95, topK: 20 },
  },
  "qwen3.5-4b": {
    backend: "llama-cpp",
    uri: "hf:unsloth/Qwen3.5-4B-GGUF:Q4_K_M",
    params: "4B",
    sizeBytes: 2400000000,
    kind: "chat",
    tags: [],
    contextWindow: 131072,
    license: "apache-2.0",
    description: "Strong multilingual small general workhorse from Alibaba.",
    sha256: "00fe7986ff5f6b463e62455821146049db6f9313603938a70800d1fb69ef11a4",
    sampling: { temperature: 1.0, topP: 0.95, topK: 20 },
  },
  "gemma-4-e2b": {
    backend: "llama-cpp",
    uri: "hf:unsloth/gemma-4-E2B-it-GGUF:Q4_K_M",
    params: "2B (E2B)",
    sizeBytes: 3110000000,
    kind: "chat",
    tags: [],
    contextWindow: 131072,
    license: "apache-2.0",
    description: "Smallest Gemma 4 for phones and thin laptops.",
    sha256: "740185b21d22ceb83a11c3aa62ad5842ef32c70f6096d756bbee85a1e4ec34b8",
    sampling: { temperature: 1.0, topP: 0.95, topK: 64 },
  },
  "gemma-4-e4b": {
    backend: "llama-cpp",
    uri: "hf:unsloth/gemma-4-E4B-it-GGUF:Q4_K_M",
    params: "4B (E4B)",
    sizeBytes: 4980000000,
    kind: "chat",
    tags: [],
    contextWindow: 131072,
    license: "apache-2.0",
    description:
      "Google's compact Gemma 4 (4.5B effective). ~5 GB, laptop-friendly multimodal model.",
    sha256: "85a896a047553e842f25297ee5b031d64ff30147d9c4af17b1e4b394cd1fab87",
    sampling: { temperature: 1.0, topP: 0.95, topK: 64 },
  },
  "granite-4.1-8b": {
    backend: "llama-cpp",
    uri: "hf:unsloth/granite-4.1-8b-GGUF:Q4_K_M",
    params: "8B",
    sizeBytes: 5350000000,
    kind: "chat",
    tags: [],
    contextWindow: 131072,
    license: "apache-2.0",
    description: "IBM's enterprise-tuned 8B. Built for retrieval, tool use, and long documents.",
    sha256: "0f45c1af986e9900bb3b6ba46a25937e1bb80426935bc242d88c9ca90e9f5c88",
  },
  "granite-4.2-3b": {
    backend: "llama-cpp",
    uri: "hf:ibm-granite/granite-4.2-3b-GGUF:Q4_K_M",
    params: "3B",
    sizeBytes: 2244000000,
    kind: "chat",
    tags: [],
    contextWindow: 131072,
    license: "apache-2.0",
    description: "IBM's small Granite 4.2. Tool use and retrieval on a laptop CPU.",
    sha256: "e0406663965846ae22a403456eb826ccce5f450840491f71952f18a7cb78e7d5",
    sampling: { temperature: 1.0, topP: 0.95 },
  },
  "granite-4.2-8b": {
    backend: "llama-cpp",
    uri: "hf:ibm-granite/granite-4.2-8b-GGUF:Q4_K_M",
    params: "8B",
    sizeBytes: 5348000000,
    kind: "chat",
    tags: [],
    contextWindow: 131072,
    license: "apache-2.0",
    description:
      "IBM's Granite 4.2, the newer granite-4.1-8b. Retrieval, tool use, long documents.",
    sha256: "16a9369d0805f80b7377d25d87f937a90c05dc04ad79173a52001e42c9aab311",
    sampling: { temperature: 1.0, topP: 0.95 },
  },
  "qwen3.5-9b": {
    backend: "llama-cpp",
    uri: "hf:unsloth/Qwen3.5-9B-GGUF:Q4_K_M",
    params: "9B",
    sizeBytes: 5500000000,
    kind: "chat",
    tags: [],
    contextWindow: 131072,
    license: "apache-2.0",
    description: "Modern medium general model with strong tool use.",
    sha256: "03b74727a860a56338e042c4420bb3f04b2fec5734175f4cb9fa853daf52b7e8",
    sampling: { temperature: 1.0, topP: 0.95, topK: 20 },
  },
  "gemma-4-12b": {
    backend: "llama-cpp",
    uri: "hf:unsloth/gemma-4-12b-it-GGUF:Q4_K_M",
    params: "12B",
    sizeBytes: 7120000000,
    kind: "chat",
    tags: [],
    contextWindow: 262144,
    license: "apache-2.0",
    description: "Google's mid-size Gemma 4 dense model. Strong multilingual multimodal use.",
    sha256: "0a270ec9fe6b34f4a0d33992b6135117b484ebc4766ab76b51d4ae8c457e4c42",
    sampling: { temperature: 1.0, topP: 0.95, topK: 64 },
  },
  "gpt-oss-20b": {
    backend: "llama-cpp",
    uri: "hf:unsloth/gpt-oss-20b-GGUF:Q4_K_M",
    params: "20B",
    sizeBytes: 12000000000,
    kind: "chat",
    tags: [],
    contextWindow: 131072,
    license: "apache-2.0",
    description: "OpenAI's open-weights release. Balanced general model for ~16 GB machines.",
    sha256: "c27536640e410032865dc68781d80a08b98f8db5e93575919af8ccc0568aeb4f",
    sampling: { temperature: 1.0, topP: 1.0 },
  },
  "mistral-small-3.1": {
    backend: "llama-cpp",
    uri: "hf:unsloth/Mistral-Small-3.1-24B-Instruct-2503-GGUF:Q4_K_M",
    params: "24B",
    sizeBytes: 14000000000,
    kind: "chat",
    tags: [],
    contextWindow: 131072,
    license: "apache-2.0",
    description: "Mistral's general 24B base model (also Devstral's foundation). Broad utility.",
    sha256: "6d670773c3908584349d41a5048d1472226b593c881fd394e8ac196c802e81e2",
    sampling: { temperature: 0.15 },
  },
  "mistral-small-3.2": {
    backend: "llama-cpp",
    uri: "hf:unsloth/Mistral-Small-3.2-24B-Instruct-2506-GGUF:Q4_K_M",
    params: "24B",
    sizeBytes: 14333000000,
    kind: "chat",
    tags: [],
    contextWindow: 131072,
    license: "apache-2.0",
    description:
      "Drop-in upgrade over 3.1. Better instruction following, far fewer runaway generations.",
    sha256: "a3cc56310807ed0d145eaf9f018ccda9ae7ad8edb41ec870aa2454b0d4700b3c",
    sampling: { temperature: 0.15 },
  },
  "qwen3.5-27b": {
    backend: "llama-cpp",
    uri: "hf:unsloth/Qwen3.5-27B-GGUF:Q4_K_M",
    params: "27B",
    sizeBytes: 16000000000,
    kind: "chat",
    tags: [],
    contextWindow: 131072,
    license: "apache-2.0",
    description: "Modern dense general 27B. The practical ceiling for most workstations.",
    sha256: "84b5f7f112156d63836a01a69dc3f11a6ba63b10a23b8ca7a7efaf52d5a2d806",
    sampling: { temperature: 1.0, topP: 0.95, topK: 20 },
  },
  "qwen3.8-27b": {
    backend: "llama-cpp",
    uri: "hf:unsloth/Qwen3.8-27B-GGUF:UD-Q4_K_M",
    params: "27B",
    sizeBytes: 16564000000,
    kind: "chat",
    tags: ["science"],
    contextWindow: 262144,
    license: "apache-2.0",
    description: "Alibaba's current dense 27B, the newer qwen3.5-27b. Fits one 24 GB GPU.",
    sha256: "1bce504dfecd84153666928a41d8a66706f0158d3a317bc5196b72819d7dc529",
    sampling: { temperature: 1.0, topP: 0.95, topK: 20 },
  },
  // The URI names the file, not the tag. Hugging Face resolves the tag
  // `Q2_0` in this repo to the PQ2_0 file, which only PrismML's llama.cpp
  // fork can load. The Q2_0 file runs on llama.cpp b11556 and later; an
  // older build loads it with no warning and writes garbage.
  "bonsai-2.5-27b": {
    backend: "llama-cpp",
    uri: "hf:prism-ml/Ternary-Bonsai-2.5-27B-GGUF/Ternary-Bonsai-2.5-27B-Q2_0.gguf",
    params: "27B",
    sizeBytes: 7673194848,
    kind: "chat",
    tags: [],
    contextWindow: 262144,
    license: "apache-2.0",
    description:
      "PrismML's ternary qwen3.8-27b, about 2 bits a weight. A 7.7 GB file, near the full model on coding tests. Needs smoltalk-llama-cpp with llama.cpp b11556 or later; an older one writes garbage.",
    sha256: "84496171ca79d4d33fb45612a2afd8303ec494baf916281023b7dc9cb3b3b9fa",
    sampling: { temperature: 1.0, topP: 0.95, topK: 20 },
  },
  "granite-4.2-30b": {
    backend: "llama-cpp",
    uri: "hf:ibm-granite/granite-4.2-30b-GGUF:Q4_K_M",
    params: "30B",
    sizeBytes: 17721000000,
    kind: "chat",
    tags: [],
    contextWindow: 131072,
    license: "apache-2.0",
    description: "IBM's largest Granite 4.2. Enterprise tool use and retrieval, needs ~24 GB RAM.",
    sha256: "f299dace85d77ee0e24ca0b6720bd211b1f4cd1f65b9c0a2111e79692e29c9be",
    sampling: { temperature: 1.0, topP: 0.95 },
  },
  "gemma-4-26b-a4b": {
    backend: "llama-cpp",
    uri: "hf:unsloth/gemma-4-26B-A4B-it-GGUF:Q4_K_M",
    params: "26B (A4B)",
    sizeBytes: 16900000000,
    kind: "chat",
    tags: [],
    contextWindow: 262144,
    license: "apache-2.0",
    description: "Google's Gemma 4 MoE (3.8B active). Fast yet capable multimodal model.",
    sha256: "f2c28b3dc4776931ac6f879e11f203dec637ea0f14267a86ec8f6165f63f293f",
    sampling: { temperature: 1.0, topP: 0.95, topK: 64 },
  },
  "gemma-4-31b": {
    backend: "llama-cpp",
    uri: "hf:unsloth/gemma-4-31B-it-GGUF:Q4_K_M",
    params: "31B",
    sizeBytes: 18300000000,
    kind: "chat",
    tags: [],
    contextWindow: 262144,
    license: "apache-2.0",
    description: "Largest dense Gemma 4. Top Gemma quality for high-RAM workstations.",
    sha256: "38bd64c852c4b460434cc7162fa9bdcf242faf86502581a754cb72956bb17f84",
    sampling: { temperature: 1.0, topP: 0.95, topK: 64 },
  },
  "qwen3.5-35b-a3b": {
    backend: "llama-cpp",
    uri: "hf:unsloth/Qwen3.5-35B-A3B-GGUF:Q4_K_M",
    params: "35B (A3B)",
    sizeBytes: 22016000000,
    kind: "chat",
    tags: [],
    contextWindow: 262144,
    license: "apache-2.0",
    description: "Qwen's general MoE (3B active). 27B-class quality at 9B speed, needs ~32 GB RAM.",
    sha256: "3b46d1066bc91cc2d613e3bc22ce691dd77e6f0d33c9060690d24ce6de494375",
    sampling: { temperature: 1.0, topP: 0.95, topK: 20 },
  },
  // Mistral 5 Nano and Flash (Mistral names the repos NemoChonk). Mistral
  // trained the experts, which hold most of the weights, at 4 bits
  // (MXFP4). The Nano file keeps them as they are and stores the other
  // weights at 8 bits.
  //
  // `agency local serve` can run them, because it starts the user's own
  // llama-server (see `chooseLlamaServer` in `lib/cli/llamaServer.ts`).
  // That has to be b13450 or later, which has llama.cpp #35028 and #35052.
  // `agency run --local` and `agency agent --local` load a GGUF model in
  // process with smoltalk-llama-cpp's bundled llama.cpp, which cannot load
  // them yet. The repos also hold an image-input file (`mmproj-…`) and a
  // draft model for faster decoding (`mtp-…`), which these entries do not
  // download. The license is the same for both: see the description.
  //
  // `#48991d10…` pins Nano to one commit of the repo. ggml-org replaced
  // this file three times in its first two days, and each new file fails
  // the sha256 check of the one before it.
  "mistral-5-nano": {
    backend: "llama-cpp",
    uri: "hf:ggml-org/NemoChonk-Nano-95B-A7B-Preview-GGUF/NemoChonk-Nano-95B-A7B-Preview-MXFP4.gguf#48991d10ec5bf9742ac5f36964b3109b393728db",
    params: "95B (A7B)",
    sizeBytes: 53382640032,
    kind: "chat",
    tags: [],
    contextWindow: 1048576,
    license: "mistral-5-ecosystem-open-weight-license",
    description:
      "Mistral 5 Nano preview, 7B active, with the experts at the 4 bits they were trained at. Runs only under `agency local serve` with llama-server b13450 or later; `agency run --local` cannot load it yet. Not MIT: a company with over $1B a year in revenue, or one hosting it as a service, needs Mistral's permission.",
    sha256: "6df4f05d9a7baabed209a5b935de5c5fe4770665915a1c1b07f1fa04f617da7b",
    sampling: { temperature: 1.0, topP: 1.0 },
  },
  // The next five entries are split across several files, so they carry no
  // sha256 (see `sha256` above).
  "qwen3.8-flash-next": {
    backend: "llama-cpp",
    uri: "hf:unsloth/Qwen3.8-Flash-Next-GGUF:UD-Q4_K_XL",
    params: "125B (A6B)",
    sizeBytes: 111335000000,
    kind: "chat",
    tags: [],
    contextWindow: 262144,
    license: "qwen-community-1.0",
    description:
      "Alibaba's preview of the Qwen4 design, 6B active. Not Apache: a business selling model hosting or an AI coding or office assistant needs Qwen's permission to use it commercially.",
    sampling: { temperature: 1.0, topP: 0.95, topK: 20 },
  },
  "glm-5.3-flash-2bit": {
    backend: "llama-cpp",
    uri: "hf:unsloth/GLM-5.3-Flash-GGUF:UD-Q2_K_XL",
    params: "320B (A18B)",
    sizeBytes: 108720000000,
    kind: "chat",
    tags: [],
    contextWindow: 1048576,
    license: "mit",
    description: "glm-5.3-flash at 2 bits. The smallest build, at some cost in quality.",
  },
  "glm-5.3-flash-3bit": {
    backend: "llama-cpp",
    uri: "hf:unsloth/GLM-5.3-Flash-GGUF:UD-Q3_K_XL",
    params: "320B (A18B)",
    sizeBytes: 147536000000,
    kind: "chat",
    tags: [],
    contextWindow: 1048576,
    license: "mit",
    description: "glm-5.3-flash at 3 bits, for a machine the 4-bit build does not fit.",
  },
  // The Q2_K build, because the native 4-bit one (233 GB) leaves a 256 GB
  // Mac no room for anything else. Half of each expert's weights are cut to
  // 2 bits and the other half stay at the 4 bits they were trained at. See
  // the comment above `mistral-5-nano` for how to run it. It is not pinned
  // to a commit: with no sha256, a replaced file does not fail the download.
  "mistral-5-flash-2bit": {
    backend: "llama-cpp",
    uri: "hf:ggml-org/NemoChonk-Flash-422B-A24B-Preview-GGUF:Q2_K",
    params: "422B (A24B)",
    sizeBytes: 192123067488,
    kind: "chat",
    tags: [],
    contextWindow: 1048576,
    license: "mistral-5-ecosystem-open-weight-license",
    description:
      "Mistral 5 Flash preview, 24B active, with half its expert weights cut to 2 bits, at some cost in quality. A 192 GB download. Runs only under `agency local serve` with llama-server b13450 or later; `agency run --local` cannot load it yet. Not MIT: a company with over $1B a year in revenue, or one hosting it as a service, needs Mistral's permission.",
    sampling: { temperature: 1.0, topP: 1.0 },
  },
  "glm-5.3-flash": {
    backend: "llama-cpp",
    uri: "hf:unsloth/GLM-5.3-Flash-GGUF:UD-Q4_K_XL",
    params: "320B (A18B)",
    sizeBytes: 199707000000,
    kind: "chat",
    tags: [],
    contextWindow: 1048576,
    license: "mit",
    description: "Z.ai's MoE, 18B active. Beats GLM-5.2 on Z.ai's coding and agent benchmarks.",
  },
  "deepseek-r1-distill-llama-8b": {
    backend: "llama-cpp",
    uri: "hf:unsloth/DeepSeek-R1-Distill-Llama-8B-GGUF:Q4_K_M",
    params: "8B",
    sizeBytes: 4920000000,
    kind: "chat",
    tags: ["reasoning"],
    contextWindow: 131072,
    license: "mit",
    description: "Chain-of-thought distill into Llama-8B. Best small reasoning model.",
    sha256: "0addb1339a82385bcd973186cd80d18dcc71885d45eabd899781a118d03827d9",
    sampling: { temperature: 0.6, topP: 0.95 },
  },
  "deepseek-r1-0528-qwen3-8b": {
    backend: "llama-cpp",
    uri: "hf:unsloth/DeepSeek-R1-0528-Qwen3-8B-GGUF:Q4_K_M",
    params: "8B",
    sizeBytes: 5030000000,
    kind: "chat",
    tags: ["reasoning"],
    contextWindow: 131072,
    license: "mit",
    description: "DeepSeek's newer R1 distill onto Qwen3-8B. Supersedes the Llama-8B distill.",
    sha256: "a86349a4180c4e6bb43f874c29c404fa2be3f90b15509bd6d86f697dba724ec1",
    sampling: { temperature: 0.6, topP: 0.95, topK: 20 },
  },
  "phi-4-reasoning": {
    backend: "llama-cpp",
    uri: "hf:unsloth/Phi-4-reasoning-GGUF:Q4_K_M",
    params: "14B",
    sizeBytes: 9050000000,
    kind: "chat",
    tags: ["reasoning"],
    contextWindow: 32768,
    license: "mit",
    description:
      "Microsoft's reasoning-tuned 14B. Competitive with much larger models on math/logic.",
    sha256: "960d3870b218f91116c55bf81dc313e6cdbce31b1047bb2bc8bc7ea47899b032",
    sampling: { temperature: 0.8, topP: 0.95, topK: 50 },
  },
  "magistral-small-2509": {
    backend: "llama-cpp",
    uri: "hf:unsloth/Magistral-Small-2509-GGUF:Q4_K_M",
    params: "24B",
    sizeBytes: 14333000000,
    kind: "chat",
    tags: ["reasoning"],
    contextWindow: 131072,
    license: "apache-2.0",
    description:
      "Mistral's reasoning model. The strongest chain-of-thought that still fits ~16 GB.",
    sha256: "6d3e5f2a83ed9d64bd3382fb03be2f6e0bc7596a9de16e107bf22f959891945b",
    sampling: { temperature: 0.7, topP: 0.95 },
  },
  "devstral-small-2507": {
    backend: "llama-cpp",
    uri: "hf:mistralai/Devstral-Small-2507_gguf:Q4_K_M",
    params: "24B",
    sizeBytes: 14300000000,
    kind: "chat",
    tags: ["coding"],
    contextWindow: 131072,
    license: "apache-2.0",
    description: "Mistral's official coding-agent GGUF.",
    sha256: "1bcc2b1b7b7ea3168ba2dbe782432c464f2240598bd193930122c41b117c1796",
    sampling: { temperature: 0.15 },
  },
  "devstral-small-2-24b": {
    backend: "llama-cpp",
    uri: "hf:unsloth/Devstral-Small-2-24B-Instruct-2512-GGUF:Q4_K_M",
    params: "24B",
    sizeBytes: 14334000000,
    kind: "chat",
    tags: ["coding"],
    contextWindow: 393216,
    license: "apache-2.0",
    description: "Mistral's current coding agent. Supersedes 2507 and reads 384K tokens at once.",
    sha256: "d14ba9edee1bb4c4996a726deb81e49ae81800a3216f0774634238c380aee496",
    sampling: { temperature: 0.15 },
  },
  "qwen3-coder-30b-a3b": {
    backend: "llama-cpp",
    uri: "hf:unsloth/Qwen3-Coder-30B-A3B-Instruct-GGUF:Q4_K_M",
    params: "30B (A3B)",
    sizeBytes: 19000000000,
    kind: "chat",
    tags: ["coding"],
    contextWindow: 262144,
    license: "apache-2.0",
    description: "Qwen's MoE coder (3.3B active). Strong agentic coding model.",
    sha256: "fadc3e5f8d42bf7e894a785b05082e47daee4df26680389817e2093056f088ad",
    sampling: { temperature: 0.7, topP: 0.8, topK: 20 },
  },
  // Split across several files, so no sha256.
  "deepseek-v4-flash": {
    backend: "llama-cpp",
    uri: "hf:unsloth/DeepSeek-V4-Flash-0731-GGUF:UD-Q4_K_XL",
    params: "284B (A13B)",
    sizeBytes: 155095000000,
    kind: "chat",
    tags: ["coding"],
    contextWindow: 1048576,
    license: "mit",
    description:
      "DeepSeek's MoE, 13B active, in its July 2026 revision. A strong agentic coder with a 1M-token context.",
    sampling: { temperature: 1.0, topP: 0.95 },
  },
  "nomic-embed-text": {
    backend: "llama-cpp",
    uri: "hf:nomic-ai/nomic-embed-text-v1.5-GGUF:Q4_K_M",
    params: "137M",
    sizeBytes: 89000000,
    kind: "embedding",
    tags: [],
    contextWindow: 8192,
    license: "apache-2.0",
    description: "Returns 768-dim embeddings. Pair with a chat model for RAG.",
    sha256: "d4e388894e09cf3816e8b0896d81d265b55e7a9fff9ab03fe8bf4ef5e11295ac",
  },
  // ── MLX (whole Hugging Face repos, run through `agency local serve`) ───────
  "qwen3-coder-next-mlx": {
    backend: "mlx",
    uri: "mlx:mlx-community/Qwen3-Coder-Next-4bit",
    params: "80B (A3B)",
    sizeBytes: 44900000000,
    kind: "chat",
    tags: ["coding"],
    contextWindow: 262144,
    license: "apache-2.0",
    description: "Qwen's agentic coder with 3B active. Fast enough to be a daily driver on 64 GB.",
    sampling: { temperature: 1.0, topP: 0.95, topK: 40 },
  },
  "qwen3-coder-30b-a3b-mlx": {
    backend: "mlx",
    uri: "mlx:mlx-community/Qwen3-Coder-30B-A3B-Instruct-4bit",
    params: "30B (A3B)",
    sizeBytes: 17200000000,
    kind: "chat",
    tags: ["coding"],
    contextWindow: 262144,
    license: "apache-2.0",
    description: "The MLX build of qwen3-coder-30b-a3b. Small, fast agentic coder.",
    sampling: { temperature: 0.7, topP: 0.8, topK: 20 },
  },
  "glm-5.3-flash-mlx": {
    backend: "mlx",
    uri: "mlx:Jundot/GLM-5.3-Flash-oQ4e-mtp",
    params: "320B (A18B)",
    sizeBytes: 186420000000,
    kind: "chat",
    tags: [],
    contextWindow: 1048576,
    license: "mit",
    description:
      "glm-5.3-flash at 4.6 bits, with its multi-token prediction head. Serve it with oMLX; mlx-lm cannot load it yet.",
    sampling: { temperature: 1.0, topP: 0.95 },
  },
  "qwen3-235b-a22b-2507-mlx": {
    backend: "mlx",
    uri: "mlx:mlx-community/Qwen3-235B-A22B-Instruct-2507-4bit",
    params: "235B (A22B)",
    sizeBytes: 132300000000,
    kind: "chat",
    tags: ["writing"],
    contextWindow: 262144,
    license: "apache-2.0",
    description:
      "Top open-weight model on the EQ-Bench creative writing leaderboard. Needs about 140 GB of memory.",
    sampling: { temperature: 0.7, topP: 0.8, topK: 20 },
  },
  "gemma-4-31b-mlx": {
    backend: "mlx",
    uri: "mlx:mlx-community/gemma-4-31b-it-4bit",
    params: "31B",
    sizeBytes: 18400000000,
    kind: "chat",
    tags: ["writing"],
    contextWindow: 262144,
    license: "apache-2.0",
    description: "Google's dense 31B. The best prose writer at its size.",
    sampling: { temperature: 1.0, topP: 0.95, topK: 64 },
  },
  "qwen3.8-27b-mlx": {
    backend: "mlx",
    uri: "mlx:mlx-community/Qwen3.8-27B-4bit",
    params: "27B",
    sizeBytes: 16100000000,
    kind: "chat",
    tags: ["science"],
    contextWindow: 262144,
    license: "apache-2.0",
    description:
      "Alibaba's current 27B, 89 on GPQA Diamond. Multimodal. The research and science default.",
    sampling: { temperature: 1.0, topP: 0.95, topK: 20 },
  },
  "gpt-oss-120b-mlx": {
    backend: "mlx",
    uri: "mlx:mlx-community/gpt-oss-120b-MXFP4-Q8",
    params: "120B (A5B)",
    sizeBytes: 63400000000,
    kind: "chat",
    tags: ["science"],
    contextWindow: 131072,
    license: "apache-2.0",
    description:
      "OpenAI's open reasoning model with adjustable effort. Strong on math and science, weaker on code.",
    sampling: { temperature: 1.0, topP: 1.0 },
  },
  "qwen3.6-40b-deckard-uncensored-mlx": {
    backend: "mlx",
    uri: "mlx:mlx-community/Qwen3.6-40B-Claude-4.6-Opus-Deckard-Heretic-Uncensored-Thinking-8bit",
    params: "40B",
    sizeBytes: 41500000000,
    kind: "chat",
    tags: ["uncensored"],
    contextWindow: 262144,
    license: "apache-2.0",
    description:
      "Heretic-uncensored Qwen3.6, expanded to 40B and further trained. Beats the base 27B on 6 of 7 benchmarks.",
    sampling: { temperature: 1.0, topP: 0.95, topK: 20 },
  },
  "qwen3.8-27b-uncensored-mlx": {
    backend: "mlx",
    uri: "mlx:mlx-community/Qwen3.8-27B-Uncensored-OptiQ-4bit",
    params: "27B",
    sizeBytes: 19800000000,
    kind: "chat",
    tags: ["uncensored"],
    contextWindow: 262144,
    license: "apache-2.0",
    description: "Qwen3.8-27B with refusals removed. Text-only.",
    sampling: { temperature: 1.0, topP: 0.95, topK: 20 },
  },
  "gemma-4-31b-uncensored-mlx": {
    backend: "mlx",
    uri: "mlx:mlx-community/gemma-4-31B-it-uncensored-heretic-4bit",
    params: "31B",
    sizeBytes: 17300000000,
    kind: "chat",
    tags: ["uncensored"],
    contextWindow: 262144,
    license: "apache-2.0",
    description: "Gemma 4 31B with refusals removed by Heretic. Text-only.",
    sampling: { temperature: 1.0, topP: 0.95, topK: 64 },
  },
  "qwen3-0.6b-mlx": {
    backend: "mlx",
    uri: "mlx:mlx-community/Qwen3-0.6B-4bit",
    params: "0.6B",
    sizeBytes: 335000000,
    kind: "chat",
    tags: [],
    contextWindow: 32768,
    license: "apache-2.0",
    description:
      "Qwen3's smallest. The draft model for the Qwen3 family: name it as the draft of qwen3-235b-a22b-2507-mlx or qwen3-coder-30b-a3b-mlx in a serve config.",
    sampling: { temperature: 0.6, topP: 0.95, topK: 20 },
  },
  "qwen3.5-0.8b-mlx": {
    backend: "mlx",
    uri: "mlx:mlx-community/Qwen3.5-0.8B-4bit",
    params: "0.8B",
    sizeBytes: 625000000,
    kind: "chat",
    tags: [],
    contextWindow: 262144,
    license: "apache-2.0",
    description: "The MLX build of qwen3.5-0.8b. The smallest Qwen3.5 that runs on the server.",
    sampling: { temperature: 1.0, topP: 0.95, topK: 20 },
  },
  "qwen3.5-2b-mlx": {
    backend: "mlx",
    uri: "mlx:mlx-community/Qwen3.5-2B-4bit",
    params: "2B",
    sizeBytes: 1720000000,
    kind: "chat",
    tags: [],
    contextWindow: 262144,
    license: "apache-2.0",
    description:
      "The MLX build of qwen3.5-2b. Loads in seconds; the quickest way to try the server.",
    sampling: { temperature: 1.0, topP: 0.95, topK: 20 },
  },
  "qwen3.5-4b-mlx": {
    backend: "mlx",
    uri: "mlx:mlx-community/Qwen3.5-4B-MLX-4bit",
    params: "4B",
    sizeBytes: 3060000000,
    kind: "chat",
    tags: [],
    contextWindow: 262144,
    license: "apache-2.0",
    description: "The MLX build of qwen3.5-4b. Small general model for a laptop.",
    sampling: { temperature: 1.0, topP: 0.95, topK: 20 },
  },
  "qwen3.5-9b-mlx": {
    backend: "mlx",
    uri: "mlx:mlx-community/Qwen3.5-9B-4bit",
    params: "9B",
    sizeBytes: 5950000000,
    kind: "chat",
    tags: [],
    contextWindow: 262144,
    license: "apache-2.0",
    description: "The MLX build of qwen3.5-9b. The general model for a 16 to 24 GB Mac.",
    sampling: { temperature: 1.0, topP: 0.95, topK: 20 },
  },
  "gpt-oss-20b-mlx": {
    backend: "mlx",
    uri: "mlx:mlx-community/gpt-oss-20b-MXFP4-Q8",
    params: "20B (A3.6B)",
    sizeBytes: 12100000000,
    kind: "chat",
    tags: [],
    contextWindow: 131072,
    license: "apache-2.0",
    description:
      "The MLX build of gpt-oss-20b. OpenAI's small open model with adjustable reasoning effort; fits a 24 GB Mac.",
    sampling: { temperature: 1.0, topP: 1.0 },
  },
  "gemma-4-26b-a4b-mlx": {
    backend: "mlx",
    uri: "mlx:mlx-community/gemma-4-26b-a4b-it-4bit",
    params: "26B (A4B)",
    sizeBytes: 15300000000,
    kind: "chat",
    tags: [],
    contextWindow: 262144,
    license: "apache-2.0",
    description:
      "The MLX build of gemma-4-26b-a4b. Gemma 4's MoE, 3.8B active: 12B speed with 27B quality on a 32 GB Mac.",
    sampling: { temperature: 1.0, topP: 0.95, topK: 64 },
  },
  "inkling-2-mini-mlx": {
    backend: "mlx",
    uri: "mlx:mlx-community/Inkling-2-Mini-4bit",
    params: "26B (A3.4B)",
    sizeBytes: 17330000000,
    kind: "chat",
    tags: ["reasoning"],
    contextWindow: 1048576,
    license: "apache-2.0",
    description:
      "Thinking Machines' looped MoE for a 32 GB Mac. Needs mlx-lm from PR #2086 until a release supports it.",
    sampling: { temperature: 1.0, topP: 1.0 },
  },
  "qwen3.5-27b-mlx": {
    backend: "mlx",
    uri: "mlx:mlx-community/Qwen3.5-27B-4bit",
    params: "27B",
    sizeBytes: 16100000000,
    kind: "chat",
    tags: [],
    contextWindow: 262144,
    license: "apache-2.0",
    description: "The MLX build of qwen3.5-27b. Dense general model for a 32 GB or larger Mac.",
    sampling: { temperature: 1.0, topP: 0.95, topK: 20 },
  },
  "qwen3.5-35b-a3b-mlx": {
    backend: "mlx",
    uri: "mlx:mlx-community/Qwen3.5-35B-A3B-4bit",
    params: "35B (A3B)",
    sizeBytes: 20400000000,
    kind: "chat",
    tags: [],
    contextWindow: 262144,
    license: "apache-2.0",
    description:
      "The MLX build of qwen3.5-35b-a3b. Qwen's general MoE, 3B active: fast on a 36 GB or larger Mac.",
    sampling: { temperature: 1.0, topP: 0.95, topK: 20 },
  },
  "granite-4.2-3b-mlx": {
    backend: "mlx",
    uri: "mlx:ibm-granite/granite-4.2-3b-q4-mlx",
    params: "3B",
    sizeBytes: 2066000000,
    kind: "chat",
    tags: [],
    contextWindow: 131072,
    license: "apache-2.0",
    description: "IBM's own MLX build of granite-4.2-3b.",
    sampling: { temperature: 1.0, topP: 0.95 },
  },
  "granite-4.2-8b-mlx": {
    backend: "mlx",
    uri: "mlx:ibm-granite/granite-4.2-8b-q4-mlx",
    params: "8B",
    sizeBytes: 4953000000,
    kind: "chat",
    tags: [],
    contextWindow: 131072,
    license: "apache-2.0",
    description: "IBM's own MLX build of granite-4.2-8b.",
    sampling: { temperature: 1.0, topP: 0.95 },
  },
  "granite-4.2-30b-mlx": {
    backend: "mlx",
    uri: "mlx:ibm-granite/granite-4.2-30b-q4-mlx",
    params: "30B",
    sizeBytes: 16476000000,
    kind: "chat",
    tags: [],
    contextWindow: 131072,
    license: "apache-2.0",
    description: "IBM's own MLX build of granite-4.2-30b.",
    sampling: { temperature: 1.0, topP: 0.95 },
  },
  "mimo-v2.6-distill-qwen-9b-mlx": {
    backend: "mlx",
    uri: "mlx:mlx-community/MiMo-V2.6-Distill-Qwen-9B-OptiQ-4bit",
    params: "9B",
    sizeBytes: 7121000000,
    kind: "chat",
    tags: ["reasoning"],
    contextWindow: 262144,
    license: "mit",
    description:
      "Xiaomi's MiMo-V2.6 distilled into Qwen3.5-9B. A small reasoning model for a 16 GB Mac.",
  },
  "qwen3-embedding-4b-mlx": {
    backend: "mlx",
    uri: "mlx:mlx-community/Qwen3-Embedding-4B-4bit-DWQ",
    params: "4B",
    sizeBytes: 2280000000,
    kind: "embedding",
    tags: [],
    contextWindow: 40960,
    license: "apache-2.0",
    description:
      "Returns 2560-dim embeddings. mlx_lm.server has no embeddings route, so serve it with another MLX server.",
  },
  // ── Speech ──────────────────────────────────────────────────────────────
  "orpheus-3b-mlx": {
    backend: "mlx",
    uri: "mlx:mlx-community/orpheus-3b-0.1-ft-4bit",
    params: "3B",
    sizeBytes: 1885400000,
    kind: "speech",
    tags: [],
    contextWindow: 131072,
    license: "apache-2.0",
    companions: ["mlx:mlx-community/snac_24khz"],
    description:
      "Expressive English speech. Takes <laugh>, <sigh>, <gasp> and other tags in the text.",
  },
  "qwen3-tts-mlx": {
    backend: "mlx",
    uri: "mlx:mlx-community/Qwen3-TTS-12Hz-1.7B-CustomVoice-8bit",
    params: "1.7B",
    sizeBytes: 3080000000,
    kind: "speech",
    tags: [],
    contextWindow: 32768,
    license: "apache-2.0",
    description:
      "Speech in 10 languages with nine preset voices. Takes its emotion as a sentence: instructions.",
  },
  "qwen3-tts-design-mlx": {
    backend: "mlx",
    uri: "mlx:mlx-community/Qwen3-TTS-12Hz-1.7B-VoiceDesign-8bit",
    params: "1.7B",
    sizeBytes: 3080000000,
    kind: "speech",
    tags: [],
    contextWindow: 32768,
    license: "apache-2.0",
    description:
      "Qwen3-TTS with no preset voices. Describe the voice and the emotion in instructions.",
  },
  // sizeBytes for the diffusers entries counts only the files the download
  // keeps (see diffusersFiles.ts); Chroma's repo also holds a 17.8 GB
  // single-file copy that is skipped.
  "z-image-turbo": {
    backend: "diffusers",
    uri: "diffusers:Tongyi-MAI/Z-Image-Turbo",
    params: "6B",
    sizeBytes: 32848305533,
    kind: "image",
    tags: ["redraws"],
    contextWindow: 512,
    license: "apache-2.0",
    description:
      "Fast, photorealistic images; renders text well. About 8 s per 1024x1024 image on an M5 Ultra.",
  },
  "chroma1-hd": {
    backend: "diffusers",
    uri: "diffusers:lodestones/Chroma1-HD",
    params: "8.9B",
    sizeBytes: 27493350519,
    kind: "image",
    tags: ["redraws"],
    contextWindow: 512,
    license: "apache-2.0",
    description:
      "Detailed, cinematic images with no content filter. About 90 s per 1024x1024 image on an M5 Ultra.",
  },
  "qwen-image-2512": {
    backend: "diffusers",
    uri: "diffusers:Qwen/Qwen-Image-2512",
    params: "20B",
    sizeBytes: 57704574910,
    kind: "image",
    tags: ["redraws"],
    contextWindow: 512,
    license: "apache-2.0",
    description:
      "The best open model at legible text inside images: signs, posters, diagrams. Large and slow; time per image not measured yet.",
  },
  "flux2-klein-4b": {
    backend: "diffusers",
    uri: "diffusers:black-forest-labs/FLUX.2-klein-4B",
    params: "4B",
    sizeBytes: 15980131745,
    kind: "image",
    tags: ["edits"],
    contextWindow: 512,
    license: "apache-2.0",
    description:
      "Small and fast, for Macs with less memory: 4 steps per image. Also edits a picture from an instruction, with generateImageLocal's images. Safety fine-tuned. Time per image not measured yet.",
  },
  // ── Vision ──────────────────────────────────────────────────────────────
  // Served by lib/cli/visionServer.py. The mlx: URI names the repo the
  // way every served repo is named; the kind picks the server. Sizes are
  // what the download keeps (see visionFiles.ts), not the whole repo.
  "wd14-tagger": {
    backend: "mlx",
    uri: "mlx:SmilingWolf/wd-eva02-large-tagger-v3",
    params: "300M",
    sizeBytes: 1260744467,
    kind: "vision",
    tags: [],
    contextWindow: 448,
    license: "apache-2.0",
    description:
      "Booru tags for an image, in the vocabulary illustration models take. ONNX on the CPU; about half a second an image.",
  },
  "florence-2": {
    backend: "mlx",
    uri: "mlx:florence-community/Florence-2-large",
    params: "770M",
    sizeBytes: 1558931269,
    kind: "vision",
    tags: [],
    contextWindow: 1024,
    license: "mit",
    description:
      "Finds the objects you name, tags what it sees, and writes captions. One model for boxes and words.",
  },
  "dinov2-base": {
    backend: "mlx",
    uri: "mlx:facebook/dinov2-base",
    params: "86M",
    sizeBytes: 346351462,
    kind: "vision",
    tags: [],
    contextWindow: 224,
    license: "apache-2.0",
    description:
      "Turns a picture, or boxes in it, into embeddings, so you can find the boxes that look like your own things.",
  },
  "owlv2-base": {
    backend: "mlx",
    uri: "mlx:google/owlv2-base-patch16-ensemble",
    params: "155M",
    sizeBytes: 621511889,
    kind: "vision",
    tags: [],
    contextWindow: 960,
    license: "apache-2.0",
    description:
      "Finds the objects you name in one pass, and boxes every thing in a picture with no names at all.",
  },
  // ── ControlNets ────────────────────────────────────────────────────────
  // Not served: `agency local download` puts one in client.controlnetsDir,
  // and an SDXL image server loads it when a request names it with a
  // control image. Sizes are the config and the one weights file kept.
  // The backend is diffusers because the download is recorded that way;
  // `agency local list` only ticks a row whose backend matches its files.
  "controlnet-scribble-sdxl": {
    backend: "diffusers",
    uri: "diffusers:xinsir/controlnet-scribble-sdxl-1.0",
    params: "1.3B",
    sizeBytes: 2502140339,
    kind: "controlnet",
    tags: [],
    contextWindow: 77,
    license: "apache-2.0",
    description:
      "Constrains an SDXL image to a rough line drawing: a stick figure becomes the pose. Give it a scribble as controlImage.",
  },
  "controlnet-openpose-sdxl": {
    backend: "diffusers",
    uri: "diffusers:xinsir/controlnet-openpose-sdxl-1.0",
    params: "1.3B",
    sizeBytes: 2502140339,
    kind: "controlnet",
    tags: [],
    contextWindow: 77,
    license: "apache-2.0",
    description:
      "Constrains an SDXL image to a rendered pose skeleton. Give it an OpenPose drawing as controlImage.",
  },
};

/** The sampling a model card asks for, by the name a local call carries:
 *  an MLX repo id (`mlx-community/Qwen3.5-9B-4bit`, what the server is
 *  asked for) or the path of a GGUF file downloaded from the catalog.
 *  Undefined for a model the catalog does not know, or one whose entry
 *  names no sampling. */
export function localSamplingFor(model: string): Sampling | undefined {
  return Object.values(CURATED_LOCAL_MODELS).find((entry) => servesAs(entry.uri, model))?.sampling;
}

/** Whether a catalog URI is the model a local call names. An `mlx:` URI
 *  names the repo the server serves, with any pinned revision dropped. An
 *  `hf:` URI, by tag (`hf:owner/repo:Q4_K_M`) or by file
 *  (`hf:owner/repo/file.gguf`), names any file in the folder Agency
 *  downloads it into. A file downloaded by tag before those folders is
 *  matched by the name node-llama-cpp gave it,
 *  `hf_<owner>_<repo without -GGUF>.<quant>.gguf`. */
function servesAs(uri: string, model: string): boolean {
  if (uri.startsWith("mlx:")) {
    return uri.slice("mlx:".length).split("@")[0] === model;
  }
  if (!uri.startsWith("hf:")) {
    return false;
  }
  // A GGUF model on `agency local serve` is named by its URI without `hf:`.
  if (uri.slice("hf:".length) === model || isInGgufModelDir(model, uri)) {
    return true;
  }
  const gguf = /^hf:([^/]+)\/([^:]+):([^:]+)$/.exec(uri);
  if (gguf === null) {
    return false;
  }
  const legacyFile = `hf_${gguf[1]}_${gguf[2].replace(/-GGUF$/i, "")}.${gguf[3]}.gguf`;
  return model === legacyFile || model.endsWith(`/${legacyFile}`);
}
