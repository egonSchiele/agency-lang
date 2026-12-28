import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { MAX_COMMAND_BYTES, runCommandInSpawn } from "./spawnRunner.js";
import type { RunLimits } from "@/runtime/ipc.js";

const LIMITS: RunLimits = {
  wallClock: 10_000,
  memory: 256 * 1024 * 1024,
  ipcPayload: 1024,
  stdout: 1024 * 1024,
};

const dirs: string[] = [];
afterEach(() => {
  // Raw rmSync: mkdtemp paths sit outside any project root, which safeDelete
  // refuses by design. Same reasoning as runArtifacts.ts.
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function tmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "spawnrunner-"));
  dirs.push(d);
  return d;
}

function base(
  overrides: Partial<Parameters<typeof runCommandInSpawn>[0]>,
): Parameters<typeof runCommandInSpawn>[0] {
  return {
    argv: ["node", "-e", ""],
    cwd: tmp(),
    statelogPath: "/tmp/unused-statelog.jsonl",
    traceId: "trace-test",
    pipeOutput: false,
    limits: LIMITS,
    maxCostUsd: 50,
    ...overrides,
  };
}

describe("runCommandInSpawn", () => {
  it("spawns in the workdir with the statelog handoff and trace id in the env", async () => {
    const cwd = tmp();
    const outFile = path.join(cwd, "probe.json");
    const script = `require("fs").writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({
      cwd: process.cwd(),
      overrides: process.env.AGENCY_CONFIG_OVERRIDES,
      traceId: process.env.AGENCY_TRACE_ID,
      nodeOptions: process.env.NODE_OPTIONS,
    }))`;

    const result = await runCommandInSpawn(
      base({ argv: ["node", "-e", script], cwd, statelogPath: "/x/statelog.jsonl" }),
    );

    expect(result).toEqual({ ok: true });
    const probe = JSON.parse(fs.readFileSync(outFile, "utf8"));
    expect(fs.realpathSync(probe.cwd)).toBe(fs.realpathSync(cwd));
    expect(JSON.parse(probe.overrides)).toEqual({
      observability: true,
      log: { logFile: "/x/statelog.jsonl" },
    });
    expect(probe.traceId).toBe("trace-test");
    expect(probe.nodeOptions).toContain("--max-old-space-size=256");
  });

  it("drains large output without blocking, even when not piping", async () => {
    // ~1 MB to stdout: an unread pipe would block at ~64 KB and time out.
    const script = `const chunk = "x".repeat(65536); for (let i = 0; i < 16; i++) process.stdout.write(chunk);`;
    const result = await runCommandInSpawn(base({ argv: ["node", "-e", script] }));
    expect(result).toEqual({ ok: true });
  });

  it("kills on wall clock and names the limit plus the interactive hint", async () => {
    const result = await runCommandInSpawn(
      base({
        argv: ["node", "-e", "setTimeout(() => {}, 60000)"],
        limits: { ...LIMITS, wallClock: 300 },
      }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errorMessage).toMatch(/wall clock limit exceeded/);
      expect(result.errorMessage).toMatch(/one-shot/);
    }
  });

  it("names the missing executable on ENOENT", async () => {
    const result = await runCommandInSpawn(
      base({ argv: ["definitely-not-a-real-binary-xyz", "arg"] }),
    );
    expect(result).toEqual({
      ok: false,
      errorMessage: `command not found: "definitely-not-a-real-binary-xyz"`,
    });
  });

  it("rejects an oversized substituted command before spawning", async () => {
    const result = await runCommandInSpawn(
      base({ argv: ["node", "-e", "x".repeat(MAX_COMMAND_BYTES + 1)] }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errorMessage).toMatch(/over the .*-byte cap/);
  });

  it("maps a non-zero exit to an error carrying the stderr tail", async () => {
    const result = await runCommandInSpawn(
      base({
        argv: ["node", "-e", `process.stderr.write("boom detail"); process.exit(3)`],
      }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errorMessage).toMatch(/exited with code 3/);
      expect(result.errorMessage).toMatch(/boom detail/);
    }
  });

  it("wall clock kills the whole process TREE — a grandchild holding the pipes must not outlive the limit", async () => {
    // The observed escape: the command is a CLI wrapper whose grandchild
    // does the work with inherited stdio. Killing only the wrapper left the
    // grandchild running (and spending) for 8 more minutes, pipes open,
    // settle never firing until Ctrl-C. Group-kill closes the hole: this
    // settles at ~wallClock, not at the grandchild's 60s sleep.
    const script = `
      const { spawn } = require("child_process");
      const grandchild = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "inherit" });
      grandchild.on("exit", () => process.exit(0));
    `;
    const startedAt = Date.now();
    const result = await runCommandInSpawn(
      base({
        argv: ["node", "-e", script],
        limits: { ...LIMITS, wallClock: 500 },
      }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errorMessage).toMatch(/wall clock limit exceeded/);
    // settled promptly after the limit (grace is 5s; the sleep was 60s)
    expect(Date.now() - startedAt).toBeLessThan(10_000);
  }, 15_000);

  it("kills a run whose statelog cost passes the cap, naming the spend", async () => {
    const cwd = tmp();
    const statelogPath = path.join(cwd, "statelog.jsonl");
    // The child writes two promptCompletion events ($0.30 + $0.40 > $0.50 cap)
    // to its statelog, then sleeps; the tailer must catch it and kill. The
    // lines carry the full wire envelope — the tailer parses with the real
    // statelog parser, which rejects envelope-less lines.
    const script = `
      const fs = require("fs");
      const line = (c) => JSON.stringify({ trace_id: "t", data: { type: "promptCompletion", timestamp: "0", cost: { totalCost: c } } }) + "\\n";
      fs.appendFileSync(${JSON.stringify(statelogPath)}, line(0.3));
      fs.appendFileSync(${JSON.stringify(statelogPath)}, line(0.4));
      setTimeout(() => {}, 30000);
    `;
    const result = await runCommandInSpawn(
      base({
        argv: ["node", "-e", script],
        cwd,
        statelogPath,
        maxCostUsd: 0.5,
      }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errorMessage).toMatch(/cost cap exceeded: \$0\.70 spent, cap \$0\.50/);
    }
  }, 15_000);

  it("one shared signal listener however many commands run, and none once they settle", async () => {
    // Per-run listeners under -n 10 tripped MaxListenersExceededWarning,
    // which printed into the status board's in-place repaint and smeared it.
    await runCommandInSpawn(base({ argv: ["node", "-e", "1"] }));
    const idle = process.listenerCount("SIGINT");
    const runs = Array.from({ length: 12 }, () =>
      runCommandInSpawn(base({ argv: ["node", "-e", "setTimeout(() => {}, 100)"] })),
    );
    expect(process.listenerCount("SIGINT")).toBe(idle + 1);
    expect(process.listenerCount("exit")).toBeLessThanOrEqual(process.getMaxListeners());
    await Promise.all(runs);
    expect(process.listenerCount("SIGINT")).toBe(idle);
  });

  it("a child in its own process group does not hold up the time limit", async () => {
    // The group kill misses it and it holds the output pipes, so waiting for
    // them to close would wait for the whole 20 seconds.
    const script = `
      const { spawn } = require("child_process");
      const child = spawn("sleep", ["20"], { detached: true, stdio: "inherit" });
      require("fs").writeFileSync("child.pid", String(child.pid));
      setInterval(() => {}, 1000);
    `;
    const cwd = tmp();
    const startedAt = Date.now();
    const result = await runCommandInSpawn(
      base({ argv: ["node", "-e", script], cwd, limits: { ...LIMITS, wallClock: 1_000 } }),
    );
    const tookMs = Date.now() - startedAt;
    process.kill(Number(fs.readFileSync(path.join(cwd, "child.pid"), "utf8")), "SIGKILL");

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errorMessage).toMatch(/wall clock limit exceeded/);
    }
    expect(tookMs).toBeLessThan(10_000);
  }, 25_000);

  it("a command that finished is a success, and what it left running is killed", async () => {
    const cwd = tmp();
    const result = await runCommandInSpawn(
      base({
        argv: ["sh", "-c", "sleep 30 & echo $! > child.pid; echo done"],
        cwd,
        limits: { ...LIMITS, wallClock: 4_000 },
      }),
    );
    expect(result).toEqual({ ok: true });

    const pid = Number(fs.readFileSync(path.join(cwd, "child.pid"), "utf8"));
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(/ESRCH/));
  }, 10_000);

  it("a command that failed keeps its own exit code when it leaves something running", async () => {
    const result = await runCommandInSpawn(
      base({
        argv: ["sh", "-c", "sleep 30 & exit 7"],
        limits: { ...LIMITS, wallClock: 4_000 },
      }),
    );
    expect(result).toEqual({ ok: false, errorMessage: "command exited with code 7" });
  }, 10_000);
});
