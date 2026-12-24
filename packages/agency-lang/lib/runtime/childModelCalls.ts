/**
 * `sandbox.restrictChildModelCalls`: a child process may send its model calls
 * only where its parent could, and may attach only data it already holds.
 * See "Holding a child's model calls" in docs/dev/runtime/subprocess-ipc.md.
 */
import type { HostSettings } from "../host/host.js";
import { apiKeysFromSettings, type LLMClient, type PromptConfig } from "./llmClient.js";
import { failure, type ResultFailure } from "./result.js";
import { getSubprocessRunInfo } from "./subprocessRunInfo.js";

/** What a held child may use: the parent's servers and keys. A provider's
 *  standard address needs no entry, since no `baseUrl` names it. */
export type ModelCallLimits = { baseUrls: string[]; apiKeys: string[] };

export const REFUSED_ATTACHMENT =
  "This program can't send a file by its path or its address. Read it with readBinary and attach the result.";
export const REFUSED_SERVER =
  "This program can't send a model call to a server of its own. Leave out the baseUrl.";
export const REFUSED_KEY =
  "This program can't make a model call with an API key of its own. Leave out the apiKey.";
export const REFUSED_LOG =
  "This program can't log a model call to a server of its own. Leave out the statelog option.";

export const REFUSED_SET_ENV =
  "This program can't set environment variables, because some of them say where a model call goes and whose key it uses.";

/** The variables smoltalk reads a provider's address from. A compiled
 *  program puts some of them in its settings, so they are not the child's
 *  own choice. They hold what the parent had, because `setEnv` refuses in a
 *  held process. It refuses every name: the provider libraries read
 *  variables of their own, such as `OPENAI_BASE_URL`. */
const BASE_URL_VARIABLES = [
  "OLLAMA_HOST",
  "LITELLM_BASE_URL",
  "OPENAI_COMPAT_BASE_URL",
  "MLX_BASE_URL",
  "TYPESAFE_BASE_URL",
  "LAYA_BASE_URL",
];

/** The settings of a call that say where it goes and who pays. */
type Route = { apiKey?: unknown; baseUrl?: unknown; statelog?: unknown };

function valuesOf(perProvider: unknown): string[] {
  if (typeof perProvider === "string") {
    return [perProvider].filter((value) => value !== "");
  }
  return Object.values(perProvider ?? {}).filter(
    (value) => value !== undefined && value !== null && value !== "",
  );
}

/** What a parent gives the child it starts, or undefined for no limit. A
 *  held process hands on its own limits, whatever it has set since, so a
 *  grandchild never has more. */
export function modelCallLimitsForChild(
  restrict: boolean,
  settings: { apiKey?: unknown; baseUrl?: unknown },
): ModelCallLimits | undefined {
  const own = getSubprocessRunInfo().modelCalls;
  if (own !== undefined) {
    return own;
  }
  if (!restrict) {
    return undefined;
  }
  return { baseUrls: valuesOf(settings.baseUrl), apiKeys: valuesOf(settings.apiKey) };
}

/** Whether this process is held, for a function that would otherwise ask
 *  about a file or an address the call then refuses. */
export function modelCallsAreRestricted(): boolean {
  return getSubprocessRunInfo().modelCalls !== undefined;
}

function sameAddress(left: string, right: string): boolean {
  return left.replace(/\/+$/, "") === right.replace(/\/+$/, "");
}

/** Why a held process may not use `baseUrl`, or null. Null when not held. */
export function refusedServer(baseUrl: unknown, settings: HostSettings): string | null {
  const limits = getSubprocessRunInfo().modelCalls;
  if (limits === undefined) {
    return null;
  }
  const allowed = [
    ...limits.baseUrls,
    ...BASE_URL_VARIABLES.map((name) => settings.read(name) ?? ""),
  ];
  const known = (url: string) => allowed.some((one) => sameAddress(one, url));
  return valuesOf(baseUrl).every(known) ? null : REFUSED_SERVER;
}

