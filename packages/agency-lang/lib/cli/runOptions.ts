import * as fs from "fs";
import * as path from "path";
import type { AgencyConfig } from "../config/config.js";
import { loadConfigSafe } from "../config/target.js";
import { fieldsOutsideHostConfig, HOST_CONFIG_PATHS } from "../runtime/hostConfigPaths.js";
import type { InvocationOptions } from "../runtime/invocationOptions.js";
import { resolveBudget } from "./budget.js";

/** The options a run takes from its starting program's command line. */
export type RunOptions = Pick<InvocationOptions, "hostConfig">;

type Result<T> = { success: true; value: T } | { success: false; error: string };

type Budget = NonNullable<AgencyConfig["budget"]>;

function failure(error: string): { success: false; error: string } {
  return { success: false, error };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The `budget` the flags ask for, with only the dimensions given. The time
 *  stays as typed: the runtime merge parses it with the parser that
 *  `resolveBudget` has just run it through. */
function budgetFromFlags(flags: { maxCost?: string; maxTime?: string }): Result<Budget> {
  try {
    resolveBudget(flags);
  } catch (error) {
    return failure(errorMessage(error));
  }
  const budget: Budget = {};
  if (flags.maxCost !== undefined) {
    budget.maxCost = Number(flags.maxCost);
  }
  if (flags.maxTime !== undefined) {
    budget.maxTime = flags.maxTime;
  }
  return { success: true, value: budget };
}

/** The config in the file at `configPath`, or why a run cannot take it. */
function hostConfigFromFile(configPath: string): Result<Partial<AgencyConfig>> {
  const resolved = path.resolve(process.cwd(), configPath);
  if (!fs.existsSync(resolved)) {
    return failure(`Config file not found: ${configPath}`);
  }
  const { config, error } = loadConfigSafe(resolved);
  if (error !== undefined) {
    return failure(error);
  }
  const refused = fieldsOutsideHostConfig(config);
  if (refused.length > 0) {
    return failure(
      `${configPath} sets fields that a run cannot take from the program that starts it: ` +
        `${refused.join(", ")}. A config given this way can set only: ` +
        `${HOST_CONFIG_PATHS.join(", ")}.`,
    );
  }
  return { success: true, value: config };
}

/**
 * Turn a program's run flags into the options its run takes. For a program
 * that runs compiled Agency code in its own process: it spreads the value
 * into the options it gives the start and every resume.
 *
 * Everything goes into `hostConfig`. A `--config` file is refused when it
 * sets a field a running program cannot take. `--max-cost` and `--max-time`
 * become its `budget`, over the file's, one dimension at a time. That budget
 * caps the whole run, and it beats an `AGENCY_MAX_COST` or `AGENCY_MAX_TIME`
 * the program inherited, as `agency run --max-cost` decides its own child's
 * limit. A dimension with no flag and no value in the file is left to the
 * inherited variable. With no flags there is no `hostConfig`.
 */
export function runOptionsFromFlags(flags: {
  maxCost?: string;
  maxTime?: string;
  configPath?: string;
}): Result<RunOptions> {
  const budget = budgetFromFlags(flags);
  if (!budget.success) {
    return budget;
  }
  const fromFile =
    flags.configPath === undefined
      ? { success: true as const, value: {} }
      : hostConfigFromFile(flags.configPath);
  if (!fromFile.success) {
    return failure(`--config: ${fromFile.error}`);
  }
  const hostConfig: Partial<AgencyConfig> = { ...fromFile.value };
  if (Object.keys(budget.value).length > 0) {
    hostConfig.budget = { ...fromFile.value.budget, ...budget.value };
  }
  return { success: true, value: Object.keys(hostConfig).length > 0 ? { hostConfig } : {} };
}
