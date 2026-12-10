// Reads a reply that is a stream of lines: the reply to a call over a
// connection that holds the `parent` scope. The other agent wrote every
// byte, so nothing here trusts a line's length or its shape. See "A
// caller as the parent" in docs/dev/hosting/agent-connections.md.
import { streamLineSchema, type StreamLine } from "./messages.js";

const NEWLINE = 0x0a;

/** Thrown by `textLines` when a line is longer than it may be. */
export class LineTooLong extends Error {}

function joined(parts: Uint8Array[], size: number): Uint8Array {
  const whole = new Uint8Array(size);
  let at = 0;
  for (const part of parts) {
    whole.set(part, at);
    at += part.length;
  }
  return whole;
}

/**
 * The lines of `body`, as text, one at a time as they arrive. It holds at
 * most `maxBytes` of a line that has not ended, and throws `LineTooLong`
 * past that, so a sender that never writes a newline cannot fill memory.
 * Text after the last newline is a line too.
 */
export async function* textLines(
  body: ReadableStream<Uint8Array>,
  maxBytes: number,
): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let parts: Uint8Array[] = [];
  let size = 0;
  const keep = (bytes: Uint8Array) => {
    parts.push(bytes);
    size += bytes.length;
    if (size > maxBytes) {
      throw new LineTooLong();
    }
  };
  const take = (): string => {
    const text = decoder.decode(joined(parts, size));
    parts = [];
    size = 0;
    return text;
  };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      let from = 0;
      for (let at = value.indexOf(NEWLINE); at !== -1; at = value.indexOf(NEWLINE, from)) {
        keep(value.subarray(from, at));
        yield take();
        from = at + 1;
      }
      keep(value.subarray(from));
    }
    if (size > 0) {
      yield take();
    }
  } finally {
    // The reader is done with the body however it stopped. A body that
    // already failed refuses the cancel, and that is not a second failure.
    await reader.cancel().catch(() => {});
  }
}

/** What one line of a stream is, to the code that reads it. */
export type LineRead =
  | { kind: "line"; line: StreamLine }
  /** Nothing to act on: white space that keeps the reply alive, or an
   *  event this version cannot read. The call carries on. */
  | { kind: "skip" }
  /** An `interrupt` line whose body cannot be read. The other run waits
   *  for an answer to it, so it is sent a rejection. */
  | { kind: "unreadableInterrupt"; interruptId: string }
  /** A line the call cannot carry on without: an interrupt with no id to
   *  answer, or a last line this version cannot read. */
  | { kind: "unreadable"; what: "interrupt" | "reply" };

const ENDS_THE_REPLY = ["result", "interrupted"];

export function readLine(text: string): LineRead {
  if (text.trim() === "") {
    return { kind: "skip" };
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    // Not JSON, so nothing says what kind of line it was. Skipped.
    return { kind: "skip" };
  }
  const line = streamLineSchema.safeParse(value);
  if (line.success) {
    return { kind: "line", line: line.data };
  }
  const { type, interruptId } = (value ?? {}) as { type?: unknown; interruptId?: unknown };
  if (type === "interrupt") {
    return typeof interruptId === "string"
      ? { kind: "unreadableInterrupt", interruptId }
      : { kind: "unreadable", what: "interrupt" };
  }
  if (typeof type === "string" && ENDS_THE_REPLY.includes(type)) {
    return { kind: "unreadable", what: "reply" };
  }
  return { kind: "skip" };
}

/** Whether this line ends the reply. */
export function endsTheReply(line: StreamLine): boolean {
  return ENDS_THE_REPLY.includes(line.type);
}
