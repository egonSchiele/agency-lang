import { describe, it, expect } from "vitest";
import { spawn } from "node:child_process";
import {
  chooseLlamaServer,
  llamaServerArgs,
  LLAMA_SERVER_WRAPPER,
  LLAMA_SERVER_READINESS,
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

describe("llamaServerArgs", () => {
  it("starts with the model, this machine, the port, and the model's own template", () => {
    expect(
      llamaServerArgs({ file: "/m/model.gguf", port: 9001, maxTokens: 16384 }).slice(0, 7),
    ).toEqual(["-m", "/m/model.gguf", "--host", "127.0.0.1", "--port", "9001", "--jinja"]);
  });
});

describe("llamaServerArgs, context and slots", () => {
  it("gives one slot the context in-process llama.cpp gets, so memory is known", () => {
    const args = llamaServerArgs({ file: "/m/model.gguf", port: 9001, maxTokens: 16384 });
    expect(args.slice(7, 11)).toEqual(["-c", "32768", "-np", "1"]);
  });
});

describe("llamaServerArgs, reply length and thinking", () => {
  it("limits a request that names no length to --max-tokens, half of it thinking", () => {
    const args = llamaServerArgs({ file: "/m/model.gguf", port: 9001, maxTokens: 16384 });
    expect(args.slice(11)).toEqual(["-n", "16384", "--reasoning-budget", "8192"]);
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
