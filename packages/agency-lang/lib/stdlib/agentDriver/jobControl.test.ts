import { describe, expect, it } from "vitest";
import { memoryHost, type MemoryHost } from "../../host/memoryHost.js";
import { FakeClock } from "../../runtime/clock.js";
import type { HeldJob } from "../../runtime/jobs/heldJobs.js";
import { jobDir, writeRecord, type JobRecord } from "../../runtime/jobs/jobRecord.js";
import { scriptedSubprocess } from "../../runtime/jobs/__tests__/scriptedSubprocess.js";
import {
  machineJob,
  machineJobOutput,
  machineJobs,
  removeEndedMachineJobs,
  sessionJobOutput,
  stopMachineJob,
} from "./jobControl.js";

const HOME = "/home/me/.agency";
const TOKEN = "token-1";
const START = { stdout: 0, stderr: 0 };
const NO_CAP = 1000;

function record(id: string, overrides: Partial<JobRecord> = {}): JobRecord {
  return {
    version: 1,
    id,
    kind: "shell",
    label: "sleep",
    command: "sleep 30",
    cwd: "/work",
    maxMs: 60_000,
    state: "running",
    exitCode: null,
    note: "",
    startedAt: 1000,
    endedAt: null,
    runnerPid: 500,
    runnerStartedAt: 1_000_000,
    commandPid: 501,
    commandStartedAt: 1_000_000,
    token: TOKEN,
    ...overrides,
  };
}

function held(id: string, token: string = TOKEN): HeldJob {
  return {
    handle: { id, kind: "shell", label: "sleep", startedAt: 1000 },
    read: { stdout: 0, stderr: 0 },
    finalRead: false,
    token,
  };
}

function setUp() {
  const scripted = scriptedSubprocess();
  const host = memoryHost({
    variables: { AGENCY_HOME: HOME },
    subprocess: scripted.subprocess,
    clock: new FakeClock(),
  });
  return { host, scripted };
}

async function place(host: MemoryHost, rec: JobRecord, stdout: string = ""): Promise<void> {
  const dir = jobDir(host, rec.id);
  await host.files.mkdir(await host.files.root("/"), dir.slice(1));
  await writeRecord(host, dir, rec);
  host.state.files[`${dir}/stdout.log`] = new TextEncoder().encode(stdout);
}

/** Every file under the jobs folder, with its bytes as text. */
function snapshot(host: MemoryHost): Record<string, string> {
  const files: Record<string, string> = {};
  for (const [name, bytes] of Object.entries(host.state.files)) {
    if (name.startsWith(`${HOME}/jobs/`)) {
      files[name] = new TextDecoder().decode(bytes);
    }
  }
  return files;
}

describe("sessionJobOutput", () => {
  it("reads a held job in pieces no longer than the cap, and changes no file", async () => {
    const { host } = setUp();
    await place(host, record("job-000001"), "one\ntwo\n");
    const jobs = [held("job-000001")];
    const before = snapshot(host);
    const first = await sessionJobOutput({
      host,
      jobs,
      id: "job-000001",
      from: START,
      maxChars: 4,
    });
    expect(first).toEqual({
      kind: "output",
      output: { stdout: "one\n", stderr: "", positions: { stdout: 4, stderr: 0 } },
    });
    const second = await sessionJobOutput({
      host,
      jobs,
      id: "job-000001",
      from: { stdout: 4, stderr: 0 },
      maxChars: 4,
    });
    expect(second).toEqual({
      kind: "output",
      output: { stdout: "two\n", stderr: "", positions: { stdout: 8, stderr: 0 } },
    });
    expect(snapshot(host)).toEqual(before);
    // The run's own read position is in the held job, which is untouched.
    expect(jobs[0]!.read).toEqual({ stdout: 0, stderr: 0 });
  });

  it("refuses a job the session does not hold, and names the ones it does", async () => {
    const { host } = setUp();
    await place(host, record("job-000001"), "secret\n");
    await place(host, record("job-000002"), "mine\n");
    const result = await sessionJobOutput({
      host,
      jobs: [held("job-000002")],
      id: "job-000001",
      from: START,
      maxChars: NO_CAP,
    });
    expect(result).toEqual({
      kind: "notHeld",
      message: "There is no job job-000001 in this session. Its jobs are job-000002.",
    });
  });

  it("returns nothing for a held id whose token is not the record's", async () => {
    const { host } = setUp();
    await place(host, record("job-000001"), "secret\n");
    const result = await sessionJobOutput({
      host,
      jobs: [held("job-000001", "another-token")],
      id: "job-000001",
      from: START,
      maxChars: NO_CAP,
    });
    expect(result).toEqual({
      kind: "output",
      output: { stdout: "", stderr: "", positions: START },
    });
  });
});

