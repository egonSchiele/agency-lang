import type { AgencyConfig } from "../config/config.js";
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
  branchDefaults: Partial<LlmDefaults> = {},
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
