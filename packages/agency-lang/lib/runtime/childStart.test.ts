// What a contained child program starts with. These run anywhere: nothing
// is started. The real sandbox is tested in tests/agency-js-mac.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "fs";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgencyConfig } from "../config/config.js";
import type { ShellSandbox } from "../host/host.js";
import { nodeHost } from "../host/node/nodeHost.js";
import { SANDBOX_EXEC } from "../host/node/seatbelt.js";
import { childStart, startableProgram, type ChildStart } from "./childStart.js";
import { compiledProgram } from "./compiledProgram.js";
import { RuntimeContext } from "./state/context.js";
import { setSubprocessRunInfo } from "./subprocessRunInfo.js";

const limits = { wallClock: 1000, memory: 512 * 1024 * 1024, ipcPayload: 1000, stdout: 1000 };
/** A fake key for each place one could reach a child from. */
const KEYS = {
  environment: "key-environment",
  overrides: "key-overrides",
  model: "key-model",
  explicit: "key-explicit",
  log: "key-log",
};

let root: string;
let work: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "child-start-")));
  work = path.join(root, "work");
  mkdirSync(work);
  vi.stubEnv("TMPDIR", root);
  vi.stubEnv("AGENCY_HOME", path.join(root, "home"));
  vi.stubEnv("FAKE_API_KEY", KEYS.environment);
  vi.stubEnv("PLAIN_SETTING", "plain");
  vi.stubEnv(
    "AGENCY_CONFIG_OVERRIDES",
    JSON.stringify({ client: { apiKey: { openAi: KEYS.overrides } } }),
  );
  vi.stubEnv("AGENCY_PROVIDER_MODULES", "/app/provider.mjs");
});
afterEach(() => {
  vi.unstubAllEnvs();
  setSubprocessRunInfo({ depth: 0 });
  rmSync(root, { recursive: true, force: true });
});

function sandbox(): ShellSandbox {
  return {
    writable: [work],
    protected: [],
    pinned: [],
    unreadable: ["/"],
    readable: [work],
    hidden: [],
    environment: { TMPDIR: work },
  };
}

const withSandbox = () => nodeHost({ sandbox: sandbox(), sandboxProbe: () => true });

async function runContext(hostConfig: Partial<AgencyConfig>, host = withSandbox()) {
  const global = new RuntimeContext({
    statelogConfig: { host: "", apiKey: "", projectId: "", debugMode: false },
    smoltalkDefaults: { model: "some-model", apiKey: { openAi: KEYS.model } },
    dirname: root,
    providerModules: ["/app/provider.mjs"],
  });
  return global.createExecutionContext({ runId: "run-1", host, hostConfig });
}

function start(
  ctx: RuntimeContext<any>,
  over: { explicit?: Partial<AgencyConfig>; cwd?: string } = {},
): Promise<ChildStart> {
  return childStart({
    ctx,
    limits,
    cwd: over.cwd ?? work,
    runDir: path.join(root, "home/tmp/run-1"),
    packageRoot: path.join(root, "package"),
    explicit: over.explicit,
    parent: ctx,
    trustedModules: [],
    sessionId: "child-1",
  });
}

const contained = { sandbox: { containChildren: true } };

describe("a child with containChildren off", () => {
  it("starts as it always did", async () => {
    const plain = await start(await runContext({}));
    expect(plain.fork.execPath).toBeUndefined();
    expect(plain.fork.env).toMatchObject({ FAKE_API_KEY: KEYS.environment, AGENCY_IPC: "1" });
    // The environment's settings win over the program's own.
    expect(plain.configOverrides?.client).toMatchObject({
      apiKey: { openAi: KEYS.overrides },
      providerModules: ["/app/provider.mjs"],
    });
    expect(plain.identity.insideSandbox).toBeUndefined();
    expect(plain.writeLog).toBeNull();
  });
});

