import type { ReadinessProbe } from "./llamaServer.js";
import type { ServeKind } from "./localServe.js";

/** How `agency local serve` waits for a model's process to have loaded its
 *  model. `waitUntilLoaded` in `localServe.ts` names the process for the
 *  error message and calls `waitForReadiness`. */

export type ReadinessOptions = {
  fetch?: typeof fetch;
  retryMs?: number;
  /** Resolves with what happened ("mlx_lm.server for X exited with 1") when
   *  the process exits. Readiness stops waiting and rejects. */
  gone?: Promise<string>;
  /** An embedding process cannot answer a chat completion, so it is probed
   *  with an embeddings request instead, and a speech process with GET
   *  /health. Default chat. */
  kind?: ServeKind;
  label?: string;
  /** The runtime's own probe, which outranks the kind's. Its
   *  `retryStatuses` mean "still loading" (llama-server's 503). */
  probe?: ReadinessProbe;
};

type Probe = { method: "GET" | "POST"; path: string; body?: string };

/** The one-request probe for each kind of process. The chat and embedding
 *  probes name the model the process was started with and ask for as little
 *  work as possible. The speech and image scripts generate once before they
 *  open their port, so an answer on /health already means they can
 *  generate; which family needs what stays in the Python rules modules. */
function readinessRequest(kind: ServeKind, upstreamModel: string): Probe {
  if (kind === "embedding") {
    return {
      method: "POST",
      path: "/v1/embeddings",
      body: JSON.stringify({ model: upstreamModel, input: "hi" }),
    };
  }
  if (kind === "speech" || kind === "image" || kind === "vision" || kind === "controlnet") {
    return { method: "GET", path: "/health" };
  }
  return {
    method: "POST",
    path: "/v1/chat/completions",
    body: JSON.stringify({
      model: upstreamModel,
      messages: [{ role: "user", content: "hi" }],
      max_tokens: 1,
    }),
  };
}

/** `mlx_lm.server` prints nothing when its model has loaded. The only
 *  readiness signal is a completion request that answers. Send a one-token
 *  one, naming the model the process was started with, and retry while the
 *  port is not open. A reply other than 2xx is a misconfigured server, and
 *  the wait fails with the status and body, under `label`. */
export async function waitForReadiness(
  port: number,
  upstreamModel: string,
  options: ReadinessOptions & { label: string },
): Promise<void> {
  const fetchFn = options.fetch ?? fetch;
  const retryMs = options.retryMs ?? 500;
  // Raced against every attempt, so a process that exits while a request is
  // still open (the server blocks while loading) ends the wait at once.
  const goneFails: Promise<never> =
    options.gone === undefined
      ? new Promise<never>(() => {})
      : options.gone.then((why) => Promise.reject(new Error(`${why} before it was ready.`)));
  goneFails.catch(() => {});
  const kind = options.kind ?? "chat";
  const probe = options.probe ?? readinessRequest(kind, upstreamModel);
  const stillLoading = options.probe?.retryStatuses ?? [];
  const attempt = async (): Promise<"ready" | "retry"> => {
    let res: Response;
    try {
      res = await fetchFn(`http://127.0.0.1:${port}${probe.path}`, {
        method: probe.method,
        headers: { "content-type": "application/json" },
        body: probe.body,
      });
    } catch {
      return "retry";
    }
    if (res.ok) {
      return "ready";
    }
    if (stillLoading.includes(res.status)) {
      await res.body?.cancel();
      return "retry";
    }
    const text = (await res.text()).slice(0, 500);
    throw new Error(`${options.label} answered ${res.status} to the readiness request: ${text}`);
  };
  for (;;) {
    const outcome = await Promise.race([attempt(), goneFails]);
    if (outcome === "ready") {
      return;
    }
    await Promise.race([new Promise((r) => setTimeout(r, retryMs)), goneFails]);
  }
}
