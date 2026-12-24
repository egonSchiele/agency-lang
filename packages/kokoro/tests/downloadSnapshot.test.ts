import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type {
  DownloadEvent,
  HubFile,
  HubSnapshot,
} from "agency-lang/stdlib-lib/hubDownload.js";
import { readMlxModelRecord } from "agency-lang/stdlib-lib/mlxModelRecord.js";
import { FakeHub } from "../../whisper-local/tests/fakeHub.js";
import { downloadSnapshot } from "../src/modelStore.js";
import { ModelDownloadError } from "../src/pinnedDownload.js";
import { makeTempDir, removeTempDir } from "./tempDir.js";

// The faults that src/pinnedDownload.ts handles are tested in whisper-local,
// which has a copy of the same file.
const MODEL_BYTES = 1_000_000;

describe("downloadSnapshot", () => {
  let hub: FakeHub;
  let modelsDir: string;
  let dir: string;
  let model: Buffer;
  let snapshot: HubSnapshot;

  beforeEach(async () => {
    hub = new FakeHub();
    await hub.start();
    modelsDir = makeTempDir("kokoro-snapshot-");
    dir = path.join(modelsDir, "fp32");
    model = crypto.randomBytes(MODEL_BYTES);
    snapshot = {
      repo: "someone/models",
      revision: "a".repeat(40),
      files: [serve("config.json", Buffer.from("{}")), serve("onnx/model.onnx", model)],
    };
  });

  afterEach(async () => {
    await hub.stop();
    removeTempDir(modelsDir);
  });

  function serve(filePath: string, body: Buffer): HubFile {
    const { sha256, sizeBytes } = hub.add(path.basename(filePath), body);
    return { path: filePath, size: sizeBytes, sha256 };
  }

  function modelOnDisk(): Buffer {
    return fs.readFileSync(path.join(dir, "onnx", "model.onnx"));
  }

  it("puts the whole folder in place, and then has nothing left to do", async () => {
    await downloadSnapshot(snapshot, dir, hub.options());
    expect(fs.readdirSync(modelsDir)).toEqual(["fp32"]);
    expect(modelOnDisk().equals(model)).toBe(true);

    hub.sentBytes = 0;
    await downloadSnapshot(snapshot, dir, hub.options());
    expect(hub.sentBytes).toBe(0);
  });

  it("resumes a cancelled download", async () => {
    const reason = new Error("changed my mind");
    const cancel = new AbortController();
    hub.pieceDelayMs = 1;
    const timer = setInterval(() => {
      if (hub.sentBytes > 600_000) {
        cancel.abort(reason);
      }
    }, 1);
    const cancelled = downloadSnapshot(snapshot, dir, { ...hub.options(), signal: cancel.signal });
    await expect(cancelled).rejects.toBe(reason);
    clearInterval(timer);
    expect(fs.readdirSync(modelsDir)).toEqual(["fp32.download"]);

    hub.sentBytes = 0;
    hub.pieceDelayMs = 0;
    await downloadSnapshot(snapshot, dir, hub.options());
    expect(hub.sentBytes).toBeLessThan(MODEL_BYTES * 0.75);
    expect(modelOnDisk().equals(model)).toBe(true);
    expect(fs.readdirSync(modelsDir)).toEqual(["fp32"]);
  });

  it("keeps two downloads of one model apart, whenever the second one starts", async () => {
    hub.pieceDelayMs = 1;
    for (const wait of [0, 2, 4, 8, 16, 32]) {
      const second = new Promise((resolve) => setTimeout(resolve, wait)).then(() =>
        downloadSnapshot(snapshot, dir, hub.options()),
      );
      await Promise.all([downloadSnapshot(snapshot, dir, hub.options()), second]);

      expect(modelOnDisk().equals(model)).toBe(true);
      expect(fs.readdirSync(modelsDir)).toEqual(["fp32"]);
      fs.rmSync(dir, { recursive: true });
    }
  }, 60_000);

  it("leaves nothing behind when a file has the wrong hash", async () => {
    const [config, onnx] = snapshot.files;
    const wrong = { ...snapshot, files: [config, { ...onnx, sha256: "f".repeat(64) }] };

    const error = await downloadSnapshot(wrong, dir, hub.options()).catch((err) => err);
    expect(error).toBeInstanceOf(ModelDownloadError);
    expect(error.problem).toBe("wrong-hash");
    expect(fs.readdirSync(modelsDir)).toEqual([]);
  });

  it("replaces a folder that holds another version, or half of one", async () => {
    fs.mkdirSync(path.join(dir, "onnx"), { recursive: true });
    fs.writeFileSync(path.join(dir, "onnx", "model.onnx"), "half");
    await downloadSnapshot(snapshot, dir, hub.options());
    expect(modelOnDisk().equals(model)).toBe(true);

    const newer = crypto.randomBytes(MODEL_BYTES);
    const files = [snapshot.files[0], serve("onnx/model.onnx", newer)];
    await downloadSnapshot({ ...snapshot, revision: "b".repeat(40), files }, dir, hub.options());
    expect(modelOnDisk().equals(newer)).toBe(true);
    expect(fs.readdirSync(modelsDir)).toEqual(["fp32"]);
  });

  describe("a folder with files in it and no record", () => {
    beforeEach(() => {
      fs.mkdirSync(path.join(dir, "onnx"), { recursive: true });
      fs.writeFileSync(path.join(dir, "config.json"), "{}");
      fs.writeFileSync(path.join(dir, "onnx", "model.onnx"), model);
      fs.writeFileSync(path.join(dir, "onnx", "mine.onnx"), "mine");
      fs.writeFileSync(path.join(dir, "notes.txt"), "mine");
    });

    function expectMineKept(): void {
      for (const name of ["onnx/mine.onnx", "notes.txt"]) {
        expect(fs.readFileSync(path.join(dir, name), "utf8")).toBe("mine");
      }
    }

    it("accepts files whose hash matches, and fetches nothing", async () => {
      const adopted: string[] = [];
      const onEvent = (event: DownloadEvent): void => {
        if (event.kind === "adopt") {
          adopted.push(event.path);
        }
      };
      await downloadSnapshot(snapshot, dir, { ...hub.options(), onEvent });

      expect(hub.sentBytes).toBe(0);
      expect(adopted).toEqual(["config.json", "onnx/model.onnx"]);
      expect(modelOnDisk().equals(model)).toBe(true);
      expectMineKept();

      // The record is there now, so nothing is hashed again.
      adopted.length = 0;
      await downloadSnapshot(snapshot, dir, { ...hub.options(), onEvent });
      expect(adopted).toEqual([]);
    });

    it("replaces only a file whose contents are wrong", async () => {
      fs.writeFileSync(path.join(dir, "onnx", "model.onnx"), crypto.randomBytes(MODEL_BYTES));
      const before = fs.statSync(path.join(dir, "config.json")).ino;
      await downloadSnapshot(snapshot, dir, hub.options());

      expect(hub.sentBytes).toBe(MODEL_BYTES);
      expect(modelOnDisk().equals(model)).toBe(true);
      expect(fs.statSync(path.join(dir, "config.json")).ino).toBe(before);
      expectMineKept();
    });

    it("is not counted as installed when a download into it fails", async () => {
      fs.rmSync(path.join(dir, "onnx", "model.onnx"));
      hub.dropAfter = 500_000;
      const error = await downloadSnapshot(snapshot, dir, hub.options()).catch((err) => err);

      expect(error.problem).toBe("connection");
      expect(readMlxModelRecord(dir)).toBeNull();
      expectMineKept();
    });

    it("is filled through a link, which stays a link", async () => {
      const real = path.join(modelsDir, "elsewhere", "fp32");
      fs.mkdirSync(path.dirname(real));
      fs.renameSync(dir, real);
      fs.symlinkSync(real, dir);
      fs.rmSync(path.join(real, "onnx", "model.onnx"));
      // The real folder may be on another disk, and a file can't be renamed
      // from one disk to another. So the working folder must be beside it.
      const besideTheLink: string[] = [];
      const onEvent = (): void => {
        besideTheLink.push(...fs.readdirSync(modelsDir));
      };
      await downloadSnapshot(snapshot, dir, { ...hub.options(), onEvent });

      expect([...new Set(besideTheLink)].sort()).toEqual(["elsewhere", "fp32"]);
      expect(fs.readlinkSync(dir)).toBe(real);
      expect(fs.readdirSync(path.dirname(real))).toEqual(["fp32"]);
      expect(modelOnDisk().equals(model)).toBe(true);
      expectMineKept();
    });
  });
});

describe("src/pinnedDownload.ts", () => {
  it("is the same file in both packages that have a copy", () => {
    const copies = ["whisper-local", "kokoro"].map((name) =>
      fs.readFileSync(
        path.resolve(import.meta.dirname, "..", "..", name, "src", "pinnedDownload.ts"),
        "utf8",
      ),
    );
    expect(copies[0]).toBe(copies[1]);
  });
});
