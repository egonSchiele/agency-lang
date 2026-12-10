// Sends OTLP requests over HTTP, in protobuf. One request, one answer:
// waiting and retrying are the caller's, so the CLI and a long-running
// host can each choose how. See docs/dev/hosting/otel-export.md.
import { redactValues } from "@/cli/statelog/redact.js";

import { encodeOtlpProtobuf, rejectedSpansOf } from "./protobuf.js";
import type { OtlpRequest, OtlpResourceSpans, OtlpSpan } from "./otlpTypes.js";

/** Where traces go: a full URL, path included, and the headers to send. */
export type OtlpDestination = {
  endpoint: string;
  headers: Record<string, string>;
};

export type SendOutcome =
  /** A 2xx. `rejectedSpans` is what the backend said it refused. */
  | { kind: "sent"; rejectedSpans: number }
  /** A 429, a 5xx, a timeout or a network failure: try again later. */
  | { kind: "retry"; afterMs: number; reason: string }
  /** Any other answer: trying again will not help. */
  | { kind: "refused"; status: number; reason: string };

const DEFAULT_TIMEOUT_MS = 15_000;
/** How long to wait before a retry when the backend does not say. */
export const DEFAULT_RETRY_MS = 30_000;
/** How much of an answer's body a reason quotes. */
const REASON_BODY_CHARS = 300;

function retryAfterMs(header: string | null, now: number): number {
  if (header === null) {
    return DEFAULT_RETRY_MS;
  }
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return seconds * 1000;
  }
  const date = Date.parse(header);
  return Number.isNaN(date) ? DEFAULT_RETRY_MS : Math.max(0, date - now);
}

async function bodyText(response: Response): Promise<string> {
  try {
    return (await response.text()).slice(0, REASON_BODY_CHARS);
  } catch {
    return "";
  }
}

async function rejectedSpans(response: Response): Promise<number> {
  try {
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.length === 0) {
      return 0;
    }
    if ((response.headers.get("content-type") ?? "").includes("json")) {
      const parsed = JSON.parse(new TextDecoder().decode(bytes));
      return Number(parsed?.partialSuccess?.rejectedSpans ?? 0);
    }
    return rejectedSpansOf(bytes);
  } catch {
    return 0;
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Sends one request. Never throws. No reason ever holds a header's value. */
export async function sendOtlp(args: {
  destination: OtlpDestination;
  request: OtlpRequest;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
}): Promise<SendOutcome> {
  const { destination } = args;
  const secrets = Object.values(destination.headers);
  const clean = (text: string): string => redactValues(text, secrets);
  let response: Response;
  try {
    response = await (args.fetchFn ?? fetch)(destination.endpoint, {
      method: "POST",
      headers: { ...destination.headers, "Content-Type": "application/x-protobuf" },
      body: encodeOtlpProtobuf(args.request),
      signal: AbortSignal.timeout(args.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    });
  } catch (error) {
    return { kind: "retry", afterMs: DEFAULT_RETRY_MS, reason: clean(errorMessage(error)) };
  }
  if (response.ok) {
    return { kind: "sent", rejectedSpans: await rejectedSpans(response) };
  }
  const reason = clean(`HTTP ${response.status}: ${await bodyText(response)}`.trim());
  if (response.status === 429 || response.status >= 500) {
    return {
      kind: "retry",
      afterMs: retryAfterMs(response.headers.get("retry-after"), Date.now()),
      reason,
    };
  }
  return { kind: "refused", status: response.status, reason };
}

function withSpans(resource: OtlpResourceSpans, spans: OtlpSpan[]): OtlpRequest {
  return {
    resourceSpans: [{ ...resource, scopeSpans: [{ ...resource.scopeSpans[0], spans }] }],
  };
}

/**
 * The request as parts whose protobuf encodings are each at most
 * `maxBytes`, every span in exactly one. A span bigger than the limit on
 * its own is a part by itself. Each part keeps its resource and scope.
 */
export function splitRequest(request: OtlpRequest, maxBytes: number): OtlpRequest[] {
  if (encodeOtlpProtobuf(request).length <= maxBytes) {
    return [request];
  }
  const parts: OtlpRequest[] = [];
  for (const resource of request.resourceSpans) {
    for (const scope of resource.scopeSpans) {
      const owner: OtlpResourceSpans = { ...resource, scopeSpans: [scope] };
      let current: OtlpSpan[] = [];
      for (const span of scope.spans) {
        const next = [...current, span];
        if (current.length > 0 && encodeOtlpProtobuf(withSpans(owner, next)).length > maxBytes) {
          parts.push(withSpans(owner, current));
          current = [span];
        } else {
          current = next;
        }
      }
      if (current.length > 0) {
        parts.push(withSpans(owner, current));
      }
    }
  }
  return parts;
}
