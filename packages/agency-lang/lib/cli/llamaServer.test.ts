import { describe, it, expect } from "vitest";
import { spawn } from "node:child_process";
import {
  chooseLlamaServer,
  deviceFreeMiB,
  FIT_FLOOR_MIB,
  fitTargetMiB,
  llamaServerArgs,
  llamaServerLocator,
  LLAMA_SERVER_WRAPPER,
  LLAMA_SERVER_READINESS,
  readLlamaContext,
} from "./llamaServer.js";

describe("chooseLlamaServer", () => {
  const which = (found: string | null) => () => found;

  it("takes agency.json first, then the environment, then PATH", () => {
    expect(chooseLlamaServer({ agencyJson: "/a", env: "/e", which: which("/p") })).toEqual({
      path: "/a",
    });
    expect(chooseLlamaServer({ env: "/e", which: which("/p") })).toEqual({ path: "/e" });
    expect(chooseLlamaServer({ which: which("/p") })).toEqual({ path: "/p" });
  });

  it("says how to install it when none is found", () => {
    const chosen = chooseLlamaServer({ which: which(null) });
    expect("missing" in chosen && chosen.missing).toContain("brew install llama.cpp");
  });
});

describe("llamaServerLocator", () => {
  const where = { agencyJson: "/opt/llama-server" };

  it("keeps the free memory the probe read", () => {
    const locate = llamaServerLocator({
      ...where,
      probe: () => ({ fits: true, deviceFreeMiB: 18185 }),
    });
    expect(locate()).toEqual({ path: "/opt/llama-server", deviceFreeMiB: 18185 });
  });

  it("refuses a llama-server without --fit, saying to update llama.cpp", () => {
    const locate = llamaServerLocator({
      ...where,
      probe: () => ({ fits: false, deviceFreeMiB: null }),
    });
    const located = locate();
    expect("missing" in located && located.missing).toContain("brew upgrade llama.cpp");
  });

  it("probes once, and asks again after a refusal", () => {
    let probes = 0;
    let fits = false;
    const locate = llamaServerLocator({
      ...where,
      probe: () => {
        probes += 1;
        return { fits, deviceFreeMiB: null };
      },
    });
    locate();
    fits = true;
    locate();
    locate();
    expect(probes).toBe(2);
  });
});

describe("deviceFreeMiB", () => {
  it("reads the first device with free memory, past the BLAS line", () => {
    const listing = [
      "Available devices:",
      "  BLAS: Accelerate (0 MiB, 0 MiB free)",
      "  MTL0: Apple M3 (18186 MiB, 18185 MiB free)",
    ].join("\n");
    expect(deviceFreeMiB(listing)).toBe(18185);
  });

  it("is null when no device lists any", () => {
    expect(deviceFreeMiB("Available devices:\n")).toBeNull();
  });
});

describe("fitTargetMiB", () => {
  const GIB = 1024 ** 3;

  it("on shared memory, leaves llama.cpp the memory available less the reserve", () => {
    // A 24 GB Mac: llama.cpp sees 18,185 MiB; 6 GiB is available, 1 GiB kept back.
    const target = fitTargetMiB({
      deviceFreeMiB: 18185,
      availableBytes: 6 * GIB,
      reserveBytes: 1 * GIB,
      sharedMemory: true,
    });
    expect(target).toBe(18185 - 5 * 1024);
  });

  it("never asks for less than llama.cpp's own 1,024 MiB", () => {
    const target = fitTargetMiB({
      deviceFreeMiB: 196_608,
      availableBytes: 240 * GIB,
      reserveBytes: 2 * GIB,
      sharedMemory: true,
    });
    expect(target).toBe(FIT_FLOOR_MIB);
  });

  it("keeps llama.cpp's default where the GPU has memory of its own, or none is listed", () => {
    const memory = { availableBytes: 1 * GIB, reserveBytes: 1 * GIB };
    expect(fitTargetMiB({ ...memory, deviceFreeMiB: 24000, sharedMemory: false })).toBe(
      FIT_FLOOR_MIB,
    );
    expect(fitTargetMiB({ ...memory, deviceFreeMiB: null, sharedMemory: true })).toBe(
      FIT_FLOOR_MIB,
    );
  });
});

