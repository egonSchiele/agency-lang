// The OTLP trace request in protobuf, for the fields `otlpTypes.ts`
// declares. Field numbers are from opentelemetry-proto's
// collector/trace/v1/trace_service.proto, trace/v1/trace.proto,
// resource/v1/resource.proto and common/v1/common.proto. A test decodes
// the output with those files (lib/otel/fixtures/proto).
import type {
  OtlpAnyValue,
  OtlpEvent,
  OtlpKeyValue,
  OtlpRequest,
  OtlpResourceSpans,
  OtlpScopeSpans,
  OtlpSpan,
  OtlpStatus,
} from "./otlpTypes.js";

const VARINT = 0;
const FIXED64 = 1;
const LENGTH_DELIMITED = 2;
const UINT64_MASK = (1n << 64n) - 1n;

const textEncoder = new TextEncoder();

/** Collects one message's bytes. */
class Writer {
  private readonly parts: Uint8Array[] = [];
  private size = 0;

  private push(bytes: Uint8Array): void {
    this.parts.push(bytes);
    this.size += bytes.length;
  }

  private tag(field: number, wireType: number): void {
    this.varint(BigInt((field << 3) | wireType));
  }

  private varint(value: bigint): void {
    const bytes: number[] = [];
    let rest = value & UINT64_MASK;
    while (rest >= 0x80n) {
      bytes.push(Number((rest & 0x7fn) | 0x80n));
      rest >>= 7n;
    }
    bytes.push(Number(rest));
    this.push(Uint8Array.from(bytes));
  }

  uint(field: number, value: number | bigint): this {
    this.tag(field, VARINT);
    this.varint(BigInt(value));
    return this;
  }

  bool(field: number, value: boolean): this {
    return this.uint(field, value ? 1 : 0);
  }

  fixed64(field: number, value: bigint): this {
    this.tag(field, FIXED64);
    const bytes = new Uint8Array(8);
    new DataView(bytes.buffer).setBigUint64(0, value & UINT64_MASK, true);
    this.push(bytes);
    return this;
  }

  double(field: number, value: number): this {
    this.tag(field, FIXED64);
    const bytes = new Uint8Array(8);
    new DataView(bytes.buffer).setFloat64(0, value, true);
    this.push(bytes);
    return this;
  }

  bytes(field: number, value: Uint8Array): this {
    this.tag(field, LENGTH_DELIMITED);
    this.varint(BigInt(value.length));
    this.push(value);
    return this;
  }

  string(field: number, value: string): this {
    return this.bytes(field, textEncoder.encode(value));
  }

  /** A string field left out when empty, as proto3 does. */
  optionalString(field: number, value: string | undefined): this {
    return value === undefined || value === "" ? this : this.string(field, value);
  }

  message(field: number, value: Uint8Array): this {
    return this.bytes(field, value);
  }

  finish(): Uint8Array<ArrayBuffer> {
    const out = new Uint8Array(this.size);
    let offset = 0;
    for (const part of this.parts) {
      out.set(part, offset);
      offset += part.length;
    }
    return out;
  }
}

function hexBytes(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let index = 0; index < bytes.length; index++) {
    bytes[index] = parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes;
}

function anyValue(value: OtlpAnyValue): Uint8Array {
  const writer = new Writer();
  if ("stringValue" in value) {
    writer.string(1, value.stringValue);
  } else if ("boolValue" in value) {
    writer.bool(2, value.boolValue);
  } else if ("intValue" in value) {
    writer.uint(3, BigInt(value.intValue));
  } else if ("doubleValue" in value) {
    writer.double(4, value.doubleValue);
  } else {
    const array = new Writer();
    for (const item of value.arrayValue.values) {
      array.message(1, anyValue(item));
    }
    writer.message(5, array.finish());
  }
  return writer.finish();
}

function keyValue(item: OtlpKeyValue): Uint8Array {
  return new Writer().string(1, item.key).message(2, anyValue(item.value)).finish();
}

function attributes(writer: Writer, field: number, items: readonly OtlpKeyValue[]): void {
  for (const item of items) {
    writer.message(field, keyValue(item));
  }
}

function spanEvent(event: OtlpEvent): Uint8Array {
  const writer = new Writer().fixed64(1, BigInt(event.timeUnixNano)).optionalString(2, event.name);
  attributes(writer, 3, event.attributes);
  return writer.finish();
}

