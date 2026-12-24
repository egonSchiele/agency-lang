import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { decodeToPcm } from "../src/ffmpeg.js";
import { findPackageRoot } from "../src/packageRoot.js";

// These tests exercise the C++ memory-safety design directly:
//   - Persistent reference (JS GC cannot collect a busy model)
//   - Atomic inflight counter (free() refuses while busy)
//   - Per-context mutex (concurrent transcribe calls serialize cleanly)
//   - Shared stop flag (stopping never frees what Whisper is using)
//
// They require the native addon to be built and the tiny.en model to be on
// disk. Both are local prerequisites; on a fresh CI runner the integration
// test (Task 14) provisions them first. We skip if absent so a developer
// running `pnpm test:run` without having built the addon doesn't see noise.

const __filename = fileURLToPath(import.meta.url);
const PKG_ROOT = findPackageRoot(path.dirname(__filename));
const ADDON_PATH = path.join(
  PKG_ROOT,
  "build",
  "Release",
  "whisper_addon.node",
);
const MODEL_PATH = path.join(
  os.homedir(),
  ".agency/models/whisper/ggml-tiny.en.bin",
);

const VAD_MODEL_PATH = path.join(
  os.homedir(),
  ".agency/models/whisper/ggml-silero-v5.1.2.bin",
);

const HAVE_ADDON = existsSync(ADDON_PATH);
const HAVE_MODEL = existsSync(MODEL_PATH);
const READY = HAVE_ADDON && HAVE_MODEL;

type WhisperModelInstance = {
  transcribe(
    pcm: Float32Array,
    opts?: {
      language?: string;
      translate?: boolean;
      vadModelPath?: string;
      beamSize?: number;
      initialPrompt?: string;
      onStart?: (stop: () => void) => void;
    },
  ): Promise<string[]>;
  free(): void;
};
type WhisperModelCtor = new (modelPath: string) => WhisperModelInstance;

let WhisperModel: WhisperModelCtor;

// 1 second of silence at 16 kHz. Whisper is happy with this — it just emits
// no segments (or a single "[BLANK]" segment depending on the model). We
// don't care about transcript quality; we only care about lifecycle behavior.
const ONE_SECOND_SILENCE = new Float32Array(16000);

