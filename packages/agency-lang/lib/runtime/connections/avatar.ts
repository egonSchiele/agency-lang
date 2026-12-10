// What both sides of a connection check about an agent's picture: which
// kind of image the bytes are, and their hash. The offering side checks
// the file it was given, and the calling side checks what it was sent.
import { AVATAR_TYPES, type AvatarInfo } from "./messages.js";

type AvatarType = AvatarInfo["type"];

/** The bytes every file of each type starts with. */
const FIRST_BYTES: Record<AvatarType, number[]> = {
  "image/png": [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
  "image/jpeg": [0xff, 0xd8, 0xff],
};

/** The type of image these bytes are, or null when they are neither a PNG
 *  nor a JPEG. Read from the first bytes, never from a file's name or a
 *  reply's header: an SVG named `.png` can carry scripts. */
export function imageTypeOf(bytes: Uint8Array): AvatarType | null {
  const found = AVATAR_TYPES.find((type) =>
    FIRST_BYTES[type].every((byte, index) => bytes[index] === byte),
  );
  return found ?? null;
}

/** The SHA-256 of the bytes, in hex, as `AvatarInfo.hash` holds it. */
export async function avatarHash(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new Uint8Array(bytes));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
