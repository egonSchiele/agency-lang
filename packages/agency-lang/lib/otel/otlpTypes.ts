// The OTLP trace request, in its JSON shape: only the fields the export
// writes. `protobuf.ts` encodes the same object. Field names, the integer
// enums and 64-bit integers as decimal strings follow the OTLP/JSON
// mapping (opentelemetry-proto, docs/specification.md).

export type OtlpAnyValue =
  | { stringValue: string }
  | { boolValue: boolean }
  /** A 64-bit integer, as a decimal string. */
  | { intValue: string }
  | { doubleValue: number }
  | { arrayValue: { values: OtlpAnyValue[] } };

export type OtlpKeyValue = { key: string; value: OtlpAnyValue };

export type OtlpEvent = { timeUnixNano: string; name: string; attributes: OtlpKeyValue[] };

/** 0 unset, 1 ok, 2 error. */
export type OtlpStatus = { code: 0 | 1 | 2; message?: string };

/** 1 internal, 3 client. */
export type OtlpSpanKind = 1 | 3;

export type OtlpSpan = {
  /** 32 lowercase hex characters. */
  traceId: string;
  /** 16 lowercase hex characters. */
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: OtlpSpanKind;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes: OtlpKeyValue[];
  events: OtlpEvent[];
  status: OtlpStatus;
};

export type OtlpScopeSpans = { scope: { name: string; version?: string }; spans: OtlpSpan[] };

export type OtlpResourceSpans = {
  resource: { attributes: OtlpKeyValue[] };
  scopeSpans: OtlpScopeSpans[];
};

/** An `ExportTraceServiceRequest`. */
export type OtlpRequest = { resourceSpans: OtlpResourceSpans[] };
