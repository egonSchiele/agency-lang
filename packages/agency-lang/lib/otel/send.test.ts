import { describe, expect, it } from "vitest";

import { AgencyCancelledError } from "@/runtime/errors.js";

import { encodeOtlpProtobuf } from "./protobuf.js";
import { otlpSegments } from "./segments.js";
import { sendOtlp, splitRequest, type OtlpDestination } from "./send.js";
import type { OtlpRequest, OtlpSpan } from "./otlpTypes.js";
import { traceOf, twoTurnEvents } from "./testFixtures.js";

const KEY = "sk-secret-key-123";
const destination: OtlpDestination = {
  endpoint: "https://ingest.example.com/v1/traces",
  headers: { Authorization: `Bearer ${KEY}`, "x-project": "demo" },
};

type Sent = { url: string; init: RequestInit };

function fakeFetch(response: () => Response): { fetchFn: typeof fetch; sent: Sent[] } {
  const sent: Sent[] = [];
  const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
    sent.push({ url: String(url), init: init ?? {} });
    return response();
  }) as typeof fetch;
  return { fetchFn, sent };
}

async function aRequest(): Promise<OtlpRequest> {
  const [segment] = otlpSegments(await traceOf(twoTurnEvents()), {
    content: "full",
    serviceName: "test",
  });
  return segment.request;
}

/** An `ExportTraceServiceResponse` with `partial_success.rejected_spans`. */
function rejectedSpansBody(count: number): Uint8Array<ArrayBuffer> {
  return new Uint8Array([0x0a, 0x02, 0x08, count]);
}

describe("sendOtlp", () => {
  it("posts the protobuf encoding with every destination header", async () => {
    const request = await aRequest();
    const { fetchFn, sent } = fakeFetch(() => new Response(null, { status: 200 }));
    const outcome = await sendOtlp({ destination, request, fetchFn });
    expect(outcome).toEqual({ kind: "sent", rejectedSpans: 0 });
    expect(sent).toHaveLength(1);
    expect(sent[0].url).toBe(destination.endpoint);
    expect(sent[0].init.method).toBe("POST");
    const headers = new Headers(sent[0].init.headers);
    expect(headers.get("content-type")).toBe("application/x-protobuf");
    expect(headers.get("authorization")).toBe(`Bearer ${KEY}`);
    expect(headers.get("x-project")).toBe("demo");
    expect(new Uint8Array(sent[0].init.body as Uint8Array)).toEqual(encodeOtlpProtobuf(request));
  });

  it("reads the rejected spans a protobuf answer reports", async () => {
    const { fetchFn } = fakeFetch(
      () =>
        new Response(rejectedSpansBody(3), {
          status: 200,
          headers: { "content-type": "application/x-protobuf" },
        }),
    );
    expect(await sendOtlp({ destination, request: await aRequest(), fetchFn })).toEqual({
      kind: "sent",
      rejectedSpans: 3,
    });
  });

  it("retries a 429 after its Retry-After", async () => {
    const { fetchFn } = fakeFetch(
      () => new Response("slow down", { status: 429, headers: { "retry-after": "7" } }),
    );
    expect(await sendOtlp({ destination, request: await aRequest(), fetchFn })).toMatchObject({
      kind: "retry",
      afterMs: 7000,
    });
  });

  it("retries a 5xx after 30 seconds when it gives no time", async () => {
    const { fetchFn } = fakeFetch(() => new Response("down", { status: 503 }));
    expect(await sendOtlp({ destination, request: await aRequest(), fetchFn })).toMatchObject({
      kind: "retry",
      afterMs: 30_000,
    });
  });

  it("retries when the request itself fails", async () => {
    const fetchFn = (async () => {
      throw new Error("ECONNREFUSED");
    }) as typeof fetch;
    expect(await sendOtlp({ destination, request: await aRequest(), fetchFn })).toMatchObject({
      kind: "retry",
      afterMs: 30_000,
    });
  });

  it("is refused by a 401, and never repeats the key", async () => {
    const { fetchFn } = fakeFetch(() => new Response(`bad key Bearer ${KEY}`, { status: 401 }));
    const outcome = await sendOtlp({ destination, request: await aRequest(), fetchFn });
    expect(outcome).toMatchObject({ kind: "refused", status: 401 });
    expect(JSON.stringify(outcome)).not.toContain(KEY);
  });

  it("never repeats the bare key an answer echoes without its scheme", async () => {
    const { fetchFn } = fakeFetch(() => new Response(`invalid API key: ${KEY}`, { status: 401 }));
    const outcome = await sendOtlp({ destination, request: await aRequest(), fetchFn });
    expect(JSON.stringify(outcome)).not.toContain(KEY);
  });

  it("stops only for a wrong key or endpoint, skips a request it can't take, and waits on a timeout", async () => {
    const request = await aRequest();
    const outcomeFor = async (status: number): Promise<string> => {
      const { fetchFn } = fakeFetch(() => new Response("no", { status }));
      return (await sendOtlp({ destination, request, fetchFn })).kind;
    };
    for (const status of [401, 403, 404]) {
      expect(await outcomeFor(status)).toBe("refused");
    }
    for (const status of [400, 413, 422]) {
      expect(await outcomeFor(status)).toBe("rejected");
    }
    expect(await outcomeFor(408)).toBe("retry");
  });

  it("refuses an endpoint that is not an http or https URL, without trying it", async () => {
    const request = await aRequest();
    for (const endpoint of ["not a url", "ftp://x/y", "localhost:4318/v1/traces"]) {
      const { fetchFn, sent } = fakeFetch(() => new Response(null, { status: 200 }));
      const outcome = await sendOtlp({ destination: { endpoint, headers: {} }, request, fetchFn });
      expect(outcome).toMatchObject({ kind: "refused" });
      expect(outcome.kind === "refused" && outcome.reason).toContain(endpoint);
      expect(sent).toHaveLength(0);
    }
  });

  it("ends at once with a cancellation when the caller's signal fires", async () => {
    const controller = new AbortController();
    const fetchFn = ((_url: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      })) as typeof fetch;
    const sending = sendOtlp({
      destination,
      request: await aRequest(),
      fetchFn,
      signal: controller.signal,
    });
    controller.abort();
    await expect(sending).rejects.toBeInstanceOf(AgencyCancelledError);
  });
});

