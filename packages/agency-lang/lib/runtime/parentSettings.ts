import path from "path";
import type { AgencyConfig } from "../config/config.js";
import { mergeConfig } from "../config/merge.js";
import type { LlmDefaults } from "../stdlib/llm.js";
import { mergeLlmConfig, type CallConfig } from "./llmConfig.js";
import type { RuntimeContext } from "./state/context.js";

/** The parent context fields a child's settings come from. */
export type ParentSettings = Pick<
  RuntimeContext<any>,
  | "smoltalkDefaults"
  | "maxToolResultChars"
  | "maxToolSchemaChars"
  | "maxCallDepth"
  | "failurePropagation"
  | "maxRestores"
>;

/** The entries of a per-provider record that hold a value. A baked key or
 *  base URL slot whose environment variable was unset is `""`, and a child
 *  reads the same environment itself. */
function nonEmptyEntries<T extends Record<string, string | undefined>>(record: T): T | undefined {
  const kept = Object.entries(record).filter(([, value]) => value !== undefined && value !== "");
  return kept.length === 0 ? undefined : (Object.fromEntries(kept) as T);
}

/**
 * The parent's settings as the config a child starts with. A child compiled
 * in the sandbox baked the built-in model and provider, so it is handed the
 * parent's smoltalk defaults, tool caps, and limits. They are read from the
 * parent context's fields, which hold the baked config with the environment,
 * IPC, and per-invocation overrides merged in, so a grandchild gets the
 * root's values through a child compiled the same way. A parent with no
 * `provider` sends none, and the child's merge then clears its own. Only the
 * API keys and base URLs the parent has a value for are sent. `log`,
 * `trace*`, `budget`, `memory`, and `client.providerModules` are not sent;
 * see "What a child inherits" in docs/dev/runtime/subprocess-ipc.md.
 */
export function parentConfigOverrides(parent: ParentSettings): Partial<AgencyConfig> {
  const defaults = parent.smoltalkDefaults;
  const client: NonNullable<AgencyConfig["client"]> = {};
  if (defaults.model !== undefined) {
    client.defaultModel = defaults.model;
  }
  if (defaults.provider !== undefined) {
    client.defaultProvider = defaults.provider;
  }
  const apiKey = defaults.apiKey === undefined ? undefined : nonEmptyEntries(defaults.apiKey);
  if (apiKey !== undefined) {
    client.apiKey = apiKey;
  }
  const baseUrl = defaults.baseUrl === undefined ? undefined : nonEmptyEntries(defaults.baseUrl);
  if (baseUrl !== undefined) {
    client.baseUrl = baseUrl;
  }
  if (defaults.logLevel !== undefined) {
    client.logLevel = defaults.logLevel;
  }
  if (defaults.openRouter !== undefined) {
    client.openRouter = defaults.openRouter;
  }
  if (parent.maxToolResultChars !== undefined) {
    client.maxToolResultChars = parent.maxToolResultChars;
  }
  if (parent.maxToolSchemaChars !== undefined) {
    client.maxToolSchemaChars = parent.maxToolSchemaChars;
  }
  return {
    client,
    maxCallDepth: parent.maxCallDepth,
    failurePropagation: parent.failurePropagation,
    checkpoints: { maxRestores: parent.maxRestores },
  };
}

/** The `setLlmOptions` defaults a child's smoltalk config has a place for. */
const CARRIED_SMOLTALK_DEFAULTS = ["model", "provider", "baseUrl", "openRouter"] as const;

/** The carried defaults a branch has set, as a layer for `mergeLlmConfig`. */
function smoltalkPartOf(branchDefaults: Partial<LlmDefaults>): CallConfig {
  const set = CARRIED_SMOLTALK_DEFAULTS.filter((key) => branchDefaults[key] !== undefined);
  return Object.fromEntries(set.map((key) => [key, branchDefaults[key]]));
}

/**
 * The settings a child inherits, with what the calling branch set through
 * `setLlmOptions` laid over the parent's. That is the order `runPrompt`
 * uses. Only `model`, `provider`, `baseUrl`, `openRouter` and
 * `maxToolResultChars` have a place in a child's config, so a default such
 * as `temperature` stays in the parent.
 */
export function withBranchDefaults(
  parent: ParentSettings,
  branchDefaults: Partial<LlmDefaults>,
): ParentSettings {
  return {
    smoltalkDefaults: mergeLlmConfig(parent.smoltalkDefaults, smoltalkPartOf(branchDefaults)),
    maxToolResultChars: branchDefaults.maxToolResultChars ?? parent.maxToolResultChars,
    maxToolSchemaChars: parent.maxToolSchemaChars,
    maxCallDepth: parent.maxCallDepth,
    failurePropagation: parent.failurePropagation,
    maxRestores: parent.maxRestores,
  };
}

