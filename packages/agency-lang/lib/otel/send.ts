// Sends OTLP requests over HTTP, in protobuf. One request, one answer:
// waiting and retrying are the caller's, so the CLI and a long-running
// host can each choose how. See docs/dev/hosting/otel-export.md.
import { redactValues } from "@/cli/statelog/redact.js";
import { leafCancel } from "@/stdlib/abortable.js";

import { encodeOtlpProtobuf, encodeSpan, rejectedSpansOf } from "./protobuf.js";
import type { OtlpRequest, OtlpResourceSpans, OtlpSpan } from "./otlpTypes.js";

/** Where traces go: a full URL, path included, and the headers to send. */
export type OtlpDestination = {
  endpoint: string;
  headers: Record<string, string>;
};

export type SendOutcome =
  /** A 2xx. `rejectedSpans` is what the backend said it refused. */
  | { kind: "sent"; rejectedSpans: number }
  /** A 408, a 429, a 5xx, a timeout or a network failure: try again later. */
  | { kind: "retry"; afterMs: number; reason: string }
  /** Another 4xx (400, 413, 422…): the backend can't take this request,
   *  but may take the next. Sending it again will not help. */
  | { kind: "rejected"; status: number; reason: string }
  /** A 401, 403 or 404, or an answer that is no HTTP error: the key or the
   *  endpoint is wrong, and every request will get the same. */
  | { kind: "refused"; status: number; reason: string };

/** The statuses that say the key or the endpoint is wrong. */
const REFUSED_STATUSES = [401, 403, 404];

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

/** Every header value, and the token after a scheme in one such as
 *  `Bearer <key>`: a backend's answer can echo the key alone. */
function secretsOf(headers: Record<string, string>): string[] {
  return Object.values(headers).flatMap((value) => {
    const space = value.indexOf(" ");
    return space > 0 ? [value, value.slice(space + 1).trim()] : [value];
  });
}

/** Why `endpoint` can't be sent to, or null when it is an http or https
 *  URL. A URL that fails here would fail on every try. */
export function endpointProblem(endpoint: string): string | null {
  let protocol: string;
  try {
    protocol = new URL(endpoint).protocol;
  } catch {
    return `The endpoint is not a URL: "${endpoint}". Give the full URL, such as https://host/v1/traces.`;
  }
  return protocol === "http:" || protocol === "https:"
    ? null
    : `The endpoint must be an http or https URL, not "${endpoint}".`;
}

/**
 * Sends one request. No reason ever holds a header's value, nor the key in
 * one. It never throws, except with an `AgencyCancelledError` when the
 * caller's `signal` fires: a cancel ends the export, it is not a reason to
 * try again. `fetchFn` is the host's network when Agency code sends.
 */
export async function sendOtlp(args: {
  destination: OtlpDestination;
  request: OtlpRequest;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<SendOutcome> {
  const { destination } = args;
  const problem = endpointProblem(destination.endpoint);
  if (problem !== null) {
    return { kind: "refused", status: 0, reason: problem };
  }
  const secrets = secretsOf(destination.headers);
  const clean = (text: string): string => redactValues(text, secrets);
  const timeout = AbortSignal.timeout(args.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  let response: Response;
  try {
    response = await (args.fetchFn ?? fetch)(destination.endpoint, {
      method: "POST",
      headers: { ...destination.headers, "Content-Type": "application/x-protobuf" },
      body: encodeOtlpProtobuf(args.request),
      signal: args.signal === undefined ? timeout : AbortSignal.any([timeout, args.signal]),
    });
  } catch (error) {
    if (args.signal?.aborted) {
      throw leafCancel("sending traces cancelled", args.signal);
    }
    return { kind: "retry", afterMs: DEFAULT_RETRY_MS, reason: clean(errorMessage(error)) };
  }
  if (response.ok) {
    return { kind: "sent", rejectedSpans: await rejectedSpans(response) };
  }
  const { status } = response;
  const reason = clean(`HTTP ${status}: ${await bodyText(response)}`.trim());
  if (status === 408 || status === 429 || status >= 500) {
    return {
      kind: "retry",
      afterMs: retryAfterMs(response.headers.get("retry-after"), Date.now()),
      reason,
    };
  }
  if (status >= 400 && status < 500 && !REFUSED_STATUSES.includes(status)) {
    return { kind: "rejected", status, reason };
  }
  return { kind: "refused", status, reason };
}

function withSpans(owner: OtlpResourceSpans, spans: OtlpSpan[]): OtlpRequest {
  return {
    resourceSpans: [{ ...owner, scopeSpans: [{ ...owner.scopeSpans[0], spans }] }],
  };
}

/** The bytes of a varint holding `value`. */
function varintSize(value: number): number {
  let size = 1;
  for (let rest = value; rest >= 0x80; rest = Math.floor(rest / 0x80)) {
    size++;
  }
  return size;
}

/** What the length prefixes of the scope and the resource around the
 *  spans can grow by, at most, as spans are added. */
const ENVELOPE_GROWTH = 8;

/**
 * The request as parts whose protobuf encodings are each at most
 * `maxBytes`, every span in exactly one. A span bigger than the limit on
 * its own is a part by itself. Each part keeps its resource and scope.
 * Each span is encoded once: a part's size is its envelope's plus each
 * span's field.
 */
export function splitRequest(request: OtlpRequest, maxBytes: number): OtlpRequest[] {
  if (encodeOtlpProtobuf(request).length <= maxBytes) {
    return [request];
  }
  const parts: OtlpRequest[] = [];
  for (const resource of request.resourceSpans) {
    for (const scope of resource.scopeSpans) {
      const owner: OtlpResourceSpans = { ...resource, scopeSpans: [scope] };
      const envelope = encodeOtlpProtobuf(withSpans(owner, [])).length + ENVELOPE_GROWTH;
      let current: OtlpSpan[] = [];
      let size = envelope;
      for (const span of scope.spans) {
        const length = encodeSpan(span).length;
        const field = 1 + varintSize(length) + length;
        if (current.length > 0 && size + field > maxBytes) {
          parts.push(withSpans(owner, current));
          current = [];
          size = envelope;
        }
        current.push(span);
        size += field;
      }
      if (current.length > 0) {
        parts.push(withSpans(owner, current));
      }
    }
  }
  return parts;
}
