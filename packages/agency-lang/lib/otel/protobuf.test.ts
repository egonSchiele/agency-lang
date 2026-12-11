import * as path from "path";
import protobuf from "protobufjs";
import { describe, expect, it } from "vitest";

import { encodeOtlpProtobuf } from "./protobuf.js";
import { otlpSegments } from "./segments.js";
import type { OtlpRequest } from "./otlpTypes.js";
import { subAgentEvents, traceOf, twoTurnEvents } from "./testFixtures.js";

// The OTLP .proto files, from open-telemetry/opentelemetry-proto v1.5.0.
const PROTO_DIR = path.join(import.meta.dirname, "fixtures", "proto");

function loadRequestType(): protobuf.Type {
  const root = new protobuf.Root();
  root.resolvePath = (_origin, target) => path.join(PROTO_DIR, target);
  root.loadSync("opentelemetry/proto/collector/trace/v1/trace_service.proto");
  return root.lookupType("opentelemetry.proto.collector.trace.v1.ExportTraceServiceRequest");
}

function base64ToHex(value: string): string {
  return Buffer.from(value, "base64").toString("hex");
}

/** The decoded request in the OTLP/JSON shape: ids as hex, 64-bit
 *  integers as strings, enums as numbers, and proto3's left-out defaults
 *  put back where the JSON request has them. */
function decodedAsJson(bytes: Uint8Array): unknown {
  const type = loadRequestType();
  const object = type.toObject(type.decode(bytes), {
    longs: String,
    enums: Number,
    bytes: String,
    arrays: true,
  });
  return JSON.parse(JSON.stringify(object), (key, value) => {
    if (key === "traceId" || key === "spanId" || key === "parentSpanId") {
      return base64ToHex(value);
    }
    if (key === "status" && value.code === undefined) {
      return { code: 0, ...value };
    }
    // Repeated fields the export never writes, which `arrays: true` fills.
    if (key === "links" && value.length === 0) {
      return undefined;
    }
    if (key === "scope" && value.attributes?.length === 0) {
      const { attributes: _empty, ...scope } = value;
      return scope;
    }
    return value;
  });
}

async function requests(): Promise<OtlpRequest[]> {
  const options = { content: "full" as const, serviceName: "test" };
  const segments = [
    ...otlpSegments(await traceOf(twoTurnEvents()), options),
    ...otlpSegments(await traceOf(subAgentEvents()), options),
  ];
  return segments.map((segment) => segment.request);
}

describe("encodeOtlpProtobuf", () => {
  it("encodes every field the JSON request has", async () => {
    for (const request of await requests()) {
      expect(decodedAsJson(encodeOtlpProtobuf(request))).toEqual(request);
    }
  });

  it("encodes every kind of attribute value", () => {
    const request: OtlpRequest = {
      resourceSpans: [
        {
          resource: {
            attributes: [
              { key: "s", value: { stringValue: "é ✓" } },
              { key: "b", value: { boolValue: false } },
              { key: "i", value: { intValue: "-42" } },
              { key: "big", value: { intValue: "9007199254740993" } },
              { key: "d", value: { doubleValue: 0.25 } },
              {
                key: "a",
                value: { arrayValue: { values: [{ stringValue: "x" }, { stringValue: "y" }] } },
              },
            ],
          },
          scopeSpans: [],
        },
      ],
    };
    expect(decodedAsJson(encodeOtlpProtobuf(request))).toEqual(request);
  });
});