/**
 * Forward the parent's statelog sink to a subprocess so child events land in
 * the SAME log the parent writes — nested under the parent's subprocessRun
 * span via the inherited runId + adopted span root. Without this, a child
 * compiled at runtime has observability baked OFF and its execution is
 * invisible in the parent's logs.
 *
 * Precedence: an explicit child logFile from the caller (run(logFile:))
 * always wins; a parent with observability disabled forwards nothing. The
 * parent's logFile is absolutized against the parent's cwd so a child
 * launched with a different `cwd` still appends to the same file.
 */
export function withParentStatelog(
  overrides: Partial<AgencyConfig> | undefined,
  parentConfig: {
    observability?: boolean;
    host?: string;
    apiKey?: string;
    projectId?: string;
    requestTimeoutMs?: number;
    maxValueChars?: number;
    metadata?: NonNullable<AgencyConfig["log"]>["metadata"];
    logFile?: string;
  },
): Partial<AgencyConfig> | undefined {
  if (overrides?.log?.logFile) return overrides;
  if (!parentConfig.observability) return overrides;
  const logFile = parentConfig.logFile
    ? path.isAbsolute(parentConfig.logFile)
      ? parentConfig.logFile
      : path.resolve(process.cwd(), parentConfig.logFile)
    : undefined;
  // Forward the parent's EFFECTIVE remote sink (host/apiKey/projectId/…) so the
  // child traces to the same destination and credential — this is what carries a
  // per-invocation observability override into a subprocess. Parent values win
  // over the child's own `log` (the child inherits the parent's trace).
  const inheritedLog: NonNullable<AgencyConfig["log"]> = {
    ...(parentConfig.host !== undefined ? { host: parentConfig.host } : {}),
    ...(parentConfig.apiKey !== undefined ? { apiKey: parentConfig.apiKey } : {}),
    ...(parentConfig.projectId !== undefined ? { projectId: parentConfig.projectId } : {}),
    ...(parentConfig.requestTimeoutMs !== undefined
      ? { requestTimeoutMs: parentConfig.requestTimeoutMs }
      : {}),
    ...(parentConfig.maxValueChars !== undefined
      ? { maxValueChars: parentConfig.maxValueChars }
      : {}),
    ...(parentConfig.metadata !== undefined ? { metadata: parentConfig.metadata } : {}),
    ...(logFile ? { logFile } : {}),
  };
  const mergedLog = { ...overrides?.log, ...inheritedLog };
  return {
    ...overrides,
    observability: true,
    ...(Object.keys(mergedLog).length > 0 ? { log: mergedLog } : {}),
  };
}

/** The parent's config under the caller's explicit overrides, key by key,
 *  except that a model and its provider go together: an override that names
 *  `client.defaultModel` without `client.defaultProvider` drops the parent's
 *  provider, so smoltalk picks one from the model name. This is the rule
 *  `applyCliFlags` applies to a bare `--model`. */
export function withParentConfig(
  overrides: Partial<AgencyConfig> | undefined,
  parentConfig: Partial<AgencyConfig>,
): Partial<AgencyConfig> {
  const explicit = overrides ?? {};
  const bareModel =
    explicit.client?.defaultModel !== undefined && explicit.client.defaultProvider === undefined;
  let base = parentConfig;
  if (bareModel && parentConfig.client !== undefined) {
    const { defaultProvider: _dropped, ...client } = parentConfig.client;
    base = { ...parentConfig, client };
  }
  return mergeConfig(base, explicit) as Partial<AgencyConfig>;
}

/**
 * Merge the parent's provider-module paths into the config overrides sent to a
 * subprocess, resolving relative paths to absolute against the parent's cwd so
 * they still resolve in a child launched with a different `cwd`. Returns the
 * overrides unchanged when the parent has no configured provider modules.
 */
export function withParentProviderModules(
  overrides: Partial<AgencyConfig> | undefined,
  parentModules: string[],
): Partial<AgencyConfig> | undefined {
  if (!parentModules || parentModules.length === 0) return overrides;
  const absolute = parentModules.map((p) =>
    path.isAbsolute(p) ? p : path.resolve(process.cwd(), p),
  );
  return {
    ...overrides,
    client: { ...overrides?.client, providerModules: absolute },
  };
}
