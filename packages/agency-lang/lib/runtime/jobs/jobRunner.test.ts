import { describe, expect, it } from "vitest";
import type { ShellSandbox } from "../../host/host.js";
import { memoryHost } from "../../host/memoryHost.js";
import { FakeClock } from "../clock.js";
import {
  CLAIM_FILE,
  JOB_OUTPUT_CAP_BYTES,
  RECORD_FILE,
  STDERR_FILE,
  STDOUT_FILE,
  STOP_FILE,
  readRecord,
  writeRecord,
  type JobRecord,
} from "./jobRecord.js";
import { runJob } from "./jobRunner.js";
import { SCRIPTED_START_TIME, scriptedSubprocess, settle } from "./__tests__/scriptedSubprocess.js";

const HOME = "/home/me/.agency";
const DIR = `${HOME}/jobs/job-3fa9c1`;
const POLL_MS = 250;
const RUNNER_PID = 4242;

function record(overrides: Partial<JobRecord> = {}): JobRecord {
  return {
    version: 1,
    id: "job-3fa9c1",
    kind: "shell",
    label: "the label",
    command: "make all",
    cwd: "/work",
    maxMs: 60_000,
    state: "running",
    exitCode: null,
    note: "",
    startedAt: 1000,
    endedAt: null,
    runnerPid: null,
    runnerStartedAt: null,
    commandPid: null,
    commandStartedAt: null,
    token: "token-1",
    ...overrides,
  };
}

async function setUp(overrides: Partial<JobRecord> = {}, files: Record<string, string> = {}) {
  const scripted = scriptedSubprocess();
  const clock = new FakeClock();
  const host = memoryHost({
    variables: { AGENCY_HOME: HOME },
    files: { [`${DIR}/.keep`]: "", ...files },
    subprocess: scripted.subprocess,
    clock,
    processId: RUNNER_PID,
  });
  await writeRecord(host, DIR, record(overrides));
  const text = (name: string) => {
    const bytes = host.state.files[`${DIR}/${name}`];
    return bytes === undefined ? undefined : new TextDecoder().decode(bytes);
  };
  const poll = async () => {
    clock.advance(POLL_MS);
    await settle();
  };
  return { scripted, clock, host, text, poll, read: () => readRecord(host, DIR) };
}