describe("a child with containChildren on", () => {
  it("starts Node inside sandbox-exec, in the folder it was given", async () => {
    const { fork, identity } = await start(await runContext(contained));
    expect(fork.execPath).toBe(SANDBOX_EXEC);
    expect(fork.execArgv).toEqual(
      expect.arrayContaining([process.execPath, "--max-old-space-size=512"]),
    );
    expect(fork.cwd).toBe(work);
    expect(identity.insideSandbox).toBe(true);
  });

  it("gets none of the host's keys, wherever one is kept", async () => {
    const ctx = await runContext({
      ...contained,
      observability: true,
      log: { host: "https://logs.test", apiKey: KEYS.log, projectId: "p" },
      client: { baseUrl: { openRouter: "https://user:secret@models.test" } },
    });
    const explicit = { client: { apiKey: { openAi: KEYS.explicit } } };
    const { fork, configOverrides, identity } = await start(ctx, { explicit });
    const sent = JSON.stringify({ env: fork.env, configOverrides, identity });
    for (const key of Object.values(KEYS)) {
      expect(sent).not.toContain(key);
    }
    expect(sent).not.toContain("provider.mjs");
    expect(sent).not.toContain("models.test");
    expect(sent).not.toContain("logs.test");
    // What is not a key still gets there.
    expect(fork.env).toMatchObject({ PLAIN_SETTING: "plain", AGENCY_IPC: "1" });
    expect(configOverrides).toMatchObject({
      client: { defaultModel: "some-model" },
      observability: true,
    });
  });

  it("gets a folder of its own, deleted when it ends", async () => {
    const first = await start(await runContext(contained));
    const second = await start(await runContext(contained));
    const folder = first.fork.env!.TMPDIR!;
    expect(second.fork.env!.TMPDIR).not.toBe(folder);
    expect(first.identity.sandbox!.writable).toEqual([work, folder]);
    first.ended();
    second.ended();
    expect(existsSync(folder)).toBe(false);
  });

  // `folder` is what one start left the child. Signs as the child would.
  const signedIn = (folder: string) => {
    vi.stubEnv("AGENCY_HOME", path.join(folder, "agency-home"));
    return compiledProgram({ success: true, moduleId: "m", code: "1" } as any, nodeHost());
  };

  it("keeps its signing key after a resume, and signs nothing its parent would run", async () => {
    const ctx = await runContext(contained);
    const before = signedIn((await start(ctx)).fork.env!.TMPDIR!);
    vi.stubEnv("AGENCY_HOME", path.join(root, "home"));
    expect(() => startableProgram(ctx, before)).toThrow("doesn't match its signature");

    const after = signedIn((await start(ctx)).fork.env!.TMPDIR!);
    expect(after.signature).toBe(before.signature);
  });

  it("is told to compile a program its parent compiled itself", async () => {
    const fromParent = compiledProgram(
      { success: true, moduleId: "m", code: "1" } as any,
      nodeHost(),
    );
    signedIn((await start(await runContext(contained))).fork.env!.TMPDIR!);
    setSubprocessRunInfo({ depth: 1, insideSandbox: true });
    const ctx = await runContext({});
    expect(() => startableProgram(ctx, fromParent)).toThrow("Pass it the source");
  });

  it("starts its own child in the sandbox it is in", async () => {
    setSubprocessRunInfo({ depth: 1, insideSandbox: true });
    vi.stubEnv("HTTP_PROXY", "http://caller:x@127.0.0.1:1");
    const { fork, identity } = await start(await runContext({}));
    expect(fork.execPath).toBeUndefined();
    expect(fork.env!.AGENCY_CONFIG_OVERRIDES).toBeUndefined();
    expect(fork.env!.HTTP_PROXY).toBe("http://caller:x@127.0.0.1:1");
    expect(fork.env!.AGENCY_HOME).toBe(path.join(fork.env!.TMPDIR!, "agency-home"));
    expect(identity.insideSandbox).toBe(true);
  });

  it("holds its model calls to nothing when they are held", async () => {
    const ctx = await runContext({
      sandbox: { containChildren: true, restrictChildModelCalls: true },
    });
    const { identity } = await start(ctx);
    expect(identity.modelCalls).toEqual({ baseUrls: [], apiKeys: [] });
  });

  it("is refused a folder its sandbox can't read", async () => {
    const ctx = await runContext(contained);
    await expect(start(ctx, { cwd: root })).rejects.toThrow("doesn't let it read that folder");
  });

  it("has its log lines written by its parent, under the parent's trace", async () => {
    const logFile = path.join(root, "log.jsonl");
    const ctx = await runContext({ ...contained, observability: true, log: { logFile } });
    const { writeLog, identity, configOverrides } = await start(ctx);
    expect(identity.sendLog).toBe(true);
    expect(JSON.stringify(configOverrides)).not.toContain(logFile);
    writeLog!({ traceId: "x", line: '{"trace_id":"forged","data":{"type":"hello"}}' });
    writeLog!({ traceId: "x", line: "not an event\nat all" });
    // `{ type: "callback", name: "onLog" }`, sent with no data.
    writeLog!(undefined);
    const lines = readFileSync(logFile, "utf8").trim().split("\n");
    expect(lines.map((line) => JSON.parse(line))).toEqual([
      { trace_id: "run-1", project_id: "", data: { type: "hello" } },
    ]);
  });

  it("logs to the file run(logFile:) named, and not to the run's own", async () => {
    const own = path.join(root, "own.jsonl");
    const ctx = await runContext({
      ...contained,
      observability: true,
      log: { logFile: path.join(root, "log.jsonl") },
    });
    const explicit = { observability: true, log: { logFile: own } };
    const { writeLog } = await start(ctx, { explicit });
    writeLog!({ traceId: "run-1", line: '{"data":{"type":"hello"}}' });
    expect(readFileSync(own, "utf8")).toContain("hello");
    expect(() => readFileSync(path.join(root, "log.jsonl"))).toThrow("ENOENT");
  });
});