describe("splitRequest", () => {
  it("splits a turn of thousands of spans in well under a second", () => {
    const text = "x".repeat(2000);
    const spans: OtlpSpan[] = Array.from({ length: 3000 }, (_, index) => ({
      traceId: "0".repeat(32),
      spanId: index.toString(16).padStart(16, "0"),
      name: "chat m",
      kind: 3,
      startTimeUnixNano: "1",
      endTimeUnixNano: "2",
      attributes: [{ key: "gen_ai.input.messages", value: { stringValue: text } }],
      events: [],
      status: { code: 0 },
    }));
    const request: OtlpRequest = {
      resourceSpans: [
        { resource: { attributes: [] }, scopeSpans: [{ scope: { name: "s" }, spans }] },
      ],
    };
    const started = performance.now();
    const parts = splitRequest(request, 1024 * 1024);
    expect(performance.now() - started).toBeLessThan(1000);
    for (const part of parts) {
      expect(encodeOtlpProtobuf(part).length).toBeLessThanOrEqual(1024 * 1024);
    }
    const counted = parts.map((part) => part.resourceSpans[0].scopeSpans[0].spans.length);
    expect(counted.reduce((total, count) => total + count, 0)).toBe(3000);
  });

  function spansOf(requests: OtlpRequest[]): OtlpSpan[] {
    return requests.flatMap((request) =>
      request.resourceSpans.flatMap((resource) =>
        resource.scopeSpans.flatMap((scope) => scope.spans),
      ),
    );
  }

  it("keeps a small request whole", async () => {
    const request = await aRequest();
    expect(splitRequest(request, 1024 * 1024)).toEqual([request]);
  });

  it("splits a big one into parts under the limit, holding every span once", async () => {
    const request = await aRequest();
    const largestSpan = Math.max(
      ...spansOf([request]).map(
        (span) =>
          encodeOtlpProtobuf({
            resourceSpans: [
              {
                ...request.resourceSpans[0],
                scopeSpans: [{ ...request.resourceSpans[0].scopeSpans[0], spans: [span] }],
              },
            ],
          }).length,
      ),
    );
    const limit = largestSpan + 10;
    const parts = splitRequest(request, limit);
    expect(parts.length).toBeGreaterThan(1);
    for (const part of parts) {
      expect(encodeOtlpProtobuf(part).length).toBeLessThanOrEqual(limit);
    }
    expect(
      spansOf(parts)
        .map((span) => span.spanId)
        .sort(),
    ).toEqual(
      spansOf([request])
        .map((span) => span.spanId)
        .sort(),
    );
  });
});