describe("machineJobs", () => {
  it("lists every job newest first, without its token or its process ids", async () => {
    const { host } = setUp();
    await place(host, record("job-000001", { startedAt: 1000 }));
    await place(
      host,
      record("job-000002", { startedAt: 2000, state: "ended", exitCode: 1, endedAt: 3000 }),
    );
    const jobs = await machineJobs(host);
    expect(jobs).toEqual([
      {
        id: "job-000002",
        label: "sleep",
        command: "sleep 30",
        cwd: "/work",
        maxMs: 60_000,
        state: "ended",
        status: "exit 1",
        exitCode: 1,
        note: "",
        startedAt: 2000,
        endedAt: 3000,
      },
      {
        id: "job-000001",
        label: "sleep",
        command: "sleep 30",
        cwd: "/work",
        maxMs: 60_000,
        state: "running",
        status: "running",
        exitCode: null,
        note: "",
        startedAt: 1000,
        endedAt: null,
      },
    ]);
    expect(JSON.stringify(jobs)).not.toContain(TOKEN);
  });

  it("ends a job whose runner is gone, as any reader does", async () => {
    const { host, scripted } = setUp();
    await place(host, record("job-000001"));
    scripted.states[500] = "gone";
    const jobs = await machineJobs(host);
    expect(jobs[0]!.state).toBe("ended");
    expect(scripted.stopped).toEqual([501]);
  });
});

describe("machineJob", () => {
  it("returns null for text that is not a job id, and for an id with no folder", async () => {
    const { host } = setUp();
    expect(await machineJob(host, "../../x")).toBeNull();
    expect(await machineJob(host, "job-0000ff")).toBeNull();
  });

  // The job's runner is another process, so a front-end learns the
  // sites the sandbox refused a job from here and nowhere else.
  it("carries the sites the sandbox refused the job, and nothing when it refused none", async () => {
    const { host } = setUp();
    const ended = { state: "ended", exitCode: 1, endedAt: 3000 } as const;
    await place(host, record("job-000001", { ...ended, blockedSites: ["github.com"] }));
    await place(host, record("job-000002", ended));
    expect((await machineJob(host, "job-000001"))?.blockedSites).toEqual(["github.com"]);
    expect(await machineJob(host, "job-000002")).not.toHaveProperty("blockedSites");
  });
});

describe("machineJobOutput", () => {
  it("reads any job's output, up to the cap", async () => {
    const { host } = setUp();
    await place(host, record("job-000001"), "one\ntwo\n");
    const output = await machineJobOutput({ host, id: "job-000001", from: START, maxChars: 4 });
    expect(output).toEqual({ stdout: "one\n", stderr: "", positions: { stdout: 4, stderr: 0 } });
  });

  it("returns null for text that is not a job id, and for an id with no folder", async () => {
    const { host } = setUp();
    const notAnId = await machineJobOutput({ host, id: "../../x", from: START, maxChars: NO_CAP });
    expect(notAnId).toBeNull();
    const noFolder = await machineJobOutput({
      host,
      id: "job-0000ff",
      from: START,
      maxChars: NO_CAP,
    });
    expect(noFolder).toBeNull();
  });
});

describe("a page size that is not a whole number above zero", () => {
  it("is refused by both readers", async () => {
    const { host } = setUp();
    await place(host, record("job-000001"), "one\n");
    const jobs = [held("job-000001")];
    await expect(
      sessionJobOutput({ host, jobs, id: "job-000001", from: START, maxChars: 0 }),
    ).rejects.toThrow("maxChars");
    await expect(
      machineJobOutput({ host, id: "job-000001", from: START, maxChars: Number.NaN }),
    ).rejects.toThrow("maxChars");
  });
});

describe("stopMachineJob", () => {
  it("returns a job that had already ended as it is, and writes no stop file", async () => {
    const { host } = setUp();
    await place(host, record("job-000001", { state: "ended", exitCode: 0, endedAt: 10 }));
    const before = snapshot(host);
    const job = await stopMachineJob(host, "job-000001");
    expect(job?.status).toBe("exit 0");
    expect(snapshot(host)).toEqual(before);
  });

  it("returns null for text that is not a job id, and for an id with no folder", async () => {
    const { host } = setUp();
    expect(await stopMachineJob(host, "../../x")).toBeNull();
    expect(await stopMachineJob(host, "job-0000ff")).toBeNull();
  });
});

describe("removeEndedMachineJobs", () => {
  it("removes ended folders and leaves a running one", async () => {
    const { host } = setUp();
    await place(host, record("job-000001"));
    await place(host, record("job-000002", { state: "ended", exitCode: 0, endedAt: 10 }));
    expect(await removeEndedMachineJobs(host)).toEqual(["job-000002"]);
    expect((await machineJobs(host)).map((job) => job.id)).toEqual(["job-000001"]);
  });
});
