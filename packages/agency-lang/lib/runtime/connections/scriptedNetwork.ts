// A network for the agent client's tests: it answers each "METHOD path"
// from a table and records what it was sent.
import type { AgentClientDeps } from "./agentClient.js";
import { STREAM_CONTENT_TYPE } from "./messages.js";

/** A reply that is a stream of lines, as a call answers a caller that
 *  holds `parent`. Each chunk is sent as it is written here, so a test
 *  decides where a line is cut and what lies between two lines. */
export type ScriptedStream = {
  status: number;
  chunks: string[];
  /** When true the reply never ends by itself: after its chunks it waits,
   *  and fails when the request is aborted, as a dropped request does. */
  staysOpen?: boolean;
};

type FixedRoute =
  | { status: number; body: unknown }
  /** A reply whose body is bytes, as `GET /avatar` answers. */
  | { status: number; bytes: Uint8Array; type: string }
  | ScriptedStream
  | "unreachable"
  | "hangs";

/** A route's answer, or a function that picks one for each request: the
 *  second answer to a route can differ from the first. */
export type ScriptedRoute = FixedRoute | ((request: SeenRequest) => FixedRoute);

export type SeenRequest = {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
  /** What the request said to do with a redirect. */
  redirect: string | undefined;
  /** The request's own signal, so a test can tell it was dropped. */
  signal: AbortSignal | undefined;
};

export type ScriptedNetwork = { deps: AgentClientDeps; seen: SeenRequest[] };

/** The lines of a stream as one chunk each, the way a listener writes
 *  them: JSON and a newline. */
export function asLines(lines: unknown[]): string[] {
  return lines.map((line) => JSON.stringify(line) + "\n");
}

/** Never answers. Rejects when the request's signal aborts, as fetch does. */
function hang(signal: AbortSignal | null | undefined): Promise<Response> {
  return new Promise((_resolve, reject) => {
    signal?.addEventListener("abort", () => reject(signal.reason));
  });
}

function streamed(route: ScriptedStream, signal: AbortSignal | null | undefined): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      route.chunks.forEach((chunk) => controller.enqueue(encoder.encode(chunk)));
      if (!route.staysOpen) {
        controller.close();
        return;
      }
      signal?.addEventListener("abort", () => controller.error(signal.reason));
    },
  });
  return new Response(body, {
    status: route.status,
    headers: { "Content-Type": STREAM_CONTENT_TYPE },
  });
}

function answered(route: FixedRoute | undefined, signal: AbortSignal | null | undefined) {
  if (route === "hangs") {
    return hang(signal);
  }
  if (route === undefined || route === "unreachable") {
    throw new TypeError("fetch failed");
  }
  if ("chunks" in route) {
    return streamed(route, signal);
  }
  if ("bytes" in route) {
    return new Response(new Uint8Array(route.bytes), {
      status: route.status,
      headers: { "Content-Type": route.type },
    });
  }
  // A 204 has no body, and `Response` refuses one that is given any.
  const text = route.status === 204 ? null : JSON.stringify(route.body);
  return new Response(text, { status: route.status });
}

export function scripted(routes: Record<string, ScriptedRoute>): ScriptedNetwork {
  const seen: SeenRequest[] = [];
  const deps: AgentClientDeps = {
    signal: new AbortController().signal,
    fetch: async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const request: SeenRequest = {
        url,
        method,
        headers: (init?.headers ?? {}) as Record<string, string>,
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
        redirect: init?.redirect,
        signal: init?.signal ?? undefined,
      };
      seen.push(request);
      const route = routes[`${method} ${new URL(url).pathname}`];
      return answered(typeof route === "function" ? route(request) : route, init?.signal);
    },
  };
  return { deps, seen };
}
