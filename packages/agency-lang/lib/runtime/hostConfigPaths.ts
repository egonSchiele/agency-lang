import type { AgencyConfig } from "../config/config.js";

// This file imports nothing but a type, so the `agency-lang/config` entry
// point can use it without loading the runtime.

/** The config fields a run's `hostConfig` option applies, as dotted paths.
 *  They are the fields `applyRuntimeConfigOverridesToContextArgs` applies,
 *  with two differences. `traceFile` and `traceDir` are left out: a run
 *  truncates its trace file before its execution context exists, so a
 *  `hostConfig` cannot move it. `sandbox.trustedModules` is added:
 *  `createExecutionContext` reads it from `hostConfig` itself, so that no
 *  environment variable can set it. */
export const HOST_CONFIG_PATHS: string[] = [
  "log",
  "observability",
  "maxCallDepth",
  "failurePropagation",
  "budget",
  "checkpoints.maxRestores",
  "client.providerModules",
  "client.defaultModel",
  "client.defaultProvider",
  "client.apiKey",
  "client.baseUrl",
  "client.logLevel",
  "client.openRouter",
  "client.maxToolResultChars",
  "client.maxToolSchemaChars",
  "sandbox.unansweredChildInterrupts",
  "sandbox.restrictChildModelCalls",
  "sandbox.containChildren",
  "sandbox.trustedModules",
];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function pathsOutside(value: Record<string, unknown>, prefix: string): string[] {
  return Object.keys(value).flatMap((key) => {
    const fieldPath = `${prefix}${key}`;
    if (HOST_CONFIG_PATHS.includes(fieldPath)) {
      return [];
    }
    const child = value[key];
    const holdsListedPaths = HOST_CONFIG_PATHS.some((listed) => listed.startsWith(`${fieldPath}.`));
    return holdsListedPaths && isPlainObject(child)
      ? pathsOutside(child, `${fieldPath}.`)
      : [fieldPath];
  });
}

/** The dotted paths of `config` that a `hostConfig` would ignore, in the
 *  config's key order. Empty when every field is one it applies. */
export function fieldsOutsideHostConfig(config: Partial<AgencyConfig>): string[] {
  return pathsOutside(config, "");
}
