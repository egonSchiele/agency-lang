import { isFailure, type ResultFailure } from "./result.js";

/** The first failure among a message's parts, or null. `image()` and
 *  `file()` return a failure when their question is rejected, and a message
 *  must not be sent as if the attachment were in it. */
export function failedPart(message: unknown): ResultFailure | null {
  if (!Array.isArray(message)) {
    return null;
  }
  return message.find((part) => isFailure(part)) ?? null;
}
