import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";

// Mock the compile, to avoid needing the full pipeline, and chokidar. Use
// vi.hoisted so mocks are available in the hoisted vi.mock factories.
const { mockOn, mockClose, mockWatch, mockCompile } = vi.hoisted(() => {
  const mockOn = vi.fn().mockReturnThis();
  const mockClose = vi.fn().mockResolvedValue(undefined);
  const mockWatch = vi.fn(() => ({
    on: mockOn,
    close: mockClose,
  }));
  return { mockOn, mockClose, mockWatch, mockCompile: vi.fn() };
});
vi.mock("@/compiler/buildSession.js", () => ({
  createBuildSession: () => ({ compile: mockCompile }),
}));
vi.mock("chokidar", () => ({
  default: { watch: mockWatch },
  watch: mockWatch,
}));

import { watchAndCompile } from "./watch.js";
import chokidar from "chokidar";

describe("watchAndCompile", () => {
  let tmpDir: string;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.resetAllMocks();
    mockOn.mockReturnThis();
    mockClose.mockResolvedValue(undefined);
    mockWatch.mockReturnValue({ on: mockOn, close: mockClose });
    mockCompile.mockReturnValue({ ok: true, scriptPath: null });
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agency-watch-test-"));
    fs.writeFileSync(path.join(tmpDir, "test.agency"), "node main() {}");
  });

  afterEach(() => {
    vi.useRealTimers();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("should do an initial compile of all inputs", async () => {
    await watchAndCompile({}, [tmpDir], { ts: false });

    expect(mockCompile).toHaveBeenCalledWith({}, { entries: [tmpDir], ts: false });
  });

  it("should set up a chokidar watcher on inputs", async () => {
    await watchAndCompile({}, [tmpDir], { ts: false });

    expect(chokidar.watch).toHaveBeenCalledWith(
      [tmpDir],
      expect.objectContaining({
        ignored: expect.any(Function),
        ignoreInitial: true,
      }),
    );
  });

  it("should filter to only .agency files", async () => {
    await watchAndCompile({}, [tmpDir], { ts: false });

    const call = vi.mocked(chokidar.watch).mock.calls[0];
    const ignored = call[1]!.ignored as (path: string, stats?: fs.Stats) => boolean;

    // Directories should NOT be ignored (so we recurse into them)
    expect(ignored("src/", { isFile: () => false } as fs.Stats)).toBe(false);

    // .agency files should NOT be ignored
    expect(ignored("test.agency", { isFile: () => true } as fs.Stats)).toBe(false);

    // Non-.agency files SHOULD be ignored
    expect(ignored("test.js", { isFile: () => true } as fs.Stats)).toBe(true);
  });

  it("should recompile on change events", async () => {
    await watchAndCompile({}, [tmpDir], { ts: false });

    // Find the 'change' handler
    const changeCall = mockOn.mock.calls.find((c) => c[0] === "change");
    expect(changeCall).toBeDefined();
    const changeHandler = changeCall![1];

    // Simulate a change event
    mockCompile.mockClear();
    changeHandler("test.agency");
    vi.advanceTimersByTime(150);

    expect(mockCompile).toHaveBeenCalledWith({}, { entries: ["test.agency"], ts: false });
  });

  it("should recompile on add events", async () => {
    await watchAndCompile({}, [tmpDir], { ts: false });

    const addCall = mockOn.mock.calls.find((c) => c[0] === "add");
    expect(addCall).toBeDefined();
    const addHandler = addCall![1];

    mockCompile.mockClear();
    addHandler("new-file.agency");
    vi.advanceTimersByTime(150);

    expect(mockCompile).toHaveBeenCalledWith({}, { entries: ["new-file.agency"], ts: false });
  });

  it("prints a failed compile and recompiles on the next change", async () => {
    await watchAndCompile({}, [tmpDir], { ts: false });
    const changeHandler = mockOn.mock.calls.find((c) => c[0] === "change")![1];
    const printed = vi.spyOn(console, "error").mockImplementation(() => {});
    const said = vi.spyOn(console, "log").mockImplementation(() => {});

    mockCompile.mockReturnValue({ ok: false, errors: ["bad.agency:1:1 - error: nope"] });
    changeHandler("bad.agency");
    vi.advanceTimersByTime(150);
    expect(printed).toHaveBeenCalledWith("bad.agency:1:1 - error: nope");
    expect(said).not.toHaveBeenCalled();

    mockCompile.mockReturnValue({ ok: true, scriptPath: "bad.js" });
    changeHandler("bad.agency");
    vi.advanceTimersByTime(150);
    expect(said).toHaveBeenCalledWith(expect.stringContaining("Recompiled bad.agency"));
  });

  it("starts the watcher when the first compile fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    mockCompile.mockReturnValue({ ok: false, errors: ["nope"] });
    await watchAndCompile({}, [tmpDir], { ts: false });
    expect(mockWatch).toHaveBeenCalled();
    expect(mockOn).toHaveBeenCalledWith("change", expect.any(Function));
  });

  it("should return a close function", async () => {
    const close = await watchAndCompile({}, [tmpDir], { ts: false });

    await close();
    expect(mockClose).toHaveBeenCalled();
  });
});
