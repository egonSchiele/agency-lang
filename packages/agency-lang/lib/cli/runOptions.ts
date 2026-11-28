import * as fs from "fs";
import * as path from "path";
import type { AgencyConfig } from "../config/config.js";
import { loadConfigSafe } from "../config/target.js";
import { fieldsOutsideHostConfig, HOST_CONFIG_PATHS } from "../runtime/hostConfigPaths.js";
import type { InvocationOptions } from "../runtime/invocationOptions.js";
import { resolveBudget } from "./budget.js";

/** The options a run takes from its starting program's command line. */
export type RunOptions = Pick<InvocationOptions, "config" | "hostConfig">;

type RunOptionsResult = { success: true; value: RunOptions } | { success: false; error: string };

type Budget = NonNullable<AgencyConfig["budget"]>;

function failure(error: string): RunOptionsResult {
  return { success: false, error };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The `budget` the flags ask for, with only the dimensions given. The time
 *  stays as typed: the runtime merge parses it with the parser that
 *  `resolveBudget` has just run it through. */
function budgetFromFlags(flags: { maxCost?: string; maxTime?: string }): Budget {
  resolveBudget(flags);
  const budget: Budget = {};
  if (flags.maxCost !== undefined) {
    budget.maxCost = Number(flags.maxCost);
  }
  if (flags.maxTime !== undefined) {
    budget.maxTime = flags.maxTime;
  }
  return budget;
}

/** The config in the file at `configPath`, or why a run cannot take it. */
function hostConfigFromFile(
  configPath: string,
): { success: true; value: Partial<AgencyConfig> } | { success: false; error: string } {
  const resolved = path.resolve(process.cwd(), configPath);
  if (!fs.existsSync(resolved)) {
    return { success: false, error: `Config file not found: ${configPath}` };
  }
  const { config, error } = loadConfigSafe(resolved);
  if (error !== undefined) {
    return { success: false, error };
  }
  const refused = fieldsOutsideHostConfig(config);
  if (refused.length > 0) {
    return {
      success: false,
      error:
        `${configPath} sets fields that a run cannot take from the program that starts it: ` +
        `${refused.join(", ")}. A config given this way can set only: ` +
        `${HOST_CONFIG_PATHS.join(", ")}.`,
    };
  }
  return { success: true, value: config };
}

/**
 * Turn a program's run flags into the options its run takes. For a program
 * that runs compiled Agency code in its own process: it spreads the value
 * into the options it gives the start and every resume.
 *
 * `--max-cost` and `--max-time` become `config.budget`, which caps the whole
 * run. A `--config` file becomes `hostConfig`, and is refused when it sets a
 * field a running program cannot take. A flag that was not given adds
 * nothing.
 */
export function runOptionsFromFlags(flags: {
  maxCost?: string;
  maxTime?: string;
  configPath?: string;
}): RunOptionsResult {
  const options: RunOptions = {};
  try {
    const budget = budgetFromFlags(flags);
    if (Object.keys(budget).length > 0) {
      options.config = { budget };
    }
  } catch (error) {
    return failure(errorMessage(error));
  }
  if (flags.configPath === undefined) {
    return { success: true, value: options };
  }
  const hostConfig = hostConfigFromFile(flags.configPath);
  if (!hostConfig.success) {
    return failure(`--config: ${hostConfig.error}`);
  }
  return { success: true, value: { ...options, hostConfig: hostConfig.value } };
}
