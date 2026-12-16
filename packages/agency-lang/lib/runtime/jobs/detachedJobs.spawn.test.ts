// End to end: a real runner process, started detached, running a real
// command. Needs `make` (or `pnpm run build`) first, because the runner is
// `dist/lib/runtime/jobs/runnerMain.js`. Every test stops what it started.
import { existsSync, mkdtempSync, realpathSync, rmSync } from "fs";
import os from "os";
import path from "path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { ShellSandbox } from "../../host/host.js";
import { nodeHost } from "../../host/node/nodeHost.js";
import { canApplyProfile } from "../../host/node/seatbelt.js";
import { throwawayHome, type Throwaway } from "../../cli/spawnTestHelpers.js";
import {
  RUNNER_DIED_STOPPED,
  jobOutputSince,
  jobStatus,
  launchJob,
  requestStop,
} from "./detachedJobs.js";

const WAIT_MS = 10_000;
const POLL_MS = 100;
const TEST_MS = 60_000;

let home: Throwaway;
const savedHome = process.env.AGENCY_HOME;
const leftRunning: number[] = [];

beforeAll(() => {
  home = throwawayHome();
  process.env.AGENCY_HOME = home.dir;
});

afterEach(async () => {
  const host = nodeHost();
  for (const pid of leftRunning.splice(0)) {
    if (host.subprocess.processState(pid) === "alive") {
      await host.subprocess.stopGroup(pid);
    }
  }
});

afterAll(() => {
  if (savedHome === undefined) {
    delete process.env.AGENCY_HOME;
  } else {
    process.env.AGENCY_HOME = savedHome;
  }
  home.remove();
});

async function until<T>(read: () => Promise<T>, done: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + WAIT_MS;
  let value = await read();
  while (!done(value) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    value = await read();
  }
  return value;
}

describe("a detached job", () => {
  it(
    "runs, prints, and stops",
    async () => {
      const host = nodeHost();
      const launched = await launchJob(host, {
        command: "echo one; sleep 30",
        label: "echo",
        cwd: host.system.cwd(),
        maxMs: 60_000,
      });
      leftRunning.push(launched.runnerPid!);
      const output = await until(
        () => jobOutputSince(host, launched.id, { stdout: 0, stderr: 0 }),
        (read) => read.stdout.includes("one"),
      );
      expect(output.stdout).toBe("one\n");
      const running = await until(
        () => jobStatus(host, launched.id),
        (record) => record?.commandPid !== null,
      );
      leftRunning.push(running!.commandPid!);

      const stopped = await requestStop(host, launched.id);
      expect(stopped?.state).toBe("stopped");
      const gone = await until(
        async () => [
          host.subprocess.processState(running!.runnerPid!),
          host.subprocess.processState(running!.commandPid!),
        ],
        (states) => states.every((state) => state === "gone"),
      );
      expect(gone).toEqual(["gone", "gone"]);
    },
    TEST_MS,
  );

  it(
    "whose runner is killed is ended, and its command stopped",
    async () => {
      const host = nodeHost();
      const launched = await launchJob(host, {
        command: "sleep 30",
        label: "sleep",
        cwd: host.system.cwd(),
        maxMs: 60_000,
      });
      leftRunning.push(launched.runnerPid!);
      const running = await until(
        () => jobStatus(host, launched.id),
        (record) => record?.commandPid !== null,
      );
      const commandPid = running!.commandPid!;
      leftRunning.push(commandPid);

      process.kill(launched.runnerPid!, "SIGKILL");
      const ended = await until(
        () => jobStatus(host, launched.id),
        (record) => record?.state !== "running",
      );
      expect(ended).toMatchObject({ state: "ended", note: RUNNER_DIED_STOPPED });
      const commandState = await until(
        async () => host.subprocess.processState(commandPid),
        (state) => state === "gone",
      );
      expect(commandState).toBe("gone");
    },
    TEST_MS,
  );
});

// The runner is a process of its own and builds its host from the job's
// record. Only a real run shows that the sandbox in the record reaches the
// command. Mac only, and not inside another sandbox, where none can nest.
describe.skipIf(!canApplyProfile())("a detached job with a sandbox", () => {
  const inside = realpathSync(mkdtempSync(path.join(os.tmpdir(), "job-sandbox-in-")));
  const outside = realpathSync(mkdtempSync(path.join(os.tmpdir(), "job-sandbox-out-")));
  const sandbox: ShellSandbox = {
    writable: [inside],
    protected: [],
    pinned: [],
    unreadable: [],
    readable: [],
    hidden: [],
    environment: { npm_config_before: "2026-12-08T12:00:00.000Z" },
    hosts: ["listed.test"],
    localPorts: false,
    packageAgeDays: 7,
  };

  afterAll(() => {
    rmSync(inside, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });

  async function ended(command: string) {
    const host = nodeHost();
    const launched = await launchJob(host, {
      command,
      label: "sandboxed",
      cwd: inside,
      maxMs: 60_000,
      sandbox,
    });
    leftRunning.push(launched.runnerPid!);
    const record = await until(
      () => jobStatus(host, launched.id),
      (current) => current?.state !== "running",
    );
    const output = await jobOutputSince(host, launched.id, { stdout: 0, stderr: 0 });
    return { record, output };
  }

  it(
    "writes inside its folder and cannot write outside it",
    async () => {
      const wrote = await ended(`echo hi > ${inside}/a.txt`);
      expect(wrote.record).toMatchObject({ state: "ended", exitCode: 0, note: "" });
      expect(existsSync(`${inside}/a.txt`)).toBe(true);

      const refused = await ended(`echo hi > ${outside}/b.txt`);
      expect(refused.record?.exitCode).not.toBe(0);
      expect(refused.output.stderr).toContain("Operation not permitted");
      expect(existsSync(`${outside}/b.txt`)).toBe(false);
      // The reader learns it was the sandbox, and how to start it outside.
      expect(refused.record?.note).toContain("This command ran in a sandbox.");
      expect(refused.record?.note).toContain("start the job again with outsideSandbox");
    },
    TEST_MS,
  );

  // The site is refused before its name is looked up, so nothing here
  // reaches the network. The runner's own proxy does the refusing.
  it(
    "is refused a site that is not on its list, and its note names the site",
    async () => {
      const { record, output } = await ended("curl -sS -m 5 http://elsewhere.test/; exit 1");
      expect(output.stdout).toContain("The sandbox may not reach elsewhere.test.");
      expect(record?.note).toContain("The sandbox blocked elsewhere.test");
      // The starter's `onSandboxBlocked` never hears of it: the record does.
      expect(record?.blockedSites).toEqual(["elsewhere.test"]);
    },
    TEST_MS,
  );

  // A job's package tools must get the age rule as a foreground command's
  // do, and the record must read back with the field in it.
  it(
    "gives its command the sandbox's variables, and says the package age when it fails",
    async () => {
      const { record, output } = await ended("echo before=$npm_config_before; exit 1");
      expect(output.stdout).toContain("before=2026-12-08T12:00:00.000Z");
      expect(record?.sandbox?.packageAgeDays).toBe(7);
      expect(record?.note).toContain("A new package version must be 7 days old");
    },
    TEST_MS,
  );
});