function status(value: OtlpStatus): Uint8Array {
  const writer = new Writer().optionalString(2, value.message);
  if (value.code !== 0) {
    writer.uint(3, value.code);
  }
  return writer.finish();
}

/** One span's message bytes, without its field tag and length: what
 *  `splitRequest` measures each span by. */
export function encodeSpan(value: OtlpSpan): Uint8Array {
  return span(value);
}

function span(value: OtlpSpan): Uint8Array {
  const writer = new Writer().bytes(1, hexBytes(value.traceId)).bytes(2, hexBytes(value.spanId));
  if (value.parentSpanId !== undefined) {
    writer.bytes(4, hexBytes(value.parentSpanId));
  }
  writer
    .optionalString(5, value.name)
    .uint(6, value.kind)
    .fixed64(7, BigInt(value.startTimeUnixNano))
    .fixed64(8, BigInt(value.endTimeUnixNano));
  attributes(writer, 9, value.attributes);
  for (const event of value.events) {
    writer.message(11, spanEvent(event));
  }
  writer.message(15, status(value.status));
  return writer.finish();
}

function scopeSpans(value: OtlpScopeSpans): Uint8Array {
  const scope = new Writer()
    .optionalString(1, value.scope.name)
    .optionalString(2, value.scope.version)
    .finish();
  const writer = new Writer().message(1, scope);
  for (const item of value.spans) {
    writer.message(2, span(item));
  }
  return writer.finish();
}

function resourceSpans(value: OtlpResourceSpans): Uint8Array {
  const resource = new Writer();
  attributes(resource, 1, value.resource.attributes);
  const writer = new Writer().message(1, resource.finish());
  for (const item of value.scopeSpans) {
    writer.message(2, scopeSpans(item));
  }
  return writer.finish();
}

/** The request as an `ExportTraceServiceRequest`'s bytes. */
export function encodeOtlpProtobuf(request: OtlpRequest): Uint8Array<ArrayBuffer> {
  const writer = new Writer();
  for (const item of request.resourceSpans) {
    writer.message(1, resourceSpans(item));
  }
  return writer.finish();
}

/** `partial_success.rejected_spans` of an `ExportTraceServiceResponse`,
 *  or 0. Reads only that field and skips the rest. */
export function rejectedSpansOf(bytes: Uint8Array): number {
  const partial = fieldBytes(bytes, 1);
  if (partial === undefined) {
    return 0;
  }
  return Number(fieldVarint(partial, 1) ?? 0n);
}

type Field = { field: number; wireType: number; start: number; end: number };

/** The fields of one message, without their contents decoded. */
function fieldsOf(bytes: Uint8Array): Field[] {
  const fields: Field[] = [];
  let offset = 0;
  while (offset < bytes.length) {
    const [key, afterKey] = readVarint(bytes, offset);
    const field = Number(key >> 3n);
    const wireType = Number(key & 7n);
    let start = afterKey;
    let end: number;
    if (wireType === VARINT) {
      end = readVarint(bytes, start)[1];
    } else if (wireType === FIXED64) {
      end = start + 8;
    } else if (wireType === LENGTH_DELIMITED) {
      const [length, afterLength] = readVarint(bytes, start);
      start = afterLength;
      end = start + Number(length);
    } else if (wireType === 5) {
      end = start + 4;
    } else {
      break;
    }
    fields.push({ field, wireType, start, end });
    offset = end;
  }
  return fields;
}

function readVarint(bytes: Uint8Array, offset: number): [bigint, number] {
  let value = 0n;
  let shift = 0n;
  let index = offset;
  while (index < bytes.length) {
    const byte = bytes[index++];
    value |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) {
      break;
    }
    shift += 7n;
  }
  return [value, index];
}

function fieldBytes(bytes: Uint8Array, field: number): Uint8Array | undefined {
  const found = fieldsOf(bytes).find(
    (item) => item.field === field && item.wireType === LENGTH_DELIMITED,
  );
  return found === undefined ? undefined : bytes.subarray(found.start, found.end);
}

function fieldVarint(bytes: Uint8Array, field: number): bigint | undefined {
  const found = fieldsOf(bytes).find((item) => item.field === field && item.wireType === VARINT);
  return found === undefined ? undefined : readVarint(bytes, found.start)[0];
}
