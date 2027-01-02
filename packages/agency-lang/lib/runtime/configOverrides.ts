import type { SmolConfig } from "smoltalk";

import { parseDurationMs } from "../duration.js";
import type { AgencyConfig, UnansweredChildInterrupts } from "../config/config.js";
import type { StatelogConfig } from "../statelogClient.js";
import type { LogLevel } from "../logger.js";
import type { TraceConfig } from "./trace/types.js";
import { inheritClientDefaults } from "./llmConfig.js";

// `trustedModules` (from `sandbox.trustedModules`) is deliberately absent
// here: a runtime override must never widen what the sandbox may import. A
// run's `hostConfig` can, and `createExecutionContext` reads it there. A
// child receives its list on SubprocessRunInfo, seeded by the bootstrap from
// the parent; see docs/dev/runtime/trusted-modules.md.
export type RuntimeContextConstructorArgs = {
  statelogConfig: StatelogConfig;
  smoltalkDefaults: Partial<SmolConfig>;
  maxToolResultChars?: number;
  maxToolSchemaChars?: number;
  providerModules?: string[];
  dirname: string;
  maxRestores?: number;
  maxCallDepth?: number;
  failurePropagation?: "off" | "warn" | "on";
  budget?: { maxCost?: number; maxTimeMs?: number };
  traceConfig?: TraceConfig;
  verbose?: boolean;
  logLevel?: LogLevel;
  unansweredChildInterrupts?: UnansweredChildInterrupts;
  restrictChildModelCalls?: boolean;
  containChildren?: boolean;
};

let activeRuntimeConfigOverrides: Partial<AgencyConfig> | undefined;

export function setRuntimeConfigOverrides(overrides: Partial<AgencyConfig> | undefined): void {
  activeRuntimeConfigOverrides = overrides;
}

export function getRuntimeConfigOverrides(): Partial<AgencyConfig> | undefined {
  return activeRuntimeConfigOverrides;
}

/**
 * Run `fn` with `overrides` installed as the active runtime config overrides,
 * restoring whatever was set before when `fn` settles.
 *
 * A host that serves many compiled modules from one process uses this to bind
 * per-module log/observability config at the moment it imports that module: the
 * overrides are read by the `RuntimeContext` constructor, which runs while the
 * module is importing, so the import must happen inside `fn`. The overrides only
 * need to differ per module (not per request), because they are frozen into that
 * module's `RuntimeContext` at import and every later invocation derives from it.
 *
 * The overrides live in a single process-global, so a host serving concurrently
 * MUST serialize its imports (e.g. behind a mutex) — otherwise two overlapping
 * `withRuntimeConfigOverrides` scopes would read each other's values. This helper
 * does not lock; it only pairs set with restore.
 */
export async function withRuntimeConfigOverrides<T>(
  overrides: Partial<AgencyConfig> | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  const previous = activeRuntimeConfigOverrides;
  activeRuntimeConfigOverrides = overrides;
  try {
    return await fn();
  } finally {
    activeRuntimeConfigOverrides = previous;
  }
}

/**
 * Apply runtime config overrides — a `Partial<AgencyConfig>` — onto the args
 * used to construct a `RuntimeContext`. This is THE single runtime merge; it
 * serves two transports:
 *   • subprocess IPC: the parent forwards `configOverrides` in the spawn
 *     message (`setRuntimeConfigOverrides` sets the active value).
 *   • bundled agents / packed bundles: `AGENCY_CONFIG_OVERRIDES` in the env
 *     (`lib/config/config.ts` `readConfigOverrides`), passed explicitly by the caller.
 *
 * Fields honored (others are ignored — the runtime has its own pathways):
 *   • `log.*` + `observability` → statelogConfig
 *   • `traceFile` / `traceDir` → traceConfig (the `trace` boolean is only a
 *     marker set alongside them by applyCliFlags; the file/dir drive output).
 *     An override always wins over the baked traceConfig: a supplied `traceDir`
 *     clears any baked `traceFile` (which `resolveTraceFilePath` would otherwise
 *     prefer), so a per-run `--trace` dir actually takes effect.
 *   • `client.providerModules` → merged with baked modules (subprocess loads
 *     the same custom/local providers; de-duped at load time).
 *   • `maxCallDepth` → inherit the parent's runaway-recursion ceiling.
 *   • `failurePropagation` → inherit the parent's failure-propagation mode.
 *   • `budget` → the root spend/time cap; the config shape (`maxTime` as a
 *     duration string) is resolved to `{ maxCost, maxTimeMs }` here. This is how
 *     a host (statelog) sets a served agent's per-agent spend limit.
 *   • `client.defaultModel` and `client.defaultProvider` → the model and its
 *     provider, by `defaultRoute`: a model named alone clears the baked
 *     provider, as the code generator would have.
 *   • `client.apiKey` and `client.baseUrl` → merged per provider over the baked
 *     ones.
 *   • `client.logLevel` and `client.openRouter` → replace the baked ones.
 *   • `client.maxToolResultChars` and `client.maxToolSchemaChars` → the tool
 *     caps.
 *   • `checkpoints.maxRestores` → the restore cap.
 *   • `sandbox.unansweredChildInterrupts` → what this program tells a child
 *     process that asks. `sandbox.trustedModules` is never applied here.
 *   • `sandbox.restrictChildModelCalls` → whether a child's model calls are
 *     held to this program's servers and keys.
 *   • `sandbox.containChildren` → whether a child starts in the host's
 *     sandbox.
 *
 * A field added here goes in `HOST_CONFIG_PATHS` (`hostConfigPaths.ts`) too,
 * unless a run cannot take it once it has started.
 *
 * Other `client` paths are not applied: `client.statelog` and
 * `client.llamaCpp` are baked only, and the rest (`modelAliases`, `modelsDir`,
 * and so on) are read from the config file at runtime by the code that needs
 * them. All three entry points (the env variable, the IPC message, and
 * `withRuntimeConfigOverrides`) get every field above, since they share this
 * function.
 */