describe.skipIf(!READY)("addon: memory safety", () => {
  // Track instances per test so we can free them even if assertions throw.
  let toFree: WhisperModelInstance[] = [];

  beforeAll(() => {
    if (!READY) return;
    const require = createRequire(import.meta.url);
    const addon = require(ADDON_PATH);
    WhisperModel = addon.WhisperModel;
  });

  afterEach(async () => {
    for (const m of toFree) {
      try {
        m.free();
      } catch {
        // ignore — some tests intentionally leave a model in the busy state
      }
    }
    toFree = [];
  });

  it("loads and frees a model cleanly", () => {
    const m = new WhisperModel(MODEL_PATH);
    expect(typeof m.transcribe).toBe("function");
    expect(typeof m.free).toBe("function");
    m.free();
    // Calling free() a second time on a freed model is a no-op (does not throw).
    expect(() => m.free()).not.toThrow();
  });

  it("throws a clear error when constructed with a non-existent model path", () => {
    expect(() => new WhisperModel("/nonexistent/path/ggml-fake.bin")).toThrow(
      /whisper_init_from_file_with_params failed/,
    );
  });

  it("throws TypeError when transcribe is called without a Float32Array", async () => {
    const m = new WhisperModel(MODEL_PATH);
    toFree.push(m);
    // The C++ method's TypeError throws synchronously, before returning a
    // promise — wrap in a function and use `toThrow`, not `rejects.toThrow`.
    expect(() =>
      (m.transcribe as unknown as (...a: unknown[]) => Promise<unknown>)(),
    ).toThrow(/Float32Array/);
    expect(() =>
      (m.transcribe as unknown as (x: unknown) => Promise<unknown>)("not a typed array"),
    ).toThrow(/Float32Array/);
  });

  it("rejects free() while a transcribe is in flight (busy state)", async () => {
    const m = new WhisperModel(MODEL_PATH);
    toFree.push(m);

    // Start a transcribe but don't await; inflight_ is incremented
    // synchronously inside C++ Transcribe() before it returns the promise.
    const promise = m.transcribe(ONE_SECOND_SILENCE);

    // free() now should refuse with the "busy" error.
    expect(() => m.free()).toThrow(/busy/i);
    expect(() => m.free()).toThrow(/free\(\) called while transcribe\(\) is in flight/);

    // Once the transcribe completes, inflight_ goes back to 0 and free() works.
    await promise;
    expect(() => m.free()).not.toThrow();
    // We freed manually; remove from the cleanup list.
    toFree.pop();
  }, 30_000);

  it("serializes concurrent transcribe calls on the same model (mutex)", async () => {
    // Without the per-context mutex this test would either hang, return wrong
    // segments, or segfault under TSan. With the mutex, both calls complete.
    const m = new WhisperModel(MODEL_PATH);
    toFree.push(m);

    const results = await Promise.all([
      m.transcribe(ONE_SECOND_SILENCE),
      m.transcribe(ONE_SECOND_SILENCE),
      m.transcribe(ONE_SECOND_SILENCE),
    ]);
    expect(results).toHaveLength(3);
    for (const segments of results) {
      expect(Array.isArray(segments)).toBe(true);
      // Each call must return its own array (different identity).
      // (We don't assert content; silence transcription is model-dependent.)
    }
    // The three array references should be distinct objects.
    expect(results[0]).not.toBe(results[1]);
    expect(results[1]).not.toBe(results[2]);
  }, 60_000);

  it("transcribe after free() rejects/throws", async () => {
    const m = new WhisperModel(MODEL_PATH);
    m.free();
    expect(() => m.transcribe(ONE_SECOND_SILENCE)).toThrow(/freed/);
  });

  it.skipIf(typeof globalThis.gc !== "function")(
    "Persistent ref keeps the model alive after JS drops its reference (best-effort GC test)",
    async () => {
      // The C++ TranscribeWorker holds a Napi::Persistent (ObjectReference)
      // to its parent WhisperModel JS object. Without that ref, this
      // sequence is a use-after-free: drop the JS reference, force GC,
      // worker thread is still running whisper_full on a freed context.
      //
      // We can't test "without the ref" (the bug would crash the test
      // process), but we *can* test that *with* the ref the transcribe
      // resolves cleanly even after we drop our reference and force GC.
      //
      // This is a best-effort test:
      //   - global.gc is a hint, not a command. V8 may delay collection.
      //   - Run with `NODE_OPTIONS=--expose-gc pnpm vitest run` to enable.
      //   - Without --expose-gc this test is skipped (visibly) via skipIf.
      let m: WhisperModelInstance | null = new WhisperModel(MODEL_PATH);
      // Start a transcribe and immediately discard our JS reference.
      const promise = m.transcribe(ONE_SECOND_SILENCE);
      m = null;

      // Force GC several times and wait between cycles to give V8 every
      // opportunity to collect what we just orphaned. If the Persistent
      // ref were missing, the next call into the worker thread would
      // touch freed memory.
      for (let i = 0; i < 5; i++) {
        (globalThis as { gc?: () => void }).gc?.();
        await new Promise<void>((r) => setTimeout(r, 10));
      }

      const result = await promise;
      expect(Array.isArray(result)).toBe(true);
      // The model is freed automatically when the worker finishes and the
      // Persistent ref drops; nothing for us to push to toFree here.
    },
    30_000,
  );

  it("two separate model instances do not share state", async () => {
    // This guards against any accidental static / global state in the addon.
    const m1 = new WhisperModel(MODEL_PATH);
    const m2 = new WhisperModel(MODEL_PATH);
    toFree.push(m1, m2);

    const [r1, r2] = await Promise.all([
      m1.transcribe(ONE_SECOND_SILENCE),
      m2.transcribe(ONE_SECOND_SILENCE),
    ]);
    expect(Array.isArray(r1)).toBe(true);
    expect(Array.isArray(r2)).toBe(true);

    // Freeing one must not affect the other.
    m1.free();
    toFree.shift();
    expect(() => m2.transcribe(ONE_SECOND_SILENCE)).not.toThrow();
  }, 60_000);
});

