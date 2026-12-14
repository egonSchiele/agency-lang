import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  ggufModelDir,
  ggufModelSizeBytes,
  readGgufModelRecord,
} from "../stdlib/ggufModelRecord.js";
import { downloadedGgufFile } from "../stdlib/ggufModelFiles.js";
import { thinkingBudgetWithin } from "./llamaServerRules.js";

/** llama.cpp's own OpenAI server, which `agency local serve` runs a GGUF
 *  chat model with: one process per model, behind the front door, as
 *  mlx_lm.server is for an MLX one. Agency does not install it. */

/** How readiness asks a process whether its model has loaded. `retryStatuses`
 *  are answers that mean "still loading": the wait tries again on them
 *  instead of failing. */
export type ReadinessProbe = {
  method: "GET" | "POST";
  path: string;
  body?: string;
  retryStatuses: number[];
};

/** llama-server answers `/health` with 503 while it loads its model, and
 *  200 once it can generate. */
export const LLAMA_SERVER_READINESS: ReadinessProbe = {
  method: "GET",
  path: "/health",
  retryStatuses: [503],
};

/** The wrapper `llama-server` runs under. The pool stops a model by
 *  signalling the process it spawned, and a Python model server exits with
 *  Agency by watching its standard input; `llama-server` does neither, so
 *  the wrapper does both for it. It ships beside this file. */
export const LLAMA_SERVER_WRAPPER = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "llamaServerWrapper.mjs",
);

const INSTALL = "brew install llama.cpp";

/** The `llama-server` to run: `client.llamaCpp.server` in agency.json, then
 *  `AGENCY_LLAMA_SERVER`, then `llama-server` on PATH. A setting for the
 *  machine, so never a field of the serve file. */
export function chooseLlamaServer(args: {
  agencyJson?: string;
  env?: string;
  which: (name: string) => string | null;
}): { path: string } | { missing: string } {
  const chosen = args.agencyJson ?? args.env ?? args.which("llama-server");
  if (chosen !== null && chosen !== undefined && chosen !== "") {
    return { path: chosen };
  }
  return {
    missing:
      `A GGUF model is served by llama.cpp's llama-server, and none was found. ` +
      `Install it with:\n  ${INSTALL}\n` +
      `or name it as client.llamaCpp.server in agency.json, or in AGENCY_LLAMA_SERVER.`,
  };
}

/** What Agency reads from a `llama-server` once, when it is found: whether
 *  it can fit a model's context to memory (`--fit`), and the free memory it
 *  sees on its first device, in MiB (null when it lists none). */
export type LlamaServerProbe = { fits: boolean; deviceFreeMiB: number | null };

/** A found `llama-server`, with what its probe read. */
export type LocatedLlamaServer = { path: string; deviceFreeMiB: number | null };

/** Finds `llama-server` when a model needs it. A found path is kept; a
 *  missing one is looked for again next time, so installing it while the
 *  server runs is enough. */
export type LlamaServerLocator = () => LocatedLlamaServer | { missing: string };

export function llamaServerLocator(where: {
  agencyJson?: string;
  env?: string;
  which?: (name: string) => string | null;
  probe?: (program: string) => LlamaServerProbe;
}): LlamaServerLocator {
  let found: LocatedLlamaServer | null = null;
  return () => {
    if (found !== null) {
      return found;
    }
    const chosen = chooseLlamaServer({
      agencyJson: where.agencyJson,
      env: where.env,
      which: where.which ?? ((name) => findOnPath(name)),
    });
    if ("missing" in chosen) {
      return chosen;
    }
    const probe = (where.probe ?? probeLlamaServer)(chosen.path);
    if (!probe.fits) {
      return { missing: tooOldMessage(chosen.path) };
    }
    found = { path: chosen.path, deviceFreeMiB: probe.deviceFreeMiB };
    return found;
  };
}

/** Why a `llama-server` without `--fit` is not used: without it, the only
 *  safe context is a fixed one, and a model's whole context could be more
 *  memory than the machine has. */
