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

/** Finds `llama-server` when a model needs it. A found path is kept; a
 *  missing one is looked for again next time, so installing it while the
 *  server runs is enough. */
export type LlamaServerLocator = () => { path: string } | { missing: string };

export function llamaServerLocator(where: {
  agencyJson?: string;
  env?: string;
  which?: (name: string) => string | null;
}): LlamaServerLocator {
  let found: { path: string } | null = null;
  return () => {
    if (found !== null) {
      return found;
    }
    const chosen = chooseLlamaServer({
      agencyJson: where.agencyJson,
      env: where.env,
      which: where.which ?? ((name) => findOnPath(name)),
    });
    if ("path" in chosen) {
      found = chosen;
    }
    return chosen;
  };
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

/** The context a served GGUF model gets: what in-process llama.cpp gives a
 *  model in Agency, so a model behaves the same served or not. */
export const LLAMA_SERVER_CONTEXT = 32768;

/** The arguments `llama-server` is started with. `--jinja` formats prompts
 *  with the model's own chat template, which tool calls need. The context
 *  and the slots are set rather than left to llama-server: its defaults
 *  vary by build, and are either a small context split across several
 *  slots (one request's context shrinks without a word) or the model's
 *  whole trained context, whose cache is allocated up front and can be far
 *  more than the memory estimate. One slot means requests to the model run
 *  one at a time and wait in llama-server's queue, as in-process GGUF does.
 *  The live check (build 12359) did not try more slots or a larger
 *  context, so both stay as they are.
 *
 *  `-n` and `--reasoning-budget` are a backstop. The front door gives
 *  every request a length and a budget (`capMaxTokens`, then
 *  `LLAMA_SERVER_RULES`), so these apply only to a request that reaches
 *  llama-server without one. llama-server's own defaults are no limit on
 *  either. The budget comes from the same rule the front door uses. */
export function llamaServerArgs(args: { file: string; port: number; maxTokens: number }): string[] {
  const budget = thinkingBudgetWithin(args.maxTokens, null);
  return [
    ...["-m", args.file, "--host", "127.0.0.1", "--port", String(args.port), "--jinja"],
    ...["-c", String(LLAMA_SERVER_CONTEXT), "-np", "1"],
    ...["-n", String(args.maxTokens), "--reasoning-budget", String(budget)],
  ];
}
