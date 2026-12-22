import type { CliFlags } from "@/config/config.js";
import type { InvocationOptions } from "@/runtime/invocationOptions.js";
import { resolveBudget } from "./budget.js";
import { resolveRunPolicy } from "./runPolicy.js";

/** The run flags `agency debug` shares with `agency run`. The compile
 *  settings (`CliFlags`) are folded onto the config before compiling, as
 *  `run` does; the rest become the invocation the debugged run and every
 *  resume it makes are called with. */
export type DebugRunFlags = CliFlags & {
  policy?: string;
  approve?: string;
  reject?: string;
  maxCost?: string;
  maxTime?: string;
  local?: string;
  draft?: string;
  agencyOnly?: boolean;
};

/** How `agency debug` gets the program it runs. `--agency-only` is
 *  decided first: a safety flag must not be dropped because `agency.json`
 *  points at precompiled output. Naming `--dist-dir` as well contradicts
 *  it, so that pair is refused. */
export function compileChoice(flags: {
  agencyOnly?: boolean;
  distDir?: string;
  configDistDir?: string;
}):
  | { mode: "agency-only" }
  | { mode: "dist-dir"; distDir: string }
  | { mode: "compile" }
  | { refused: string } {
  if (flags.agencyOnly && flags.distDir) {
    return { refused: "--agency-only compiles the program itself; drop --dist-dir." };
  }
  if (flags.agencyOnly) {
    return { mode: "agency-only" };
  }
  const distDir = flags.distDir ?? flags.configDistDir;
  if (distDir) {
    return { mode: "dist-dir", distDir };
  }
  return { mode: "compile" };
}

/** What `--attach` asks for. Commander gives `true` for a bare
 *  `--attach`, the text for `--attach 123`, and nothing when the flag is
 *  absent. A file and `--attach` together contradict each other: the
 *  attached program is already running. */
export function attachTarget(flags: {
  attach?: string | boolean;
  file?: string;
  /** The other flags the person typed, as `--policy`: none of them
   *  applies to a program that is already running, and a flag that is
   *  parsed and dropped would look as if it worked. */
  others?: string[];
}): { mode: "debug" } | { mode: "attach"; pid?: number } | { refused: string } {
  if (flags.attach === undefined || flags.attach === false) {
    return { mode: "debug" };
  }
  if (flags.file !== undefined) {
    return { refused: "--attach takes a pid, not a file; the program is already running." };
  }
  const others = flags.others ?? [];
  if (others.length > 0) {
    return {
      refused:
        `${others.join(", ")} ${others.length === 1 ? "does" : "do"} not apply with --attach; ` +
        `the program keeps the options it was started with.`,
    };
  }
  if (flags.attach === true) {
    return { mode: "attach" };
  }
  if (!/^\d+$/.test(flags.attach) || Number(flags.attach) === 0) {
    return { refused: `--attach needs a process id, not "${flags.attach}".` };
  }
  return { mode: "attach", pid: Number(flags.attach) };
}

/** The invocation for a debugged run: the root policy the flags describe
 *  and the budget, in the config's own shape (dollars, and a duration
 *  string checked here so a bad one is refused before anything runs).
 *  `run` carries the same values to its child as environment variables;
 *  the debugger runs the program in its own process, so they travel as
 *  `InvocationOptions`, which a node call, a resume, and a rewind all
 *  take. Throws on a policy or duration that cannot be read. */
export function invocationFromRunFlags(flags: DebugRunFlags, cwd: string): InvocationOptions {
  const invocation: InvocationOptions = {};
  const runPolicy = resolveRunPolicy({
    policy: flags.policy,
    approve: flags.approve,
    reject: flags.reject,
    agencyOnly: flags.agencyOnly,
    cwd,
  });
  if (runPolicy) {
    invocation.policy = runPolicy.policy;
  }
  // `resolveBudget` checks both flags and owns their error messages; the
  // values it returns are strings for `run`'s child, so the flags themselves
  // are kept, in the shape `AgencyConfig.budget` takes.
  const checked = resolveBudget({ maxCost: flags.maxCost, maxTime: flags.maxTime });
  const budget: { maxCost?: number; maxTime?: string } = {};
  if (checked.maxCost !== undefined) {
    budget.maxCost = Number(checked.maxCost);
  }
  if (flags.maxTime !== undefined) {
    budget.maxTime = flags.maxTime;
  }
  if (Object.keys(budget).length > 0) {
    invocation.config = { budget };
  }
  return invocation;
}
