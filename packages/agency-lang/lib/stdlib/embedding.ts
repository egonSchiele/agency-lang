import { currentRun } from "../runtime/asyncContext.js";
import { success, failure, type ResultValue } from "../runtime/result.js";
import { recordUsage, meteredDispatch } from "../runtime/recordPaidUsage.js";
// One embedding type surface — imported from llmClient.ts, not smoltalk directly.
import { withHostKeys, type EmbedConfig } from "../runtime/llmClient.js";
import { PROMPT_PREVIEW_MAX } from "../statelogClient.js";
import { _resolveLocalEmbeddingModel } from "./localModels.js";
import { refusedServer } from "../runtime/childModelCalls.js";
import { currentHost } from "../runtime/currentHost.js";
import { _fetchTarget, type FetchTarget } from "./http.js";

/** Providers whose model is a name to resolve on this machine rather
 *  than a string to send as is. */
const LOCAL_EMBED_PROVIDERS = ["mlx", "llama-cpp"];

/** Drop keys whose value is "", 0, or undefined; keep everything else. */
function omitEmpty<T extends Record<string, unknown>>(obj: T): Partial<T> {
  const out: Partial<T> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== "" && v !== 0 && v !== undefined) (out as Record<string, unknown>)[k] = v;
  }
  return out;
}

/**
 * smoltalk reads the API key from a per-provider slot, and it resolves the
 * provider from the model name only after this call hands the config over.
 * So the one key the caller gave is copied into every slot smoltalk knows,
 * and smoltalk picks the slot for the provider it resolves.
 */
function keyForEveryProvider(apiKey: string): EmbedConfig["apiKey"] {
  return {
    openAi: apiKey,
    google: apiKey,
    ollama: apiKey,
    deepInfra: apiKey,
    liteLlm: apiKey,
    openAiCompat: apiKey,
  };
}

/** Same reasoning as keyForEveryProvider, for the base URL. */
function baseUrlForEveryProvider(baseUrl: string): EmbedConfig["baseUrl"] {
  return {
    ollama: baseUrl,
    mlx: baseUrl,
    deepInfra: baseUrl,
    liteLlm: baseUrl,
    openAiCompat: baseUrl,
  };
}

/** Where a `baseUrl` sends the text, for the question `embed` asks. Throws
 *  for a server the call would refuse, so nobody is asked about it. */
export function _embedTarget(baseUrl: string): FetchTarget {
  const refused = refusedServer(baseUrl, currentHost().settings);
  if (refused !== null) {
    throw new Error(refused);
  }
  return _fetchTarget(baseUrl, "");
}

/**
 * Backs `std::embedding`'s `embed` and `embedMany`. Calls the active client's
 * embed() method, records cost and tokens, emits an `embedCompletion`
 * statelog event, enforces guards, and returns one vector per input.
 */
export async function _embedTexts(
  texts: string[],
  model: string,
  provider: string,
  dimensions: number,
  apiKey: string,
  baseUrl: string,
): Promise<ResultValue> {
  const { ctx, stack, log } = currentRun();
  if (texts.length === 0) {
    return failure("Nothing to embed: the input list is empty.");
  }
  const blank = texts.findIndex((t) => t.trim() === "");
  if (blank !== -1) {
    return failure(`Nothing to embed: input ${blank} is empty.`);
  }

  let resolvedModel = model;
  if (LOCAL_EMBED_PROVIDERS.includes(provider) && model !== "") {
    try {
      resolvedModel = await _resolveLocalEmbeddingModel(provider, model);
    } catch (err) {
      return failure(`Embedding failed: ${(err as Error).message}`);
    }
  }

  // The host's keys go under the key the call passed. See `withHostKeys`.
  const config: Partial<EmbedConfig> = withHostKeys(
    ctx.host.settings,
    omitEmpty({
      model: resolvedModel,
      provider,
      dimensions,
      apiKey: apiKey ? keyForEveryProvider(apiKey) : undefined,
      baseUrl: baseUrl ? baseUrlForEveryProvider(baseUrl) : undefined,
    }),
  );

  const start = performance.now();
  const result = await meteredDispatch(ctx, stack, "embedding", () =>
    ctx.llmClient.embed(texts, config),
  );
  const timeTaken = performance.now() - start;

  if (!result.success) {
    return failure(`Embedding failed: ${result.error}`);
  }
  const res = result.value;
  const first = res.embeddings[0];

  // Usage is recorded whether or not vectors came back, because the provider
  // charged for the call either way. Guards run last so a trip wins over the
  // count-mismatch failure below.
  recordUsage(ctx, stack, {
    type: "provider",
    kind: "embedding",
    reportedModel: res.model,
    configuredModel: model,
    cost: res.costEstimate,
    tokens: res.tokenUsage,
  });
  if (first) {
    log.embedCompletion({
      inputPreview: texts[0].slice(0, PROMPT_PREVIEW_MAX),
      inputCount: texts.length,
      model: res.model,
      dimensions: first.length,
      timeTaken,
      usage: res.tokenUsage,
      cost: res.costEstimate === undefined ? undefined : { totalCost: res.costEstimate.totalCost },
      phase: "std::embedding",
    });
  }
  stack.enforceGuards();

  if (res.embeddings.length !== texts.length) {
    return failure(
      `Embedding returned ${res.embeddings.length} vectors for ${texts.length} inputs.`,
    );
  }
  return success({ vectors: res.embeddings, model: res.model });
}

/** Backs `std::embedding.cosineSimilarity`. Pure arithmetic, no runtime context. */
export function _cosineSimilarity(a: number[], b: number[]): ResultValue {
  if (a.length !== b.length) {
    return failure(`Vectors have different lengths: ${a.length} and ${b.length}.`);
  }
  if (a.length === 0) {
    return failure("Vectors are empty.");
  }
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  if (normA === 0 || normB === 0) {
    return failure("Cosine similarity is undefined for an all-zero vector.");
  }
  return success(dot / (Math.sqrt(normA) * Math.sqrt(normB)));
}