describe("startableProgram", () => {
  const program = () =>
    compiledProgram({ success: true, moduleId: "m", code: "1" } as any, nodeHost());

  it("lets a program start when the host has a sandbox, or needs none", async () => {
    expect(startableProgram(await runContext(contained), program()).moduleId).toBe("m");
    expect(startableProgram(await runContext({}, nodeHost()), program()).moduleId).toBe("m");
  });

  it.each([
    ["no sandbox", () => nodeHost()],
    [
      "a sandbox this computer can't apply",
      () => nodeHost({ sandbox: sandbox(), sandboxProbe: () => false }),
    ],
  ])("refuses on a host with %s", async (_name, host) => {
    const ctx = await runContext(contained, host());
    expect(() => startableProgram(ctx, program())).toThrow("no sandbox it can put a program in");
  });

  it("refuses a program that loads a file this run doesn't trust", async () => {
    const pack = path.join(root, "pack");
    mkdirSync(pack);
    const loads = (file: string) =>
      compiledProgram(
        { success: true, moduleId: "m", code: "1", trustedModules: [file] } as any,
        nodeHost(),
      );
    const entry = { source: pack, compiled: pack };
    const ctx = await runContext({
      sandbox: { containChildren: true, trustedModules: [entry] },
    });
    expect(startableProgram(ctx, loads(path.join(pack, "a.js"))).moduleId).toBe("m");
    expect(() => startableProgram(ctx, loads("/etc/a.js"))).toThrow("It loads /etc/a.js");
    const without = await runContext(contained);
    expect(() => startableProgram(without, loads(path.join(pack, "a.js")))).toThrow(
      "not in a folder this run trusts",
    );
  });

  it("refuses a contained program that doesn't know its sandbox", async () => {
    setSubprocessRunInfo({ depth: 1, insideSandbox: true });
    const ctx = await runContext({}, nodeHost());
    expect(() => startableProgram(ctx, program())).toThrow("no sandbox it can put a program in");
  });
});
