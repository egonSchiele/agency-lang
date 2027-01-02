/**
 * Trusted modules: directories of `.agency` modules a host vouches for, and
 * the directories their compiled JavaScript is in. The sandbox stops
 * checking at a trusted module and the child imports the host's compiled
 * file. See docs/dev/runtime/trusted-modules.md.
 *
 * This file holds the type, resolving a config entry to real paths,
 * finding the entry a file belongs to, mapping a source file to its
 * compiled file, and the one function that says which list this process
 * may use. It lives in lib/compiler, outside the browser lint scope,
 * because resolving a path reads the filesystem.
 */
import * as fs from "fs";
import * as path from "path";
import { isStrictDescendant } from "@/utils.js";
import { getSubprocessRunInfo } from "@/runtime/subprocessRunInfo.js";
import type { RuntimeContext } from "@/runtime/state/context.js";

/** A directory of `.agency` modules the host vouches for, and the directory
 *  their compiled JavaScript is in. As written in config they may be
 *  relative, to the folder of the config file; once resolved they are
 *  absolute real paths. */
export type TrustedModules = { source: string; compiled: string };

export type ResolvedTrustedModules =
  { ok: true; value: TrustedModules[] } | { ok: false; error: string };

/** Why a compile cannot bake `config`'s trusted modules, or null when it
 *  can: the list's paths are relative to the folder the config was loaded
 *  from, and a compile that was not given that folder must not guess it. */
export function trustedModulesRefusal(
  config: { sandbox?: { trustedModules?: TrustedModules[] } },
  configDir: string | undefined,
): string | null {
  const entries = config.sandbox?.trustedModules ?? [];
  if (entries.length === 0 || configDir !== undefined) {
    return null;
  }
  return (
    "Error: the config sets sandbox.trustedModules, and this command cannot compile such a " +
    "program: it does not tell the compiler which folder the config was loaded from, and the " +
    "setting's paths are relative to that folder. Use `agency compile`, `agency run`, " +
    "`agency test`, `agency debug`, `agency serve`, `agency pack` or `agency workflow`."
  );
}

/** Resolve each entry's paths against `baseDir` to real paths. A directory
 *  that does not exist, or is reached through a symlink, fails with the
 *  entry as written and the path it resolved to. */
export function resolveTrustedModules(
  entries: TrustedModules[],
  baseDir: string,
): ResolvedTrustedModules {
  let realBase: string;
  try {
    realBase = fs.realpathSync(path.resolve(baseDir));
  } catch (error) {
    return {
      ok: false,
      error: `trusted modules: '${baseDir}' cannot be resolved: ${messageOf(error)}`,
    };
  }
  const absolute = entries.map((entry) => ({
    source: path.resolve(realBase, entry.source),
    compiled: path.resolve(realBase, entry.compiled),
  }));
  return checkedTrustedModules(absolute, entries);
}

/** Check each entry, whose paths are absolute, and return them as real
 *  paths. A failure names the entry as `written` has it. */
function checkedTrustedModules(
  entries: TrustedModules[],
  written: TrustedModules[] = entries,
): ResolvedTrustedModules {
  const resolved: TrustedModules[] = [];
  for (const [index, entry] of entries.entries()) {
    const source = resolveDirectory(entry.source, written[index], "source");
    if (!source.ok) {
      return source;
    }
    const compiled = resolveDirectory(entry.compiled, written[index], "compiled");
    if (!compiled.ok) {
      return compiled;
    }
    resolved.push({ source: source.value, compiled: compiled.value });
  }
  return { ok: true, value: resolved };
}

function resolveDirectory(
  absolute: string,
  entry: TrustedModules,
  field: "source" | "compiled",
): { ok: true; value: string } | { ok: false; error: string } {
  const label = entryLabel(entry);
  let real: string;
  try {
    real = fs.realpathSync(absolute);
  } catch {
    // A missing compiled directory is a project not built yet. It fails
    // only when a tool sits under its source, where the validator names
    // the compiled file it looked for. A missing source directory is a
    // typo in the config.
    if (field === "compiled") {
      return { ok: true, value: absolute };
    }
    return { ok: false, error: `${label}: ${field} directory '${absolute}' does not exist` };
  }
  if (real !== absolute) {
    return {
      ok: false,
      error: `${label}: ${field} directory '${absolute}' goes through a symlink (it is really '${real}'); name the real path`,
    };
  }
  if (!fs.statSync(real).isDirectory()) {
    return { ok: false, error: `${label}: ${field} '${absolute}' is not a directory` };
  }
  return { ok: true, value: real };
}

/** The entry under whose `source` the real path `file` sits, or null. */
export function trustedEntryFor(file: string, entries: TrustedModules[]): TrustedModules | null {
  return entries.find((entry) => isStrictDescendant(entry.source, file)) ?? null;
}

/** The compiled file for a trusted `.agency` source: `source` swapped for
 *  `compiled`, `.agency` swapped for `.js`. */