describe.skipIf(!READY)("addon: stopping", () => {
  // A steady tone, long enough to still be running when it is stopped.
  const LONG_TONE = new Float32Array(16000 * 300).map((_, index) => Math.sin(index / 20) / 10);
  const HELLO = path.join(PKG_ROOT, "tests", "fixtures", "hello.wav");
  let m: WhisperModelInstance;

  beforeEach(() => {
    const require = createRequire(import.meta.url);
    WhisperModel = require(ADDON_PATH).WhisperModel;
    m = new WhisperModel(MODEL_PATH);
  });

  function start(pcm: Float32Array): { done: Promise<string[]>; stop: () => void } {
    let stop = (): void => {};
    const done = m.transcribe(pcm, {
      language: "en",
      beamSize: 5,
      onStart: (stopWhisper) => {
        stop = stopWhisper;
      },
    });
    // Some tests look at this promise only after it has rejected.
    done.catch(() => undefined);
    return { done, stop };
  }

  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  // Whisper can punctuate the same sound differently from one run to the next.
  const words = (segments: string[]) => segments.join("").toLowerCase().match(/[a-z]+/g);

  it("ends a transcription long before it would have finished", async () => {
    const timed = async (work: Promise<unknown>): Promise<number> => {
      const started = performance.now();
      await work.catch(() => undefined);
      return performance.now() - started;
    };
    const whole = await timed(start(LONG_TONE).done);
    const stopped = start(LONG_TONE);
    await wait(whole / 4);
    stopped.stop();
    expect(await timed(stopped.done)).toBeLessThan(whole / 2);
    m.free();
  }, 180_000);

  it("leaves the model working after a stop", async () => {
    const hello = await decodeToPcm(HELLO);
    const before = words(await start(hello).done);
    expect(before).toContain("hello");
    for (const ms of [0, 20, 60, 150]) {
      const long = start(LONG_TONE);
      await wait(ms);
      long.stop();
      await expect(long.done).rejects.toThrow(/transcription stopped/);
      expect(words(await start(hello).done)).toEqual(before);
    }
    m.free();
  }, 60_000);

  it("ends a transcription that is waiting for its turn, and not the one running", async () => {
    const running = start(LONG_TONE);
    const waiting = start(LONG_TONE);
    let runningEnded = false;
    running.done.catch(() => {
      runningEnded = true;
    });
    await wait(50);

    waiting.stop();
    await expect(waiting.done).rejects.toThrow(/transcription stopped/);
    expect(runningEnded).toBe(false);

    running.stop();
    await expect(running.done).rejects.toThrow(/transcription stopped/);
    m.free();
  }, 60_000);

  it("does not let the model be freed until the stopped transcription has ended", async () => {
    const long = start(LONG_TONE);
    await wait(50);
    long.stop();
    expect(() => m.free()).toThrow(/busy/);
    await expect(long.done).rejects.toThrow(/transcription stopped/);
    expect(() => m.free()).not.toThrow();
  }, 60_000);

  it("ignores a stop that comes after the end, even when the model is gone", async () => {
    const short = start(ONE_SECOND_SILENCE);
    await short.done;
    short.stop();
    expect(await start(ONE_SECOND_SILENCE).done).toEqual(await start(ONE_SECOND_SILENCE).done);
    m.free();
    (globalThis as { gc?: () => void }).gc?.();
    expect(() => short.stop()).not.toThrow();
  }, 60_000);

  it("refuses an onStart that is not a function, and survives one that throws", () => {
    expect(() => m.transcribe(ONE_SECOND_SILENCE, { onStart: 42 as never })).toThrow(
      /onStart must be a function/,
    );
    expect(() =>
      m.transcribe(ONE_SECOND_SILENCE, {
        onStart: () => {
          throw new Error("from onStart");
        },
      }),
    ).toThrow(/from onStart/);
    // Neither call left the model busy.
    expect(() => m.free()).not.toThrow();
  });
});

