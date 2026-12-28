import { DEFAULT_MAX_VALUE_CHARS } from "../runtime/trimStatelogEvent.js";

/**
 * How large one recorded eval value may be, and how a longer one is cut.
 * The size is the value's bytes as JSON, so quotes, newlines, and non-English
 * letters count for more than one.
 */
const DEFAULT_EVAL_MAX_VALUE_BYTES = 100_000;

export const EVAL_MAX_VALUE_BYTES = parseEvalMaxValueBytes();

/** The largest text that reaches a grader whole when it goes through a
 *  statelog. The log caps a value in characters, and a text never has more
 *  characters than it has bytes of JSON. */
export const LOGGED_VALUE_MAX_BYTES = Math.min(EVAL_MAX_VALUE_BYTES, DEFAULT_MAX_VALUE_CHARS);

function parseEvalMaxValueBytes(): number {
  const parsed = Number(process.env.STATELOG_EVAL_MAX_VALUE_BYTES);
  if (Number.isFinite(parsed) && parsed > 0) {
    return parsed;
  }
  return DEFAULT_EVAL_MAX_VALUE_BYTES;
}

export function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

/** The longest start of `source` that fits in `maxBytes` with `suffix`. */
export function keepStart(source: string, suffix: string, maxBytes: number): string {
  const chars = Array.from(source);
  return longestFitting(chars.length, (count) => chars.slice(0, count).join("") + suffix, maxBytes);
}

/** The longest end of `source` that fits in `maxBytes`, after a note saying
 *  how many bytes are missing. `alreadyDropped` counts what the caller
 *  dropped before this. A source that fits is returned as it is. */
export function keepEnd(source: string, maxBytes: number, alreadyDropped = 0): string {
  if (alreadyDropped === 0 && jsonBytes(source) <= maxBytes) {
    return source;
  }
  const chars = Array.from(source);
  const total = alreadyDropped + Buffer.byteLength(source, "utf8");
  return longestFitting(
    chars.length,
    (count) => {
      const kept = chars.slice(chars.length - count).join("");
      const dropped = total - Buffer.byteLength(kept, "utf8");
      return `[${dropped} bytes of earlier output dropped]…${kept}`;
    },
    maxBytes,
  );
}

/** The candidate built from the most characters that still fits. Always at
 *  least the candidate built from none. */
function longestFitting(
  length: number,
  candidateOf: (count: number) => string,
  maxBytes: number,
): string {
  let low = 0;
  let high = length;
  let best = candidateOf(0);
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const candidate = candidateOf(middle);
    if (jsonBytes(candidate) <= maxBytes) {
      best = candidate;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return best;
}
