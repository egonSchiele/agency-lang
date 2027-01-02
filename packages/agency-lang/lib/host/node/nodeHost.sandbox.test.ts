// A host's shell sandbox: when it has one, and what a sandboxed run does.
// The rows that run the real `sandbox-exec` skip off a Mac, and fail inside
// another sandbox (an agent's own shell), where `sandbox-exec` cannot nest.

import { existsSync, mkdtempSync, realpathSync, rmSync } from "fs";
import os from "os";
import path from "path";
import { afterAll, describe, expect, it } from "vitest";
import type { ShellSandbox } from "../host.js";
import { browserHost } from "../browserHost.js";
import { memoryHost } from "../memoryHost.js";
import { nodeHost } from "./nodeHost.js";
import { proxyVariables, sandboxedEnvironment } from "./nodeSubprocess.js";
import { SANDBOX_EXEC } from "./seatbelt.js";

const mac = process.platform === "darwin" && existsSync(SANDBOX_EXEC);
const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "sandbox-host-")));
// Another temp folder: the test's sandbox lets a command write only `dir`.
const outside = realpathSync(mkdtempSync(path.join(os.tmpdir(), "sandbox-host-outside-")));
const sandbox: ShellSandbox = {
  writable: [dir],
  protected: [],
  pinned: [],
  unreadable: [],
  readable: [],
  hidden: [],
  environment: { SANDBOX_TOOL_SETTING: "inside" },
  hosts: [],
  localPorts: false,
};

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