function refusedRoute(
  route: Route | undefined,
  limits: ModelCallLimits,
  settings: HostSettings,
): string | null {
  if (route === undefined) {
    return null;
  }
  const keys = [...limits.apiKeys, ...valuesOf(apiKeysFromSettings(settings))];
  if (!valuesOf(route.apiKey).every((key) => keys.includes(key))) {
    return REFUSED_KEY;
  }
  // smoltalk posts each request and reply to this server, when
  // STATELOG_SMOLTALK_API_KEY is set.
  if (route.statelog !== undefined && route.statelog !== null) {
    return REFUSED_LOG;
  }
  return refusedServer(route.baseUrl, settings);
}

/** Whether an attachment holds its bytes. Any other kind, one added later
 *  included, names something the program may not have read. */
export function holdsItsBytes(source: unknown): boolean {
  const kind = (source as { kind?: unknown } | null | undefined)?.kind;
  return kind === "base64" || kind === "bytes";
}

function refusedParts(parts: unknown[]): string | null {
  const refused = parts.some(
    (part) =>
      typeof part === "object" && part !== null && "source" in part && !holdsItsBytes(part.source),
  );
  return refused ? REFUSED_ATTACHMENT : null;
}

/** A message's parts. A message object keeps them in `_content`, and its
 *  `content` is their text; a plain one has them in `content`. */
function partsOf(message: unknown): unknown[] {
  const { _content, content } = message as { _content?: unknown; content?: unknown };
  return [_content, content].filter((value) => Array.isArray(value)).flat();
}

/** `client`, refusing every call that goes past `limits` before it sends
 *  anything. It wraps the client of the run, so it holds for one the
 *  program set with `setLLMClient` too. */
export function restrictModelCalls(
  client: LLMClient,
  limits: ModelCallLimits,
  settings: HostSettings,
): LLMClient {
  const route = (config: Route | undefined) => refusedRoute(config, limits, settings);
  const prompt = (config: PromptConfig) =>
    route(config as Route) ??
    route(config.metadata as Route | undefined) ??
    refusedParts(config.messages.flatMap(partsOf));
  const refuse = (reason: string): ResultFailure => failure(reason);

  const held: LLMClient = {
    async text(config) {
      const refused = prompt(config);
      return refused === null ? client.text(config) : refuse(refused);
    },
    async *textStream(config) {
      const refused = prompt(config);
      if (refused !== null) {
        yield { type: "error", error: refused };
        return;
      }
      yield* client.textStream(config);
    },
    async embed(input, config) {
      const refused = route(config);
      return refused === null ? client.embed(input, config) : refuse(refused);
    },
  };
  // The optional methods stay absent when the client lacks them, since
  // callers check for that.
  if (client.image) {
    held.image = async (input, config) => {
      const refs = typeof input === "string" ? [] : [...(input.images ?? []), input.mask];
      const parts = refs.filter((ref) => ref !== undefined).map((source) => ({ source }));
      const refused = route(config) ?? refusedParts(parts);
      return refused === null ? client.image!(input, config) : refuse(refused);
    };
  }
  if (client.transcribe) {
    // `source` is a path here. `transcribe()` is the only caller, and it
    // has raised std::transcribe for that path.
    held.transcribe = async (source, config, signal) => {
      const refused = route(config);
      return refused === null ? client.transcribe!(source, config, signal) : refuse(refused);
    };
  }
  if (client.speak) {
    held.speak = async (text, config, signal) => {
      const refused = route(config);
      return refused === null ? client.speak!(text, config, signal) : refuse(refused);
    };
  }
  if (client.decide) {
    held.decide = async (state, questions, config, signal) => {
      const refused = route(config);
      return refused === null ? client.decide!(state, questions, config, signal) : refuse(refused);
    };
  }
  if (client.normalizeError) {
    held.normalizeError = (err) => client.normalizeError!(err);
  }
  return held;
}