export function compiledPathFor(file: string, entry: TrustedModules): string {
  const relative = path.relative(entry.source, file);
  return path.join(entry.compiled, relative.replace(/\.agency$/, ".js"));
}

/** The list this run has: in a subprocess, what the bootstrap seeded from
 *  the parent; at the root, the list in the run's `hostConfig`, or else the
 *  context's baked one. The working directory is never read. An entry that
 *  does not resolve throws, naming the entry. See
 *  docs/dev/runtime/trusted-modules.md. Nothing reads
 *  `sandbox.trustedModules` any other way.
 *
 *  A caller that compiles asks `trustedModulesFor`, which says whether that
 *  caller may use the list. */
export function effectiveTrustedModules(ctx: RuntimeContext<any>): TrustedModules[] {
  if (isSubprocess(ctx)) {
    return getSubprocessRunInfo().trustedModules ?? [];
  }
  return ctx.hostTrustedModules === undefined
    ? bakedTrustedModules(ctx)
    : hostTrustedModules(ctx, ctx.hostTrustedModules);
}

/** Who compiles a program that may import a trusted module. A `workflow`
 *  calls only the tools its host handed it. `any` is every other function:
 *  its program may import any export of a trusted module. */
export type TrustedModulesCaller = "workflow" | "any";

/** The list `caller` may compile with. Every import check asks this. The
 *  list in `agency.json` is for workflows alone. The list a run's
 *  `hostConfig` names is for every function, since the programs that use it
 *  run in the host's sandbox. */
export function trustedModulesFor(
  ctx: RuntimeContext<any>,
  caller: TrustedModulesCaller,
): TrustedModules[] {
  return caller === "workflow" || trustIsOpen(ctx) ? effectiveTrustedModules(ctx) : [];
}

/** Whether every function of this run may use its list, because a
 *  `hostConfig` named it. A child process is told by its parent. */
export function trustIsOpen(ctx: RuntimeContext<any>): boolean {
  return isSubprocess(ctx)
    ? getSubprocessRunInfo().trustIsOpen === true
    : ctx.hostTrustedModules !== undefined;
}

/** Every trusted folder this process knows of, whichever list names it.
 *  All of it is code the host may run itself, so no child may change it. */
export function allTrustedModules(ctx: RuntimeContext<any>): TrustedModules[] {
  return [...effectiveTrustedModules(ctx), ...bakedTrustedModules(ctx)];
}

function isSubprocess(ctx: RuntimeContext<any>): boolean {
  return (ctx.subprocessDepth ?? 0) > 0;
}

/** The list a run's `hostConfig` names, checked. */
function hostTrustedModules(ctx: RuntimeContext<any>, entries: TrustedModules[]): TrustedModules[] {
  if (entries.length === 0) {
    // Trusts nothing, so it needs no sandbox.
    return [];
  }
  if (!ctx.containChildren) {
    throw new Error(
      "hostConfig sets sandbox.trustedModules, which also needs sandbox.containChildren: true. " +
        "Any program in the run can use these modules, so each one must run in the host's sandbox.",
    );
  }
  const relative = entries.find(isRelative);
  if (relative !== undefined) {
    throw new Error(
      `${entryLabel(relative)} in hostConfig is not an absolute path. ` +
        "Write both folders as absolute paths, such as path.resolve(import.meta.dirname, 'src').",
    );
  }
  return resolvedOrThrow(entries);
}

/** The list from `agency.json`, whose paths the compiled module worked out
 *  from its own location. */
function bakedTrustedModules(ctx: RuntimeContext<any>): TrustedModules[] {
  const relative = ctx.trustedModules.find(isRelative);
  if (relative !== undefined) {
    throw new Error(
      `${entryLabel(relative)} ` +
        "is not an absolute path. This program was compiled by an older Agency, which " +
        "resolved the entry against the working directory. Compile it again.",
    );
  }
  return resolvedOrThrow(ctx.trustedModules);
}

function isRelative(entry: TrustedModules): boolean {
  return !path.isAbsolute(entry.source) || !path.isAbsolute(entry.compiled);
}

function entryLabel(entry: TrustedModules): string {
  return `trusted modules entry { source: '${entry.source}', compiled: '${entry.compiled}' }`;
}

function resolvedOrThrow(entries: TrustedModules[]): TrustedModules[] {
  const resolved = checkedTrustedModules(entries);
  if (!resolved.ok) {
    throw new Error(resolved.error);
  }
  return resolved.value;
}

/** The inverse of compiledPathFor, for a path a compiled module records
 *  for its own source: under an entry's `compiled` directory, the same
 *  relative path under its `source` directory. Any other path is returned
 *  as it is. */
export function sourcePathFor(file: string, entries: TrustedModules[]): string {
  const entry = entries.find((candidate) => isStrictDescendant(candidate.compiled, file));
  return entry === undefined ? file : path.join(entry.source, path.relative(entry.compiled, file));
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
