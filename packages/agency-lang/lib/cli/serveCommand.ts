import prompts from "prompts";
import { parseServeConfig, readServeConfig, type ServeConfig } from "../local/serveConfig.js";
import {
  _catalogKind,
  _listDownloadedModels,
  defaultCacheDir,
  formatGB,
  type DownloadedModel,
} from "../stdlib/localModels.js";
import { serveConfig, type ServeHandle } from "./localServe.js";

/** The `agency local serve` command: its command line, the picker it opens
 *  when it names no model, and the run until Ctrl-C. What to serve is a
 *  serve config; `serveConfig` in `localServe.ts` serves it. */

/** The `serve` command line as commander parsed it. Everything else about
 *  what to serve is in the config file. */
export type ServeCommandLine = {
  /** A serve config file. It is `--file`, since the whole CLI's `--config`
   *  already names an agency.json. */
  file?: string;
  /** Overrides the file's port. */
  port?: number;
  /** Overrides the file's `maxContext`, the ceiling for GGUF models whose
   *  entry gives none. */
  maxContext?: number;
  logPrompts?: boolean;
};

/** The port `agency local serve` listens on when nothing names one. */
export const DEFAULT_SERVE_PORT = 8080;

/** The config an `agency local serve` command line asks for: the names,
 *  each loaded at startup, or the `--file` serve config. `--port` outranks
 *  the file's port, and 8080 is used when neither gives one. Null when it
 *  names nothing, so the picker asks. Names and `--file` together are
 *  refused: one place says what is served. */
export function configFromCommandLine(
  values: string[],
  opts: ServeCommandLine,
): ServeConfig | null {
  if (values.length > 0 && opts.file !== undefined) {
    throw new Error(
      `Name models on the command line or in --file ${opts.file}, not both. ` +
        `Put ${values.join(", ")} in the file's "models".`,
    );
  }
  const base: ServeConfig | null =
    opts.file !== undefined
      ? readServeConfig(opts.file)
      : values.length > 0
        ? parseServeConfig({ models: values }, process.cwd())
        : null;
  if (base === null) {
    return null;
  }
  const config: ServeConfig = { ...base, port: opts.port ?? base.port ?? DEFAULT_SERVE_PORT };
  if (opts.maxContext !== undefined) {
    config.maxContext = opts.maxContext;
  }
  if (opts.logPrompts === true) {
    config.logPrompts = true;
  }
  return config;
}

// ---------------------------------------------------------------------------
// The picker: what `agency local serve` offers when it is given no model.
// ---------------------------------------------------------------------------

export type ServeChoice = { title: string; value: string };

/** The models `serve` can start without downloading anything: every model
 *  under the models directory whose record says every file is there, and
 *  whose kind is known. A GGUF model is offered when it is a chat model,
 *  since llama-server serves only those. A model whose kind nothing says is
 *  not offered: the picker cannot give the config entry `serve` would need
 *  for it. */
export function serveChoices(downloaded: DownloadedModel[]): ServeChoice[] {
  // One row per repo id. The same model can sit in both layouts, and two rows
  // with the same value would let you pick it twice, which `serveTargets` refuses.
  const byRepo: Record<string, DownloadedModel> = {};
  for (const model of downloaded) {
    // The downloaded list calls every GGUF model chat, so the catalog's kind
    // comes first: serve refuses a GGUF embedding model.
    const servable =
      model.backend !== "llama-cpp" || (_catalogKind(model.name) ?? model.kind) === "chat";
    if (
      servable &&
      model.complete &&
      model.kind !== undefined &&
      byRepo[model.name] === undefined
    ) {
      byRepo[model.name] = model;
    }
  }
  return Object.values(byRepo)
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((m) => ({
      title: `${m.name}  (${formatGB(m.sizeBytes)}, ${m.kind})`,
      value: choiceValue(m),
    }));
}

/** What the picker hands `serve` for a downloaded model: `<backend>:<repo>`
 *  for a served backend, the `hf:` URI for a GGUF model in its folder, and
 *  the path for a loose `.gguf` file. */
function choiceValue(model: DownloadedModel): string {
  if (model.backend !== "llama-cpp") {
    return `${model.backend}:${model.name}`;
  }
  return model.layout === "agency" ? model.name : model.path;
}

export type PickDeps = {
  downloaded: () => DownloadedModel[];
  /** Both ends of the terminal are a TTY, so a prompt can be drawn and read. */
  tty: boolean;
  /** Asks which models to serve. Null when the prompt was cancelled. */
  ask: (choices: ServeChoice[]) => Promise<string[] | null>;
};

/** The models to serve when the command line named none. An empty array
 *  means the user cancelled or ticked nothing, and the caller should exit
 *  without serving. Throws when there is nothing to offer, or when there is
 *  no terminal to ask on. */
export async function pickModelsToServe(deps: PickDeps): Promise<string[]> {
  const choices = serveChoices(deps.downloaded());
  if (choices.length === 0) {
    throw new Error("No models are downloaded. Run:\n  agency local download <name>");
  }
  if (!deps.tty) {
    // A script asked for a server and named no model. Say what it could
    // have named rather than waiting on a prompt nobody can answer.
    const names = choices.map((c) => `  ${c.value}`).join("\n");
    throw new Error(`Pass a model: agency local serve <name>\nDownloaded models:\n${names}`);
  }
  const picked = await deps.ask(choices);
  return picked ?? [];
}

function realPickDeps(cacheDir: string): PickDeps {
  return {
    downloaded: () => _listDownloadedModels(cacheDir),
    tty: process.stdin.isTTY === true && process.stdout.isTTY === true,
    ask: async (choices) => {
      const answer = await prompts({
        type: "multiselect",
        name: "models",
        message: "Which models do you want to serve?",
        hint: "space to select, enter to confirm",
        instructions: false,
        choices,
      });
      // Cancellation can surface as a missing key or as null.
      return (answer.models as string[] | undefined) ?? null;
    },
  };
}

/** The config for the models the picker's person ticks, or null when they
 *  tick none. */
async function pickedConfig(opts: ServeCommandLine): Promise<ServeConfig | null> {
  const picked = await pickModelsToServe(realPickDeps(defaultCacheDir()));
  return picked.length === 0 ? null : configFromCommandLine(picked, opts);
}

/** The CLI entry: serve until Ctrl-C, or until a process dies. With no
 *  model named and no config, ask which of the downloaded ones to serve. */
export async function localServe(values: string[], opts: ServeCommandLine): Promise<void> {
  let handle: ServeHandle;
  try {
    const config = configFromCommandLine(values, opts) ?? (await pickedConfig(opts));
    if (config === null) {
      // Cancelled, or nothing ticked: nothing to serve, and nothing wrong.
      return;
    }
    handle = await serveConfig(config);
  } catch (err) {
    console.error((err as Error).message);
    process.exit(1);
  }
  const stop = () => {
    void handle.close().then(() => process.exit(0));
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  const ended = await Promise.race([
    handle.failure.then((why) => ({ why })),
    handle.shutdownRequested.then(() => ({ why: null })),
  ]);
  if (ended.why !== null) {
    console.error(ended.why);
  }
  await handle.close();
  process.exit(ended.why === null ? 0 : 1);
}