describe("runJob", () => {
  it("copies output to the two files as it arrives", async () => {
    const job = await setUp();
    const done = runJob(job.host, DIR, POLL_MS);
    await settle();
    const [child] = job.scripted.children;
    child.stdout += "a";
    await job.poll();
    expect(job.text(STDOUT_FILE)).toBe("a");
    child.stdout += "b";
    await job.poll();
    expect(job.text(STDOUT_FILE)).toBe("ab");
    expect(job.text(STDERR_FILE)).toBe("");
    child.finish();
    await done;
  });

  it("starts the command with the record's folder, limit, and cap", async () => {
    const job = await setUp();
    const done = runJob(job.host, DIR, POLL_MS);
    await settle();
    const [child] = job.scripted.children;
    expect(child.command).toEqual({ kind: "shell", script: "make all" });
    expect(child.options.cwd).toBe("/work");
    expect(child.options.timeoutMs).toBe(60_000);
    expect(child.options.maxOutputBytes).toBe(JOB_OUTPUT_CAP_BYTES);
    child.finish();
    await done;
  });

  it("writes the ending when the command exits", async () => {
    const job = await setUp();
    const done = runJob(job.host, DIR, POLL_MS);
    await settle();
    const [child] = job.scripted.children;
    child.stdout = "last words\n";
    child.finish({ exitCode: 3 });
    await done;
    const after = await job.read();
    expect(after).toMatchObject({ state: "ended", exitCode: 3, note: "" });
    expect(after?.endedAt).toBe(job.clock.wallTime());
    expect(job.text(STDOUT_FILE)).toBe("last words\n");
  });

  describe("a job with a sandbox in its record", () => {
    const sandbox: ShellSandbox = {
      writable: ["/work"],
      protected: [],
      pinned: [],
      unreadable: [],
      readable: [],
      hidden: [],
      environment: {},
      hosts: ["registry.npmjs.org"],
      localPorts: false,
    };

    it("starts its command in the sandbox, and a job with none starts it outside", async () => {
      const inside = await setUp({ sandbox });
      const insideDone = runJob(inside.host, DIR, POLL_MS);
      await settle();
      expect(inside.scripted.children[0].options.sandboxed).toBe(true);
      inside.scripted.children[0].finish();
      await insideDone;

      const outside = await setUp();
      const outsideDone = runJob(outside.host, DIR, POLL_MS);
      await settle();
      expect(outside.scripted.children[0].options.sandboxed).toBe(false);
      outside.scripted.children[0].finish();
      await outsideDone;
    });

    // A job returns "started" at once and fails later, in its log, where a
    // foreground command's sandbox note never appears.
    it("says in its note that it ran in the sandbox, and how to start it outside, when it fails", async () => {
      const job = await setUp({ sandbox });
      const done = runJob(job.host, DIR, POLL_MS);
      await settle();
      job.scripted.children[0].finish({ exitCode: 1 });
      await done;
      const note = (await job.read())?.note ?? "";
      expect(note).toContain("This command ran in a sandbox.");
      expect(note).toContain("It reaches only these sites: registry.npmjs.org");
      expect(note).toContain("start the job again with outsideSandbox set to the reason");
    });

    it("names a site the proxy refused, and says not to leave the sandbox for it", async () => {
      const job = await setUp({ sandbox });
      const done = runJob(job.host, DIR, POLL_MS);
      await settle();
      job.scripted.children[0].finish({ exitCode: 1, blockedSites: ["github.com"] });
      await done;
      const record = await job.read();
      const note = record?.note ?? "";
      expect(note).toContain("The sandbox blocked github.com");
      expect(note.indexOf("The sandbox blocked")).toBeLessThan(note.indexOf("This command ran"));
      // The runner's host is another process, so its `onSandboxBlocked`
      // reaches no one. The record is how the starter learns the site.
      expect(record?.blockedSites).toEqual(["github.com"]);
    });

    it("keeps the sites a job that succeeded was refused, and has none otherwise", async () => {
      const refused = await setUp({ sandbox });
      const refusedDone = runJob(refused.host, DIR, POLL_MS);
      await settle();
      refused.scripted.children[0].finish({ exitCode: 0, blockedSites: ["github.com"] });
      await refusedDone;
      expect((await refused.read())?.blockedSites).toEqual(["github.com"]);

      const fine = await setUp({ sandbox });
      const fineDone = runJob(fine.host, DIR, POLL_MS);
      await settle();
      fine.scripted.children[0].finish({ exitCode: 1 });
      await fineDone;
      expect(await fine.read()).not.toHaveProperty("blockedSites");
    });

    it("adds nothing to a job that succeeded, or that was stopped", async () => {
      const fine = await setUp({ sandbox });
      const fineDone = runJob(fine.host, DIR, POLL_MS);
      await settle();
      fine.scripted.children[0].finish({ exitCode: 0 });
      await fineDone;
      expect((await fine.read())?.note).toBe("");

      const stopped = await setUp({ sandbox });
      const stoppedDone = runJob(stopped.host, DIR, POLL_MS);
      await settle();
      stopped.scripted.children[0].finish({ exitCode: null, aborted: true });
      await stoppedDone;
      expect(await stopped.read()).toMatchObject({ state: "stopped", note: "" });
    });

    it("a job outside a sandbox gets no note when it fails", async () => {
      const job = await setUp();
      const done = runJob(job.host, DIR, POLL_MS);
      await settle();
      job.scripted.children[0].finish({ exitCode: 1 });
      await done;
      expect((await job.read())?.note).toBe("");
    });
  });

  it("writes the runner's and the command's pid and start time before the first poll", async () => {
    const job = await setUp();
    const done = runJob(job.host, DIR, POLL_MS);
    await settle();
    const [child] = job.scripted.children;
    expect(await job.read()).toMatchObject({
      state: "running",
      runnerPid: RUNNER_PID,
      runnerStartedAt: SCRIPTED_START_TIME,
      commandPid: child.pid,
      commandStartedAt: SCRIPTED_START_TIME,
    });
    child.finish();
    await done;
  });

  it("a stop file stops the job", async () => {
    const job = await setUp();
    const done = runJob(job.host, DIR, POLL_MS);
    await settle();
    await job.host.files.writeText(await job.host.files.root(DIR), STOP_FILE, "");
    await job.poll();
    await done;
    expect(await job.read()).toMatchObject({ state: "stopped" });
  });

  it("a stop file found before the start runs nothing", async () => {
    const job = await setUp({}, { [`${DIR}/${STOP_FILE}`]: "" });
    await runJob(job.host, DIR, POLL_MS);
    expect(job.scripted.children).toEqual([]);
    expect(await job.read()).toMatchObject({ state: "running", runnerPid: null });
  });

  it("a claim another process took first runs nothing", async () => {
    const job = await setUp({}, { [`${DIR}/${CLAIM_FILE}`]: "starter" });
    await runJob(job.host, DIR, POLL_MS);
    expect(job.scripted.children).toEqual([]);
    expect(await job.read()).toMatchObject({ state: "running", runnerPid: null });
  });

  it("takes the claim before it writes its pid", async () => {
    const job = await setUp();
    const done = runJob(job.host, DIR, POLL_MS);
    await settle();
    expect(job.text(CLAIM_FILE)).toBe("runner");
    job.scripted.children[0].finish();
    await done;
  });

  it("a record that already reads ended runs nothing", async () => {
    const job = await setUp({ state: "ended", note: "The runner did not start in time." });
    await runJob(job.host, DIR, POLL_MS);
    expect(job.scripted.children).toEqual([]);
    expect(await job.read()).toMatchObject({ state: "ended", runnerPid: null });
  });

  it("a folder with no record runs nothing", async () => {
    const job = await setUp();
    delete job.host.state.files[`${DIR}/${RECORD_FILE}`];
    await runJob(job.host, DIR, POLL_MS);
    expect(job.scripted.children).toEqual([]);
  });

  it("a timeout reads timedOut", async () => {
    const job = await setUp();
    const done = runJob(job.host, DIR, POLL_MS);
    await settle();
    job.scripted.children[0].finish({ exitCode: null, signal: "SIGTERM", timedOut: true });
    await done;
    expect(await job.read()).toMatchObject({ state: "timedOut" });
  });

  it("output past the cap reads ended with a note naming the stream", async () => {
    const job = await setUp();
    const done = runJob(job.host, DIR, POLL_MS);
    await settle();
    job.scripted.children[0].finish({ exitCode: null, signal: "SIGTERM", truncated: "stderr" });
    await done;
    expect(await job.read()).toMatchObject({
      state: "ended",
      note: "Stopped: stderr passed the 10 MiB cap.",
    });
  });

  it("output files that cannot be opened end the job and start nothing", async () => {
    const job = await setUp();
    job.host.files.openForAppend = async () => {
      throw new Error("no space left on device");
    };
    await runJob(job.host, DIR, POLL_MS);
    expect(job.scripted.children).toEqual([]);
    expect(await job.read()).toMatchObject({
      state: "ended",
      exitCode: null,
      note: "no space left on device",
    });
  });

  it("a command that cannot start reads ended with the error as its note", async () => {
    const job = await setUp();
    job.scripted.startError = new Error("bash was not found on the PATH.");
    await runJob(job.host, DIR, POLL_MS);
    expect(await job.read()).toMatchObject({
      state: "ended",
      exitCode: null,
      note: "bash was not found on the PATH.",
    });
  });

  it("a command whose wait rejects reads ended with the error as its note", async () => {
    const job = await setUp();
    const done = runJob(job.host, DIR, POLL_MS);
    await settle();
    job.scripted.children[0].fail(new Error("spawn bash ENOENT"));
    await done;
    expect(await job.read()).toMatchObject({ state: "ended", note: "spawn bash ENOENT" });
  });
});
