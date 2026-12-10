// Who a served agent says it is: a name, a line about itself, and
// optionally a picture. Connect's reply carries the first two and what the
// picture is, and `GET /avatar` serves the picture's bytes. See "Who the
// agent is" in docs/dev/hosting/agent-connections.md.
import { createHash } from "crypto";
import * as fs from "fs";
import { imageTypeOf } from "../../runtime/connections/avatar.js";
import {
  AVATAR_MAX_BYTES,
  agentIdentitySchema,
  type AgentIdentity,
  type AvatarInfo,
} from "../../runtime/connections/messages.js";
import { failure, success, type Result } from "../../types/result.js";

/** An agent's identity as its handler holds it: what Connect says, and
 *  the picture's bytes, read once when the handler is made. */
export type ServedIdentity = { identity: AgentIdentity; avatar: Buffer | null };

/** The identity a host gives `createAgentHandler` or `listen`. */
export type IdentityOptions = {
  /** What the agent is called, in at most 64 characters. */
  name?: string;
  /** One line about the agent, in at most 200 characters. */
  description?: string;
  /** A PNG or JPEG file of at most 256 KiB. */
  avatarFile?: string;
};

type Picture = { info: AvatarInfo; bytes: Buffer };

/** The size of the file, or null when it cannot be read as a plain file. */
function sizeOf(file: string): number | null {
  try {
    const stat = fs.statSync(file);
    return stat.isFile() ? stat.size : null;
  } catch {
    // No such file, or one this process may not read.
    return null;
  }
}

const tooLarge = (file: string, size: number): string =>
  `The picture ${file} is ${size} bytes. The most a picture may have is ${AVATAR_MAX_BYTES}.`;

/** Reads a picture file. The type is told from the file's first bytes and
 *  never from its name: an SVG named `.png` must not be served. */
function loadPicture(file: string): Result<Picture> {
  const size = sizeOf(file);
  if (size === null) {
    return failure(`The picture ${file} could not be read.`);
  }
  // Checked before the read, so a huge file is never held.
  if (size > AVATAR_MAX_BYTES) {
    return failure(tooLarge(file, size));
  }
  return pictureFrom(file, fs.readFileSync(file));
}

/** The picture these bytes are. `file` is only named in a failure. The
 *  size is checked again here, on the bytes that were read: a file can
 *  grow between `sizeOf` and the read. */
export function pictureFrom(file: string, bytes: Buffer): Result<Picture> {
  if (bytes.length > AVATAR_MAX_BYTES) {
    return failure(tooLarge(file, bytes.length));
  }
  const type = imageTypeOf(bytes);
  if (type === null) {
    return failure(`The picture ${file} is not a PNG or a JPEG.`);
  }
  const hash = createHash("sha256").update(bytes).digest("hex");
  return success({ info: { type, bytes: bytes.length, hash }, bytes });
}

/** Builds the identity a handler serves. It reads the picture once, here,
 *  so a file that changes later does not change what callers are sent. */
export function loadIdentity(args: {
  name: string;
  description: string;
  avatarFile?: string;
}): Result<ServedIdentity> {
  const { name, description, avatarFile } = args;
  const picture = avatarFile === undefined ? null : loadPicture(avatarFile);
  if (picture !== null && !picture.success) {
    return picture;
  }
  const identity = agentIdentitySchema.safeParse({
    name,
    description,
    avatar: picture?.value.info ?? null,
  });
  if (!identity.success) {
    return failure("An agent's name is at most 64 characters, and its description at most 200.");
  }
  return success({ identity: identity.data, avatar: picture?.value.bytes ?? null });
}