describe("llamaServerArgs", () => {
  const base = { file: "/m/model.gguf", port: 9001, maxTokens: 16384, fitTargetMiB: 2048 };

  it("starts with the model, this machine, the port, and the model's own template", () => {
    expect(llamaServerArgs(base).slice(0, 7)).toEqual([
      "-m",
      "/m/model.gguf",
      "--host",
      "127.0.0.1",
      "--port",
      "9001",
      "--jinja",
    ]);
  });

  it("leaves the context to --fit, with the margin, never below 32,768, and one slot", () => {
    const args = llamaServerArgs(base);
    expect(args).not.toContain("-c");
    expect(args.slice(7, 15)).toEqual([
      "--fit",
      "on",
      "--fit-target",
      "2048",
      "--fit-ctx",
      "32768",
      "-np",
      "1",
    ]);
  });

  it("passes a ceiling as -c", () => {
    const args = llamaServerArgs({ ...base, maxContext: 8192 });
    expect(args.slice(7, 9)).toEqual(["-c", "8192"]);
  });

  it("limits a request that names no length to --max-tokens, half of it thinking", () => {
    expect(llamaServerArgs(base).slice(-4)).toEqual(["-n", "16384", "--reasoning-budget", "8192"]);
  });
});

describe("readLlamaContext", () => {
  const answering = (status: number, body: unknown) =>
    (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;

  it("reads the context llama-server chose from /props", async () => {
    const props = { default_generation_settings: { n_ctx: 262144 } };
    expect(await readLlamaContext(9001, answering(200, props))).toBe(262144);
  });

  it("is null when /props fails or does not say", async () => {
    expect(await readLlamaContext(9001, answering(500, {}))).toBeNull();
    expect(await readLlamaContext(9001, answering(200, {}))).toBeNull();
    const down = (async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;
    expect(await readLlamaContext(9001, down)).toBeNull();
  });
});

describe("the readiness probe", () => {
  it("asks /health and waits through 503 while the model loads", () => {
    expect(LLAMA_SERVER_READINESS).toEqual({
      method: "GET",
      path: "/health",
      retryStatuses: [503],
    });
  });
});

/** A stand-in for llama-server: a Node process that runs until killed,
 *  and prints its pid so the test can watch it. */
const FOREVER = "console.log(process.pid); setInterval(() => {}, 1000)";

/** Starts the wrapper around the stand-in, as the pool starts it, and
 *  resolves with the wrapper and the stand-in's pid. */
async function startWrapped(): Promise<{
  wrapper: ReturnType<typeof spawn>;
  childPid: number;
  exited: Promise<void>;
}> {
  const wrapper = spawn(process.execPath, [LLAMA_SERVER_WRAPPER, process.execPath, "-e", FOREVER], {
    stdio: ["pipe", "pipe", "inherit"],
    env: { ...process.env, AGENCY_EXIT_WITH_PARENT: "1" },
  });
  const exited = new Promise<void>((resolve) => wrapper.on("exit", () => resolve()));
  const childPid = await new Promise<number>((resolve) => {
    wrapper.stdout!.once("data", (chunk: Buffer) => resolve(Number(chunk.toString().trim())));
  });
  return { wrapper, childPid, exited };
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("the llama-server wrapper", () => {
  it("stops llama-server when its parent goes", async () => {
    const { wrapper, childPid, exited } = await startWrapped();
    wrapper.stdin!.end();
    await exited;
    await expect.poll(() => isRunning(childPid), { timeout: 2000 }).toBe(false);
  });

  it("stops llama-server before it exits itself on SIGTERM", async () => {
    const { wrapper, childPid, exited } = await startWrapped();
    wrapper.kill("SIGTERM");
    await exited;
    expect(isRunning(childPid)).toBe(false);
  });

  it("dies from the signal that killed llama-server, so the pool can name it", async () => {
    const { wrapper, childPid } = await startWrapped();
    const how = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
      wrapper.on("exit", (code, signal) => resolve({ code, signal })),
    );
    // SIGHUP stands in for a crash: nothing in the stand-in handles it.
    process.kill(childPid, "SIGHUP");
    expect(await how).toEqual({ code: null, signal: "SIGHUP" });
  });
});