describe("a host's shell sandbox", () => {
  it("a host given no sandbox has none", () => {
    expect(nodeHost({ cwd: dir }).subprocess.sandbox()).toBeNull();
  });

  it("a host given null has none", () => {
    expect(nodeHost({ cwd: dir, sandbox: null }).subprocess.sandbox()).toBeNull();
  });

  it("has none when sandbox-exec cannot apply a profile", () => {
    const host = nodeHost({ cwd: dir, sandbox, sandboxProbe: () => false });
    expect(host.subprocess.sandbox()).toBeNull();
  });

  it("has the one it was given when the probe passes", () => {
    const host = nodeHost({ cwd: dir, sandbox, sandboxProbe: () => true });
    expect(host.subprocess.sandbox()).toEqual(sandbox);
  });

  it.skipIf(mac)("a host off the Mac has none, whatever it was given", () => {
    expect(nodeHost({ cwd: dir, sandbox }).subprocess.sandbox()).toBeNull();
  });

  it("refuses a sandboxed run when it has no sandbox", async () => {
    const host = nodeHost({ cwd: dir });
    const refusal = "This host has no shell sandbox, so the command was not run.";
    await expect(
      host.subprocess.run({ kind: "shell", script: "echo hi" }, { sandboxed: true }),
    ).rejects.toThrow(refusal);
    await expect(
      host.subprocess.start({ kind: "shell", script: "echo hi" }, { sandboxed: true }),
    ).rejects.toThrow(refusal);
  });

  it.skipIf(!mac)("runs a sandboxed command in the sandbox, and others outside", async () => {
    const host = nodeHost({ cwd: dir, sandbox });
    const blocked = await host.subprocess.run(
      { kind: "shell", script: `echo hi > ${outside}/b.txt` },
      { sandboxed: true },
    );
    expect(blocked.stderr).toContain("Operation not permitted");
    const inside = await host.subprocess.run(
      { kind: "shell", script: `echo hi > ${dir}/a.txt` },
      { sandboxed: true },
    );
    expect(inside.exitCode).toBe(0);
    const free = await host.subprocess.run({
      kind: "shell",
      script: `echo hi > ${outside}/c.txt`,
    });
    expect(free.exitCode).toBe(0);
  });

  // The site is refused before its name is looked up, so nothing here
  // reaches the network.
  it.skipIf(!mac)(
    "a sandbox with sites names the ones it refused, in the result and to the host",
    { timeout: 20_000 },
    async () => {
      const told: string[] = [];
      const host = nodeHost({
        cwd: dir,
        sandbox: { ...sandbox, hosts: ["listed.test"] },
        onSandboxBlocked: (site) => told.push(site),
      });
      const refused = await host.subprocess.run(
        { kind: "shell", script: "curl -sS -m 5 http://elsewhere.test/; echo $HTTPS_PROXY" },
        { sandboxed: true },
      );
      expect(refused.stdout).toContain("The sandbox may not reach elsewhere.test.");
      // The address carries this command's own name, which is how the
      // proxy knows the refusal was this command's.
      expect(refused.stdout).toMatch(/http:\/\/[0-9a-f]{16}:x@127\.0\.0\.1:\d+/);
      expect(refused.blockedSites).toEqual(["elsewhere.test"]);
      expect(told).toEqual(["elsewhere.test"]);
      // A command that was refused nothing says nothing.
      const quiet = await host.subprocess.run(
        { kind: "shell", script: "echo hi" },
        { sandboxed: true },
      );
      expect(quiet.blockedSites).toBeUndefined();
      expect(told).toEqual(["elsewhere.test"]);
    },
  );

  it.skipIf(!mac)("a sandbox with no sites gets no proxy", async () => {
    const host = nodeHost({ cwd: dir, sandbox });
    const ran = await host.subprocess.run(
      { kind: "shell", script: 'echo "proxy=[$HTTPS_PROXY]"' },
      { sandboxed: true, env: { PATH: process.env.PATH ?? "" } },
    );
    expect(ran.stdout).toBe("proxy=[]\n");
  });

  it("sends a sandboxed command's requests to the proxy, and its own servers past it", () => {
    expect(proxyVariables(null)).toEqual({});
    const variables = proxyVariables(4321);
    for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "https_proxy"]) {
      expect(variables[name]).toBe("http://127.0.0.1:4321");
    }
    expect(variables.NO_PROXY).toBe("localhost,127.0.0.1,::1");
    expect(variables.no_proxy).toBe(variables.NO_PROXY);
    expect(variables.NODE_USE_ENV_PROXY).toBe("1");
  });

  it.skipIf(!mac)("a sandboxed program runs in the sandbox too", async () => {
    const host = nodeHost({ cwd: dir, sandbox });
    const blocked = await host.subprocess.run(
      { kind: "program", program: "/usr/bin/touch", args: [`${outside}/d.txt`] },
      { sandboxed: true },
    );
    expect(blocked.exitCode).not.toBe(0);
    expect(existsSync(`${outside}/d.txt`)).toBe(false);
  });

  it("a sandboxed command does not get secrets from the environment", () => {
    const env = sandboxedEnvironment(
      {
        PATH: "/bin",
        HOME: "/h",
        OPENAI_API_KEY: "a",
        GITHUB_TOKEN: "b",
        aws_secret_access_key: "c",
        DB_PASSWORD: "d",
        GOOGLE_APPLICATION_CREDENTIALS: "e",
        OPENAI_APIKEY: "f",
        GITHUB_PAT: "g",
        NPM_CONFIG__AUTH: "h",
        PGPASSWORD: "i",
        DATABASE_URL: "postgres://me:hunter2@db/app",
        PLAIN_URL: "https://example.com/a",
        PATH_EXTRA: "/x",
        LANG: "en_US.UTF-8",
      },
      {},
    );
    expect(Object.keys(env).sort()).toEqual(["HOME", "LANG", "PATH", "PATH_EXTRA", "PLAIN_URL"]);
  });

  it("a sandboxed command gets the sandbox's variables over its own", () => {
    const env = sandboxedEnvironment(
      { PATH: "/bin", CLANG_MODULE_CACHE_PATH: "/Users/me/.cache/clang", OPENAI_API_KEY: "a" },
      { CLANG_MODULE_CACHE_PATH: "/cache/clang" },
    );
    expect(env).toEqual({ PATH: "/bin", CLANG_MODULE_CACHE_PATH: "/cache/clang" });
  });

  it.skipIf(!mac)("only a sandboxed command gets the sandbox's variables", async () => {
    const host = nodeHost({ cwd: dir, sandbox });
    const script = { kind: "shell" as const, script: 'echo "[$SANDBOX_TOOL_SETTING]"' };
    expect((await host.subprocess.run(script, { sandboxed: true })).stdout).toBe("[inside]\n");
    expect((await host.subprocess.run(script)).stdout).toBe("[]\n");
  });

  it("memoryHost has none unless its subprocess has one", () => {
    expect(memoryHost().subprocess.sandbox()).toBeNull();
    const withOne = nodeHost({ cwd: dir, sandbox, sandboxProbe: () => true });
    expect(memoryHost({ subprocess: withOne.subprocess }).subprocess.sandbox()).toEqual(sandbox);
  });

  it("browserHost refuses subprocesses, sandbox included", () => {
    expect(() => browserHost({}).subprocess.sandbox()).toThrow();
  });
});

describe("a host inside its own sandbox", () => {
  // `sandbox-exec` can't run inside another sandbox, so a sandboxed run has
  // to start directly. With no `sandbox-exec` on this computer, it also
  // proves that none is asked for.
  it("starts a sandboxed command directly", async () => {
    const host = nodeHost({ cwd: dir, sandbox, insideSandbox: true, sandboxProbe: () => true });
    expect(host.subprocess.sandbox()).toEqual(sandbox);
    const result = await host.subprocess.run(
      { kind: "shell", script: `echo "$SANDBOX_TOOL_SETTING"; echo in` },
      { sandboxed: true },
    );
    expect(result).toMatchObject({ exitCode: 0, stdout: "\nin\n" });
  });
});
