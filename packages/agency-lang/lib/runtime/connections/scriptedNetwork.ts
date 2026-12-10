// A network for the agent client's tests: it answers each "METHOD path"
// from a table and records what it was sent.
import type { AgentClientDeps } from "./agentClient.js";

export type ScriptedRoute =
  | { status: number; body: unknown }
  /** A reply whose body is bytes, as `GET /avatar` answers. */
  | { status: number; bytes: Uint8Array; type: string }
  | "unreachable"
  | "hangs";
export type SeenRequest = {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
  /** What the request said to do with a redirect. */
  redirect: string | undefined;
};

export type ScriptedNetwork = { deps: AgentClientDeps; seen: SeenRequest[] };

/** Never answers. Rejects when the request's signal aborts, as fetch does. */
function hang(signal: AbortSignal | null | undefined): Promise<Response> {
  return new Promise((_resolve, reject) => {
    signal?.addEventListener("abort", () => reject(signal.reason));
  });
}

export function scripted(routes: Record<string, ScriptedRoute>): ScriptedNetwork {
  const seen: SeenRequest[] = [];
  const deps: AgentClientDeps = {
    signal: new AbortController().signal,
    fetch: async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      seen.push({
        url,
        method,
        headers: (init?.headers ?? {}) as Record<string, string>,
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
        redirect: init?.redirect,
      });
      const route = routes[`${method} ${new URL(url).pathname}`];
      if (route === "hangs") {
        return hang(init?.signal);
      }
      if (route === undefined || route === "unreachable") {
        throw new TypeError("fetch failed");
      }
      if ("bytes" in route) {
        return new Response(new Uint8Array(route.bytes), {
          status: route.status,
          headers: { "Content-Type": route.type },
        });
      }
      return new Response(JSON.stringify(route.body), { status: route.status });
    },
  };
  return { deps, seen };
}