describe.skipIf(!READY)("addon: worker threads", () => {
  it("does not end the program when a thread ends during a transcription", () => {
    const script = path.join(PKG_ROOT, "tests", "endWorker.mjs");
    const run = spawnSync(process.execPath, [script, ADDON_PATH, MODEL_PATH], {
      encoding: "utf8",
      timeout: 120_000,
    });
    expect(run.stdout, run.stderr).toContain("still running");
    expect(run.status).toBe(0);
  }, 120_000);
});

describe.skipIf(!READY)("addon: options", () => {
  let m: WhisperModelInstance;

  beforeAll(() => {
    if (!READY) return;
    const require = createRequire(import.meta.url);
    WhisperModel = require(ADDON_PATH).WhisperModel;
    m = new WhisperModel(MODEL_PATH);
  });

  afterAll(() => {
    m?.free();
  });

  it("rejects a beamSize that is not a whole number from 1 to 8", () => {
    // Checked on the JS thread, so the TypeError throws synchronously.
    for (const beamSize of [0, 9, 2.5, Number.NaN, 1e20, "5"]) {
      expect(() =>
        m.transcribe(ONE_SECOND_SILENCE, { beamSize: beamSize as number }),
      ).toThrow(/beamSize must be a whole number from 1 to 8/);
    }
  });

  it("rejects an empty or non-string vadModelPath", () => {
    for (const vadModelPath of ["", 42]) {
      expect(() =>
        m.transcribe(ONE_SECOND_SILENCE, {
          vadModelPath: vadModelPath as string,
        }),
      ).toThrow(/vadModelPath must be a non-empty string/);
    }
  });

  it("rejects an initialPrompt that is not a string", () => {
    expect(() =>
      m.transcribe(ONE_SECOND_SILENCE, {
        initialPrompt: 42 as unknown as string,
      }),
    ).toThrow(/initialPrompt must be a string/);
  });

  it("rejects the promise when the VAD model cannot be loaded", async () => {
    // Its own handle: whisper.cpp keeps the first VAD model that loads on a
    // context and ignores vad_model_path after that, so on the shared handle
    // this would pass or fail depending on test order.
    const fresh = new WhisperModel(MODEL_PATH);
    try {
      await expect(
        fresh.transcribe(ONE_SECOND_SILENCE, {
          vadModelPath: "/nonexistent/vad.bin",
        }),
      ).rejects.toThrow(/non-zero status/);
    } finally {
      fresh.free();
    }
  }, 30_000);

  it.skipIf(!existsSync(VAD_MODEL_PATH))(
    "returns no segments for silence when VAD is on",
    async () => {
      const tenSeconds = new Float32Array(16000 * 10);
      const segments = await m.transcribe(tenSeconds, {
        vadModelPath: VAD_MODEL_PATH,
        beamSize: 5,
      });
      expect(segments).toEqual([]);
    },
    30_000,
  );
});

describe.skipIf(READY)("addon: memory safety (skipped)", () => {
  it("skipped because addon or model is not present", () => {
    if (!HAVE_ADDON) {
      console.log(
        `Skipped: addon not built. Run \`node dist/src/cli.js build\` first.`,
      );
    }
    if (!HAVE_MODEL) {
      console.log(
        `Skipped: model not present at ${MODEL_PATH}. Run the slow integration test once to download it.`,
      );
    }
    expect(true).toBe(true);
  });
});