function tooOldMessage(program: string): string {
  return (
    `${program} has no --fit option, which Agency uses to fit a model's context to this ` +
    `machine's memory. Update llama.cpp:\n  brew upgrade llama.cpp`
  );
}

/** How long Agency waits for `llama-server --help` or `--list-devices`. */
const PROBE_TIMEOUT_MS = 30_000;

/** Runs `llama-server --help` and `--list-devices`. A program that cannot
 *  run reads as one without `--fit`, so the message names it. */
export function probeLlamaServer(program: string): LlamaServerProbe {
  const help = spawnSync(program, ["--help"], { encoding: "utf8", timeout: PROBE_TIMEOUT_MS });
  const fits = help.status === 0 && /(^|\s)--fit\b/m.test(help.stdout);
  if (!fits) {
    return { fits: false, deviceFreeMiB: null };
  }
  const devices = spawnSync(program, ["--list-devices"], {
    encoding: "utf8",
    timeout: PROBE_TIMEOUT_MS,
  });
  const text = `${devices.stdout ?? ""}\n${devices.stderr ?? ""}`;
  return { fits: true, deviceFreeMiB: deviceFreeMiB(text) };
}

/** The free memory of the first device `llama-server --list-devices`
 *  names with any, in MiB. A line reads
 *  `  MTL0: Apple M3 (18186 MiB, 18185 MiB free)`; the BLAS line has 0. */
export function deviceFreeMiB(listing: string): number | null {
  for (const match of listing.matchAll(/\((\d+) MiB, (\d+) MiB free\)/g)) {
    const free = Number(match[2]);
    if (free > 0) {
      return free;
    }
  }
  return null;
}

/** The margin `--fit` keeps free on a device when nothing else asks for
 *  more: llama.cpp's own default. */
export const FIT_FLOOR_MIB = 1024;

const MIB = 1024 * 1024;

/** The margin `--fit-target` asks llama.cpp to keep free, in MiB.
 *
 *  llama.cpp counts its device's whole limit as free: on a Mac, the GPU's
 *  share of memory, whatever else is running (18,185 MiB "free" of an
 *  18,186 MiB limit, with other apps open). Where the GPU shares memory
 *  with everything else, as on a Mac, the margin makes llama.cpp's room
 *  the memory actually available, less the reserve the pool keeps:
 *  `deviceFree - (available - reserve)`. Elsewhere a GPU has memory of its
 *  own, which llama.cpp measures itself, and the margin is its default. */
export function fitTargetMiB(args: {
  deviceFreeMiB: number | null;
  availableBytes: number;
  reserveBytes: number;
  sharedMemory: boolean;
}): number {
  if (!args.sharedMemory || args.deviceFreeMiB === null) {
    return FIT_FLOOR_MIB;
  }
  const roomMiB = Math.floor((args.availableBytes - args.reserveBytes) / MIB);
  return Math.max(FIT_FLOOR_MIB, args.deviceFreeMiB - roomMiB);
}

/** The first executable `name` on `searchPath` (a PATH value), or null. */
export function findOnPath(
  name: string,
  searchPath: string = process.env.PATH ?? "",
): string | null {
  for (const dir of searchPath.split(path.delimiter)) {
    if (dir === "") {
      continue;
    }
    const candidate = path.join(dir, name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // Not here.
    }
  }
  return null;
}

/** The file a downloaded GGUF model loads from, and its size: for an `hf:`
 *  URI, the file the downloader would hand back (the entry its folder's
 *  record names, the first part of a split model, or for a download from
 *  before those folders, the loose file the manifest names); for a path,
 *  the file itself. Null when it is not on disk. Never downloads. */
