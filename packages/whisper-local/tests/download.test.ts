import * as crypto from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { threadId } from "node:worker_threads";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { DownloadEvent } from "agency-lang/stdlib-lib/hubDownload.js";
import { downloadFiles, type ModelFile } from "../src/modelManager.js";
import { ModelDownloadError } from "../src/pinnedDownload.js";
import { FakeHub } from "./fakeHub.js";

const VAD_BYTES = 40_000;
const MODEL_BYTES = 1_000_000;

type Outcome = { status: string; error: ModelDownloadError };

describe("downloading a model", () => {
  let hub: FakeHub;
  let modelsDir: string;
  let files: ModelFile[];
  let model: Buffer;

  beforeEach(async () => {
    hub = new FakeHub();
    await hub.start();
    modelsDir = fs.mkdtempSync(path.join(os.tmpdir(), "whisper-download-"));
    model = crypto.randomBytes(MODEL_BYTES);
    files = [
      { path: path.join(modelsDir, "vad.bin"), entry: hub.add("vad.bin", crypto.randomBytes(VAD_BYTES)) },
      { path: path.join(modelsDir, "model.bin"), entry: hub.add("model.bin", model) },
    ];
  });

  afterEach(async () => {
    await hub.stop();
    fs.rmSync(modelsDir, { recursive: true, force: true });
  });

  function modelOnDisk(): Buffer {
    return fs.readFileSync(path.join(modelsDir, "model.bin"));
  }

  async function failure(download: Promise<void>): Promise<Outcome> {
    return download.then(
      () => ({ status: "finished", error: undefined as never }),
      (error) => ({ status: "failed", error }),
    );
  }

  /** Starts a download and cancels it once `bytes` have arrived. */
  async function cancelAfter(bytes: number, reason: unknown): Promise<unknown> {
    hub.pieceDelayMs = 1;
    const cancel = new AbortController();
    const onEvent = (): void => {
      if (hub.sentBytes >= bytes) {
        cancel.abort(reason);
      }
    };
    const timer = setInterval(onEvent, 1);
    try {
      const outcome = await failure(downloadFiles(files, { ...hub.options(), signal: cancel.signal }));
      return outcome.error;
    } finally {
      clearInterval(timer);
      hub.pieceDelayMs = 0;
    }
  }

  it("puts both files in place and leaves nothing else behind", async () => {
    await downloadFiles(files, hub.options());

    expect(fs.readdirSync(modelsDir).sort()).toEqual(["model.bin", "vad.bin"]);
    expect(modelOnDisk().equals(model)).toBe(true);
  });

  it("counts both files in one total, so a progress bar fills once", async () => {
    const events: DownloadEvent[] = [];
    await downloadFiles(files, { ...hub.options(), onEvent: (event) => events.push(event) });

    const progress = events.filter((event) => event.kind === "bytes");
    expect(progress.map((event) => event.total)).toEqual(
      progress.map(() => VAD_BYTES + MODEL_BYTES),
    );
    const done = progress.map((event) => event.done);
    expect(done).toEqual([...done].sort((a, b) => a - b));
    expect(done.at(-1)).toBe(VAD_BYTES + MODEL_BYTES);
  });

  it("rejects with the signal's reason when cancelled, and resumes the next time", async () => {
    const reason = new Error("changed my mind");
    expect(await cancelAfter(600_000, reason)).toBe(reason);
    expect(fs.readdirSync(modelsDir).sort()).toEqual(["model.bin.download", "vad.bin"]);

    hub.sentBytes = 0;
    await downloadFiles(files.slice(1), hub.options());

    expect(hub.sentBytes).toBeLessThan(MODEL_BYTES * 0.75);
    expect(modelOnDisk().equals(model)).toBe(true);
    expect(fs.readdirSync(modelsDir).sort()).toEqual(["model.bin", "vad.bin"]);
  });

  it("starts nothing when the signal has already aborted", async () => {
    const reason = new Error("too late");
    const outcome = await failure(
      downloadFiles(files, { ...hub.options(), signal: AbortSignal.abort(reason) }),
    );
    expect(outcome.error).toBe(reason);
    expect(fs.readdirSync(modelsDir)).toEqual([]);
  });

  it("reports a lost connection, and resumes when it is back", async () => {
    hub.dropAfter = 600_000;
    const { error } = await failure(downloadFiles(files, hub.options()));

    expect(error).toBeInstanceOf(ModelDownloadError);
    expect(error.problem).toBe("connection");
    expect(fs.existsSync(path.join(modelsDir, "model.bin"))).toBe(false);

    hub.dropAfter = Number.POSITIVE_INFINITY;
    hub.sentBytes = 0;
    await downloadFiles(files.slice(1), hub.options());
    expect(hub.sentBytes).toBeLessThan(MODEL_BYTES * 0.75);
    expect(modelOnDisk().equals(model)).toBe(true);
  });

  it("deletes a file with the wrong hash, and fetches it whole the next time", async () => {
    const wrong = { ...files[1], entry: { ...files[1].entry, sha256: "f".repeat(64) } };
    const { error } = await failure(downloadFiles([wrong], hub.options()));

    expect(error.problem).toBe("wrong-hash");
    expect(fs.readdirSync(modelsDir)).toEqual([]);

    await downloadFiles(files.slice(1), hub.options());
    expect(modelOnDisk().equals(model)).toBe(true);
  });

  it("gives the space back when the disk is full, and works once there is room", async () => {
    // Stands in for the disk: writes fail once 500 KB have been written.
    const realWrite = fs.writeSync;
    let room = 500_000;
    fs.writeSync = ((fd: number, data: Uint8Array, ...rest: number[]) => {
      if (data.length > room) {
        throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
      }
      room -= data.length;
      return (realWrite as (...args: unknown[]) => number)(fd, data, ...rest);
    }) as typeof fs.writeSync;
    syncBuiltinESMExports();
    try {
      const { error } = await failure(downloadFiles(files.slice(1), hub.options()));
      expect(error.problem).toBe("disk-full");
      expect(fs.readdirSync(modelsDir)).toEqual([]);
    } finally {
      fs.writeSync = realWrite;
      syncBuiltinESMExports();
    }

    await downloadFiles(files.slice(1), hub.options());
    expect(modelOnDisk().equals(model)).toBe(true);
  });

  it("says so when the models folder cannot be used", async () => {
    const notAFolder = path.join(modelsDir, "file");
    fs.writeFileSync(notAFolder, "");
    const blocked = { ...files[1], path: path.join(notAFolder, "model.bin") };

    const { error } = await failure(downloadFiles([blocked], hub.options()));
    expect(error.problem).toBe("other");
  });

  it("keeps two downloads of one model apart, whenever the second one starts", async () => {
    hub.pieceDelayMs = 1;
    for (const wait of [0, 2, 4, 8, 16, 32]) {
      const second = new Promise((resolve) => setTimeout(resolve, wait)).then(() =>
        downloadFiles(files, hub.options()),
      );
      await Promise.all([downloadFiles(files, hub.options()), second]);

      expect(modelOnDisk().equals(model)).toBe(true);
      expect(fs.readdirSync(modelsDir).sort()).toEqual(["model.bin", "vad.bin"]);
      files.forEach((file) => fs.rmSync(file.path));
    }
  }, 60_000);

  describe("folders that kept their working name", () => {
    // No process has an id this large.
    const ENDED_PROCESS = "99999999-0";

    beforeEach(async () => {
      await cancelAfter(600_000, new Error("stop"));
      hub.sentBytes = 0;
    });

    function renamePartial(owner: string): string {
      const working = path.join(modelsDir, `model.bin.download.${owner}.abc`);
      fs.renameSync(path.join(modelsDir, "model.bin.download"), working);
      return working;
    }

    it.each([
      ["whose process has ended", ENDED_PROCESS],
      ["that this thread is done with", `${process.pid}-${threadId}`],
    ])("resumes one %s", async (_which, owner) => {
      renamePartial(owner);
      await downloadFiles(files.slice(1), hub.options());

      expect(hub.sentBytes).toBeLessThan(MODEL_BYTES * 0.75);
      expect(modelOnDisk().equals(model)).toBe(true);
      expect(fs.readdirSync(modelsDir).sort()).toEqual(["model.bin", "vad.bin"]);
    });

    it.each([
      ["another process", `${process.ppid}-0`],
      ["another thread", `${process.pid}-${threadId + 1}`],
    ])("leaves one alone that %s may be using", async (_whose, owner) => {
      const working = renamePartial(owner);
      await downloadFiles(files.slice(1), hub.options());

      expect(hub.sentBytes).toBeGreaterThanOrEqual(MODEL_BYTES);
      expect(fs.existsSync(path.join(working, "model.bin"))).toBe(true);
    });
  });

  it("starts over when the partial download is for another version of the file", async () => {
    await cancelAfter(600_000, new Error("stop"));
    const newer = crypto.randomBytes(MODEL_BYTES);
    const entry = hub.add("model.bin", newer);
    const url = entry.url.replace("a".repeat(40), "b".repeat(40));

    await downloadFiles([{ ...files[1], entry: { ...entry, url } }], hub.options());
    expect(modelOnDisk().equals(newer)).toBe(true);
  });

  it("starts over when a partial download has lost its file", async () => {
    await cancelAfter(600_000, new Error("stop"));
    fs.rmSync(path.join(modelsDir, "model.bin.download", "model.bin"));

    await downloadFiles(files.slice(1), hub.options());
    expect(modelOnDisk().equals(model)).toBe(true);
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
