import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AVATAR_MAX_BYTES } from "../../runtime/connections/messages.js";
import { safeDeleteDirectoryWithin } from "../../utils.js";
import { loadIdentity, pictureFrom } from "./identity.js";

const PNG_START = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG_START = [0xff, 0xd8, 0xff, 0xe0];

/** Bytes that start as a file of some type does, padded to `size`. */
function bytesOf(start: number[], size: number): Buffer {
  return Buffer.concat([Buffer.from(start), Buffer.alloc(size - start.length, 7)]);
}

describe("loadIdentity", () => {
  let dir: string;

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(process.cwd(), ".agency-tmp-identity-"));
  });

  afterAll(() => {
    expect(safeDeleteDirectoryWithin(process.cwd(), dir).success).toBe(true);
  });

  function fileWith(name: string, content: Buffer | string): string {
    const file = path.join(dir, name);
    fs.writeFileSync(file, content);
    return file;
  }

  const load = (avatarFile?: string) =>
    loadIdentity({ name: "BMO", description: "Knows your workouts.", avatarFile });

  it("has no picture when no file is given", () => {
    expect(load()).toEqual({
      success: true,
      value: {
        identity: { name: "BMO", description: "Knows your workouts.", avatar: null },
        avatar: null,
      },
    });
  });

  it("accepts a PNG, and says its type, size, and hash", () => {
    const bytes = bytesOf(PNG_START, 300);
    const loaded = load(fileWith("bmo.png", bytes));
    if (!loaded.success) {
      throw new Error(loaded.error);
    }
    expect(loaded.value.identity.avatar).toEqual({
      type: "image/png",
      bytes: 300,
      hash: createHash("sha256").update(bytes).digest("hex"),
    });
    expect(loaded.value.avatar?.equals(bytes)).toBe(true);
  });

  it("accepts a JPEG", () => {
    const loaded = load(fileWith("bmo.jpg", bytesOf(JPEG_START, 300)));
    expect(loaded.success && loaded.value.identity.avatar?.type).toBe("image/jpeg");
  });

  // The type is read from the bytes. A JPEG named `.png` is a JPEG.
  it("tells the type from the file's first bytes, not its name", () => {
    const loaded = load(fileWith("really-a-jpeg.png", bytesOf(JPEG_START, 300)));
    expect(loaded.success && loaded.value.identity.avatar?.type).toBe("image/jpeg");
  });

  it("accepts a file of exactly the limit, and refuses one byte more", () => {
    expect(load(fileWith("limit.png", bytesOf(PNG_START, AVATAR_MAX_BYTES))).success).toBe(true);
    const file = fileWith("big.png", bytesOf(PNG_START, AVATAR_MAX_BYTES + 1));
    expect(load(file)).toEqual({
      success: false,
      error: `The picture ${file} is 262145 bytes. The most a picture may have is 262144.`,
    });
  });

  // A file can grow between the size check and the read. The bytes that
  // were read are checked too, and the error names the picture.
  it("refuses bytes longer than the limit, whatever the file's size was", () => {
    expect(pictureFrom("grew.png", bytesOf(PNG_START, AVATAR_MAX_BYTES + 1))).toEqual({
      success: false,
      error: "The picture grew.png is 262145 bytes. The most a picture may have is 262144.",
    });
    expect(pictureFrom("fits.png", bytesOf(PNG_START, AVATAR_MAX_BYTES)).success).toBe(true);
  });

  it("refuses a GIF", () => {
    const file = fileWith("bmo.gif", Buffer.from("GIF89a and the rest of the picture"));
    expect(load(file)).toEqual({
      success: false,
      error: `The picture ${file} is not a PNG or a JPEG.`,
    });
  });

  // An SVG can carry scripts, so its name must not get it through.
  it("refuses an SVG named .png", () => {
    const file = fileWith("sneaky.png", '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
    expect(load(file)).toEqual({
      success: false,
      error: `The picture ${file} is not a PNG or a JPEG.`,
    });
  });

  it("refuses a file that is not there", () => {
    const file = path.join(dir, "missing.png");
    expect(load(file)).toEqual({
      success: false,
      error: `The picture ${file} could not be read.`,
    });
  });

  it("refuses a name or a description that is too long", () => {
    expect(loadIdentity({ name: "n".repeat(65), description: "" })).toEqual({
      success: false,
      error: "An agent's name is at most 64 characters, and its description at most 200.",
    });
    expect(loadIdentity({ name: "BMO", description: "d".repeat(201) }).success).toBe(false);
  });
});
