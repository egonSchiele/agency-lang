// OTLP ids made from statelog ids by hashing, so the same span always gets
// the same id and sending a turn twice cannot make two different spans.
import { sha256Text } from "@/utils/hash.js";

/** A stored line's id: the start of its hash, as `agency-lang/logs` gives
 *  row ids. It is the same in every read that holds the line. */
export function rowIdOf(line: string): string {
  return sha256Text(line).slice(0, 32);
}

/** The OTLP trace id of one turn of a statelog trace: 16 bytes, as hex. */
export function otlpTraceId(statelogTraceId: string, segmentKey: string): string {
  return sha256Text(`${statelogTraceId}:${segmentKey}`).slice(0, 32);
}

/** The OTLP span id of something in a statelog trace: 8 bytes, as hex. */
export function otlpSpanId(statelogTraceId: string, key: string): string {
  return sha256Text(`${statelogTraceId}:${key}`).slice(0, 16);
}
