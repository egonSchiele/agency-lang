import { serveTargets, loggedDeps, type ServeDeps, type ServeHandle } from "../cli/localServe.js";
import type { ServedModel } from "./serveConfig.js";

export type { ServedModel } from "./serveConfig.js";

/** The settings of the server `serve` starts.
 *
 *  port    the port to listen on. Absent or 0: any free port
 *  python  the Python to run the model servers with. Absent: the one
 *          `agency local serve` would choose
 *  log     receives each line the command would print to the terminal,
 *          and each line the model processes write. Absent: discarded */
export type ServeOptions = {
  port?: number;
  python?: string;
  log?: (line: string) => void;
};

/** A running server. `url` is the base URL for the call functions and for
 *  any OpenAI client. */
export type LocalServer = ServeHandle;

/** Start a local model server, as `agency local serve` does, and resolve
 *  once every model that is not lazy has loaded. A lazy model loads on its
 *  first request. Each model is a name or a `ServedModel`.
 *
 *  ```ts
 *  const server = await serve(["z-image-turbo", "wd14-tagger"]);
 *  const made = await generateImage({ baseUrl: server.url, model: "z-image-turbo", prompt });
 *  await server.close();
 *  ``` */
export function serve(
  models: (string | ServedModel)[],
  options: ServeOptions = {},
): Promise<LocalServer> {
  return serveWithDeps(models, options, loggedDeps(options.log ?? (() => {})));
}

/** `serve` with what the server touches outside itself replaced, for
 *  tests. Not exported from `agency-lang/local`. */
export async function serveWithDeps(
  models: (string | ServedModel)[],
  options: ServeOptions,
  deps: ServeDeps,
): Promise<LocalServer> {
  const settings = { port: options.port, python: options.python };
  const entries = models.map((entry) => (typeof entry === "string" ? { model: entry } : entry));
  return serveTargets(entries, settings, deps);
}
