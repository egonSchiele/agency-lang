import { serveTargets, loggedDeps, type ServeDeps, type ServeHandle } from "../cli/localServe.js";
import { parseServeConfig, type ServeConfigInput } from "./serveConfig.js";

export type { ServedModel, ServeConfigInput } from "./serveConfig.js";

/** How `serve` runs, beside what it serves.
 *
 *  python  the Python to run the model servers with. Absent: the one
 *          `agency local serve` would choose
 *  log     receives each line the command would print to the terminal,
 *          and each line the model processes write. Absent: discarded */
export type ServeOptions = {
  python?: string;
  log?: (line: string) => void;
};

/** A running server. `url` is the base URL for the call functions and for
 *  any OpenAI client. */
export type LocalServer = ServeHandle;

/** Start a local model server, as `agency local serve --file` does, and
 *  resolve once every model that is not lazy has loaded. A lazy model loads
 *  on its first request. `config` is a serve config: its `models` are
 *  names or `ServedModel` entries. With no `port`, it listens on any free
 *  port. A model given as a relative path is taken from the working
 *  directory.
 *
 *  ```ts
 *  const server = await serve({ models: ["z-image-turbo", "wd14-tagger"] });
 *  const made = await generateImage({ baseUrl: server.url, model: "z-image-turbo", prompt });
 *  await server.close();
 *  ``` */
export function serve(config: ServeConfigInput, options: ServeOptions = {}): Promise<LocalServer> {
  return serveWithDeps(config, options, loggedDeps(options.log ?? (() => {})));
}

/** `serve` with what the server touches outside itself replaced, for
 *  tests. Not exported from `agency-lang/local`. */
export async function serveWithDeps(
  config: ServeConfigInput,
  options: ServeOptions,
  deps: ServeDeps,
): Promise<LocalServer> {
  const parsed = parseServeConfig(config, process.cwd());
  const settings = {
    port: parsed.port ?? 0,
    maxTokens: parsed.maxTokens,
    maxContext: parsed.maxContext,
    logPrompts: parsed.logPrompts,
    python: options.python,
  };
  return serveTargets(parsed.models, settings, deps);
}
