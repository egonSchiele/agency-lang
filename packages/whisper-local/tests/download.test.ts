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

  it("says a hash is wrong only when it is, and not when the file could not be read", async () => {
    const onEvent = (event: DownloadEvent): void => {
      if (event.kind === "bytes" && event.done === event.total) {
        const working = fs.readdirSync(modelsDir).find((name) => name.includes(".download."))!;
        fs.rmSync(path.join(modelsDir, working, "model.bin"));
      }
    };
    const { error } = await failure(downloadFiles(files.slice(1), { ...hub.options(), onEvent }));
    expect(error.problem).toBe("other");
  });

  it("rejects with the caller's own error when onEvent throws, and resumes the next time", async () => {
    const bug = new Error("a bug in a progress bar");
    const onEvent = (event: DownloadEvent): void => {
      if (event.kind === "bytes" && event.done === event.total) {
        throw bug;
      }
    };
    const { error } = await failure(downloadFiles(files.slice(1), { ...hub.options(), onEvent }));
    expect(error).toBe(bug);
    expect(fs.readdirSync(modelsDir)).toEqual(["model.bin.download"]);

    hub.sentBytes = 0;
    await downloadFiles(files.slice(1), hub.options());
    expect(hub.sentBytes).toBe(0);
    expect(modelOnDisk().equals(model)).toBe(true);
  });

  describe("folders that kept their working name", () => {
    const HOST = os.hostname().replace(/[^A-Za-z0-9-]/g, "-");
    // No process has an id this large.
    const ENDED = "99999999-0";
    const RUNNING = `${process.ppid}-0`;
    const THIS_THREAD = `${process.pid}-${threadId}`;
    const OTHER_THREAD = `${process.pid}-${threadId + 1}`;
    const MINUTE = 60_000;

    beforeEach(async () => {
      await cancelAfter(600_000, new Error("stop"));
      hub.sentBytes = 0;
    });

    /** Gives the stopped download the name it has while `owner` works in it,
     *  as if it was last touched `minutesAgo`. */
    function renamePartial(owner: string, minutesAgo: number): string {
      const working = path.join(modelsDir, `model.bin.download.${owner}.${crypto.randomUUID()}`);
      fs.renameSync(path.join(modelsDir, "model.bin.download"), working);
      const time = new Date(Date.now() - minutesAgo * MINUTE);
      const inside = fs.readdirSync(working).map((name) => path.join(working, name));
      [...inside, working].forEach((file) => fs.utimesSync(file, time, time));
      return working;
    }

    it.each([
      ["whose process has ended", `${HOST}.${ENDED}`, 0],
      ["that this thread is done with", `${HOST}.${THIS_THREAD}`, 0],
      ["of a running process, untouched for an hour", `${HOST}.${RUNNING}`, 61],
      ["of another thread, untouched for an hour", `${HOST}.${OTHER_THREAD}`, 61],
      ["of another host, untouched for an hour", `other-host.${THIS_THREAD}`, 61],
    ])("resumes one %s", async (_which, owner, minutesAgo) => {
      renamePartial(owner, minutesAgo);
      await downloadFiles(files.slice(1), hub.options());

      expect(hub.sentBytes).toBeLessThan(MODEL_BYTES * 0.75);
      expect(modelOnDisk().equals(model)).toBe(true);
      expect(fs.readdirSync(modelsDir).sort()).toEqual(["model.bin", "vad.bin"]);
    });

    it.each([
      ["another process", `${HOST}.${RUNNING}`],
      ["another thread", `${HOST}.${OTHER_THREAD}`],
      ["another host, with this process id", `other-host.${THIS_THREAD}`],
      ["another host, with an id that has ended here", `other-host.${ENDED}`],
    ])("leaves one alone that %s may be using", async (_whose, owner) => {
      const working = renamePartial(owner, 59);
      await downloadFiles(files.slice(1), hub.options());

      expect(hub.sentBytes).toBeGreaterThanOrEqual(MODEL_BYTES);
      expect(fs.existsSync(path.join(working, "model.bin"))).toBe(true);
    });

    it("counts a write to a file inside as touching the folder", async () => {
      const working = renamePartial(`other-host.${ENDED}`, 61);
      const now = new Date();
      fs.utimesSync(path.join(working, "model.bin"), now, now);
      await downloadFiles(files.slice(1), hub.options());
      expect(fs.existsSync(path.join(working, "model.bin"))).toBe(true);
    });

    it("marks a folder as touched before it takes it", async () => {
      const old = renamePartial(`other-host.${ENDED}`, 61);
      const realRename = fs.renameSync;
      let ageWhenTaken = Number.POSITIVE_INFINITY;
      fs.renameSync = (from, to) => {
        if (from === old) {
          ageWhenTaken = Date.now() - fs.statSync(from).mtimeMs;
        }
        realRename(from, to);
      };
      syncBuiltinESMExports();
      try {
        await downloadFiles(files.slice(1), hub.options());
      } finally {
        fs.renameSync = realRename;
        syncBuiltinESMExports();
      }
      expect(ageWhenTaken).toBeLessThan(MINUTE);
    });
  });

  describe("files and folders that belong to someone else", () => {
    const UUID = crypto.randomUUID();
    const THEIRS = [
      // What a browser leaves while it downloads this very file.
      "model.bin.download/Info.plist",
      "model.bin.download/model.bin",
      "model.bin.download.bak/mine.txt",
      "model.bin.download.notes.txt",
      "model.bin.download.log",
      // Nearly the name of a working folder.
      "model.bin.download.host.99999999-0.abc/mine.txt",
      `model.bin.download.host.99999999-0.${UUID}.bak/mine.txt`,
      `model.bin.download.99999999-0.${UUID}/mine.txt`,
      `other.bin.download.host.99999999-0.${UUID}/mine.txt`,
      "model.bin.partial",
    ];

    beforeEach(() => {
      const longAgo = new Date("2020-01-01");
      for (const name of THEIRS) {
        const file = path.join(modelsDir, name);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, name);
        fs.utimesSync(file, longAgo, longAgo);
        fs.utimesSync(path.dirname(file), longAgo, longAgo);
      }
    });

    function expectTheirsUntouched(): void {
      const contents = THEIRS.map((name) => fs.readFileSync(path.join(modelsDir, name), "utf8"));
      expect(contents).toEqual(THEIRS);
    }

    it("survive a finished download", async () => {
      await downloadFiles(files, hub.options());

      expectTheirsUntouched();
      const names = THEIRS.map((name) => name.split("/")[0]);
      expect(fs.readdirSync(modelsDir).sort()).toEqual(
        [...new Set(names), "model.bin", "vad.bin"].sort(),
      );
    });

    it("survive a failed download", async () => {
      hub.dropAfter = 600_000;
      const { error } = await failure(downloadFiles(files, hub.options()));
      expect(error.problem).toBe("connection");
      expectTheirsUntouched();
    });

    it("survive a cancelled download, which still resumes the next time", async () => {
      const reason = new Error("stop");
      expect(await cancelAfter(600_000, reason)).toBe(reason);
      expectTheirsUntouched();

      hub.sentBytes = 0;
      await downloadFiles(files.slice(1), hub.options());
      expect(hub.sentBytes).toBeLessThan(MODEL_BYTES * 0.75);
      expect(modelOnDisk().equals(model)).toBe(true);
      expectTheirsUntouched();
    });
  });

  it("leaves a link alone, even one to a stopped download", async () => {
    await cancelAfter(600_000, new Error("stop"));
    const partial = path.join(modelsDir, "model.bin.download");
    const elsewhere = path.join(modelsDir, "elsewhere");
    fs.renameSync(partial, elsewhere);
    fs.symlinkSync(elsewhere, partial);
    await downloadFiles(files.slice(1), hub.options());

    expect(fs.readlinkSync(partial)).toBe(elsewhere);
    expect(fs.readdirSync(elsewhere)).toContain("model.bin");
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