export function applyRuntimeConfigOverridesToContextArgs(
  args: RuntimeContextConstructorArgs,
  overrides: Partial<AgencyConfig> | undefined = activeRuntimeConfigOverrides,
): RuntimeContextConstructorArgs {
  if (!overrides) return args;

  const statelogOverrides: Partial<StatelogConfig> = {
    ...(overrides.log ?? {}),
  };
  if (overrides.observability !== undefined) {
    statelogOverrides.observability = overrides.observability;
  }

  const merged: RuntimeContextConstructorArgs = {
    ...args,
    statelogConfig: { ...args.statelogConfig, ...statelogOverrides },
  };

  if (overrides.traceFile || overrides.traceDir) {
    merged.traceConfig = {
      ...(args.traceConfig ?? {}),
      // Override wins over baked. An explicit file sets traceFile; a dir-only
      // override clears any baked traceFile so the dir is honored (see above).
      ...(overrides.traceFile
        ? { traceFile: overrides.traceFile }
        : { traceFile: undefined, traceDir: overrides.traceDir }),
    };
  }

  const overrideModules = overrides.client?.providerModules;
  if (overrideModules && overrideModules.length > 0) {
    merged.providerModules = [...(args.providerModules ?? []), ...overrideModules];
  }

  // Let a subprocess inherit the parent's runaway-recursion ceiling.
  if (overrides.maxCallDepth !== undefined) {
    merged.maxCallDepth = overrides.maxCallDepth;
  }

  // Let a subprocess inherit the parent's failure-propagation mode.
  if (overrides.failurePropagation !== undefined) {
    merged.failurePropagation = overrides.failurePropagation;
  }

  // Root budget: resolve the config shape (maxTime as a duration string) into
  // the numeric shape the guard installer uses. A malformed maxTime throws —
  // fail closed, never silently run a cost-capped agent unbounded.
  if (overrides.budget !== undefined) {
    const b = overrides.budget;
    merged.budget = {
      ...(merged.budget ?? {}),
      ...(b.maxCost !== undefined ? { maxCost: b.maxCost } : {}),
      ...(b.maxTime !== undefined
        ? { maxTimeMs: parseDurationMs(b.maxTime, "budget.maxTime") }
        : {}),
    };
  }

  const client = overrides.client;
  if (client !== undefined) {
    merged.smoltalkDefaults = inheritClientDefaults(args.smoltalkDefaults, client);
    if (client.maxToolResultChars !== undefined) {
      merged.maxToolResultChars = client.maxToolResultChars;
    }
    if (client.maxToolSchemaChars !== undefined) {
      merged.maxToolSchemaChars = client.maxToolSchemaChars;
    }
  }
  if (overrides.checkpoints?.maxRestores !== undefined) {
    merged.maxRestores = overrides.checkpoints.maxRestores;
  }
  // What this program tells a child process that asks. It is the parent's
  // own choice: a parent never hands it to a child (`parentConfigOverrides`
  // leaves it out), and a served request cannot set it
  // (`selectContextOverride` leaves it out).
  if (overrides.sandbox?.unansweredChildInterrupts !== undefined) {
    merged.unansweredChildInterrupts = overrides.sandbox.unansweredChildInterrupts;
  }
  // Not handed on here either. A held child gets its limits with its
  // identity (`modelCallLimitsForChild`), where no config can loosen them.
  if (overrides.sandbox?.restrictChildModelCalls !== undefined) {
    merged.restrictChildModelCalls = overrides.sandbox.restrictChildModelCalls;
  }
  // Nor here: a contained child is told so with its identity.
  if (overrides.sandbox?.containChildren !== undefined) {
    merged.containChildren = overrides.sandbox.containChildren;
  }

  return merged;
}