export function ggufFileOf(
  target: string,
  cacheDir: string,
): { path: string; sizeBytes: number } | null {
  const file = target.startsWith("hf:")
    ? downloadedGgufFile(cacheDir, target)
    : path.resolve(target);
  if (file === null) {
    return null;
  }
  // A split model's size is all its parts, which only its record lists.
  const folder = target.startsWith("hf:") ? ggufModelDir(cacheDir, target) : null;
  const record = folder === null ? null : readGgufModelRecord(folder);
  if (record !== null && path.dirname(file) === folder) {
    return { path: file, sizeBytes: ggufModelSizeBytes(record) };
  }
  try {
    return { path: file, sizeBytes: fs.statSync(file).size };
  } catch {
    return null;
  }
}

/** The least context fit may give a GGUF model: the fixed size every served
 *  GGUF model had before fit, and what in-process llama.cpp gives one. */
export const MIN_FIT_CONTEXT = 32768;

/** The arguments `llama-server` is started with. `--jinja` formats prompts
 *  with the model's own chat template, which tool calls need.
 *
 *  The context. With no `maxContext`, `-c` is left out and `--fit on`
 *  starts from the model's own context, read from its file, and lowers it
 *  until the weights, the cache (reserved whole at load) and the working
 *  memory fit, keeping `--fit-target` MiB free. `--fit` is on by default in
 *  recent builds; it is passed anyway, since the probe refuses a build
 *  without it and a build without it would reserve the whole context. A
 *  `maxContext` becomes `-c`, used as given: fit leaves a size it is given
 *  alone and moves layers to the CPU instead, which on a Mac frees no
 *  memory. So a ceiling is for asking for less.
 *
 *  `--fit-ctx`: fit never goes below `MIN_FIT_CONTEXT`, the fixed context
 *  every served GGUF model had before fit. `available` leaves out memory
 *  macOS could compress, so on a small or busy Mac fit alone could give a
 *  model less, and a request that used to work would fail. Below the
 *  minimum, fit moves layers to the CPU instead: slower, but it runs.
 *  llama.cpp caps the minimum at the model's own context (checked: 8,192
 *  for SmolLM2 with a 32,768 minimum).
 *
 *  `-np 1`: one slot, so the whole context is one request's. llama-server's
 *  default splits it across several, and a request's context shrinks
 *  without a word. Requests to the model run one at a time and wait in
 *  llama-server's queue, as in-process GGUF does.
 *
 *  `-n` and `--reasoning-budget` are a backstop. The front door gives
 *  every request a length and a budget (`capMaxTokens`, then
 *  `LLAMA_SERVER_RULES`), so these apply only to a request that reaches
 *  llama-server without one. llama-server's own defaults are no limit on
 *  either. The budget comes from the same rule the front door uses. */
export function llamaServerArgs(args: {
  file: string;
  port: number;
  maxTokens: number;
  maxContext?: number;
  fitTargetMiB: number;
}): string[] {
  const budget = thinkingBudgetWithin(args.maxTokens, null);
  const context = args.maxContext === undefined ? [] : ["-c", String(args.maxContext)];
  return [
    ...["-m", args.file, "--host", "127.0.0.1", "--port", String(args.port), "--jinja"],
    ...context,
    ...["--fit", "on", "--fit-target", String(args.fitTargetMiB)],
    ...["--fit-ctx", String(MIN_FIT_CONTEXT), "-np", "1"],
    ...["-n", String(args.maxTokens), "--reasoning-budget", String(budget)],
  ];
}

/** The context a running `llama-server` gave its model, from its `/props`
 *  (`default_generation_settings.n_ctx` in build 12774), or null when it
 *  does not say. Read once, when the model is ready. */
export async function readLlamaContext(
  port: number,
  fetchFn: typeof fetch,
): Promise<number | null> {
  try {
    const res = await fetchFn(`http://127.0.0.1:${port}/props`, {
      method: "GET",
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    if (!res.ok) {
      return null;
    }
    const body = (await res.json()) as { default_generation_settings?: { n_ctx?: unknown } };
    const context = body.default_generation_settings?.n_ctx;
    return typeof context === "number" && context > 0 ? context : null;
  } catch {
    return null;
  }
}
