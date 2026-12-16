// Reading and stopping background jobs from outside a run. Node-only, like
// the job processes it reads (detachedJobs.ts). A front-end imports it as
// `agency-lang/stdlib-lib/agentDriver/jobControl.js`.
//
// The `session*` functions act on the jobs a session holds, and check each
// job's token, as the run itself does. The `machine*` functions act on any
// job on the machine. They are a person's actions at their own screen, as
// the `agency jobs` commands are, so they take no token. Nothing here is
// reachable from Agency code. See docs/dev/stdlib/jobs.md.
import type { Host } from "../../host/host.js";
import {
  heldJobStatus,
  jobOutputSince,
  jobStatus,
  listJobRecords,
  removeEndedJobs,
  requestStop,
  type JobOutput,
} from "../../runtime/jobs/detachedJobs.js";
import type { HeldJob } from "../../runtime/jobs/heldJobs.js";
import {
  describeJobState,
  isJobId,
  type JobRecord,
  type JobState,
  type ReadPositions,
} from "../../runtime/jobs/jobRecord.js";
import { heldJobSummary, noSuchJobMessage, type JobSummaryForAgency } from "../jobs.js";

export type { JobOutput, JobState, ReadPositions };

/** One summary for each job, read from its record now, so the state is
 *  current and not the state at the pause. The words are `listJobs`'s. */
export async function sessionJobs(host: Host, jobs: HeldJob[]): Promise<JobSummaryForAgency[]> {
  const summaries: JobSummaryForAgency[] = [];
  for (const job of jobs) {
    summaries.push(await heldJobSummary(host, job));
  }
  return summaries;
}

/** What a stop asked for by a person did. */
export type SessionJobStop =
  | { kind: "stopped"; job: JobSummaryForAgency }
  | { kind: "alreadyEnded"; job: JobSummaryForAgency }
  | { kind: "notHeld"; message: string };

/** Stops one of the session's jobs, as `/jobs stop <id>` asks. A job is a
 *  process outside the run, so this runs no leg: it changes nothing in the
 *  run, and the run's read position is left where it was. */
export async function stopSessionJob(args: {
  host: Host;
  jobs: HeldJob[];
  id: string;
}): Promise<SessionJobStop> {
  const { host, jobs, id } = args;
  const held = jobs.find((job) => job.handle.id === id);
  if (held === undefined) {
    const ids = jobs.map((job) => job.handle.id);
    return { kind: "notHeld", message: noSuchJobMessage(id, ids) };
  }
  const before = await heldJobSummary(host, held);
  if (before.state !== "running") {
    return { kind: "alreadyEnded", job: before };
  }
  await requestStop(host, id);
  return { kind: "stopped", job: await heldJobSummary(host, held) };
}

/** Stops the jobs a dropped turn started (`turnJobsDropped`). The session
 *  went back to a pause that does not hold them, so nothing else could. A
 *  job whose record is gone or has another token is left alone, as is one
 *  that has already ended. */
export async function stopDroppedJobs(host: Host, jobs: HeldJob[]): Promise<void> {
  for (const job of jobs) {
    const record = await heldJobStatus(host, { id: job.handle.id, token: job.token });
    if (record !== null && record.state === "running") {
      await requestStop(host, job.handle.id);
    }
  }
}

/** What a read of a session job's output found. */
export type SessionJobOutput =
  { kind: "output"; output: JobOutput } | { kind: "notHeld"; message: string };

/** The output of one of the session's jobs after `from` on each stream, at
 *  most `maxChars` of each, and the positions to pass next time. A person
 *  reading a job's output calls this. It moves no run's read position, so
 *  the model's next `jobOutput` still returns everything it has not read.
 *  A job whose record is gone, or has another token, has no output. */
export async function sessionJobOutput(args: {
  host: Host;
  jobs: HeldJob[];
  id: string;
  from: ReadPositions;
  maxChars: number;
}): Promise<SessionJobOutput> {
  const { host, jobs, id, from, maxChars } = args;
  const held = jobs.find((job) => job.handle.id === id);
  if (held === undefined) {
    const ids = jobs.map((job) => job.handle.id);
    return { kind: "notHeld", message: noSuchJobMessage(id, ids) };
  }
  const record = await heldJobStatus(host, { id, token: held.token });
  if (record === null) {
    return { kind: "output", output: { stdout: "", stderr: "", positions: from } };
  }
  return { kind: "output", output: await jobOutputSince(host, id, from, maxChars) };
}

/** A job as a front-end shows it to a person. It is built field by field
 *  from the record, so the job's token and its process ids never leave,
 *  and a field added to the record later is not sent until it is added
 *  here. */
export type MachineJob = {
  id: string;
  /** The text a list shows for the job. */
  label: string;
  /** The text that runs. */
  command: string;
  cwd: string;
  maxMs: number;
  state: JobState;
  /** The state in words, as `agency jobs` prints it: "running", "exit 1". */
  status: string;
  exitCode: number | null;
  note: string;
  /** Milliseconds since the Unix epoch, as is `endedAt`. */
  startedAt: number;
  endedAt: number | null;
  /** The sites the sandbox refused the job because they are not on its
   *  list (`JobRecord.blockedSites`). Absent when it was refused none.
   *  For a front-end to show: the job's runner is another process, so
   *  the host's `onSandboxBlocked` never hears of them. */
  blockedSites?: string[];
};

function machineJobOf(record: JobRecord): MachineJob {
  return {
    id: record.id,
    label: record.label,
    command: record.command,
    cwd: record.cwd,
    maxMs: record.maxMs,
    state: record.state,
    status: describeJobState(record),
    exitCode: record.exitCode,
    note: record.note,
    startedAt: record.startedAt,
    endedAt: record.endedAt,
    ...(record.blockedSites === undefined ? {} : { blockedSites: record.blockedSites }),
  };
}

/** Every job on this machine, newest first, as `agency jobs` lists them.
 *  It reads each job as any reader does, so it ends a job whose runner has
 *  died, and stops its command. */
export async function machineJobs(host: Host): Promise<MachineJob[]> {
  return (await listJobRecords(host)).map(machineJobOf);
}

/** One job, or null for text that is not a job id and for a job with no
 *  record here. */
export async function machineJob(host: Host, id: string): Promise<MachineJob | null> {
  if (!isJobId(id)) {
    return null;
  }
  const record = await jobStatus(host, id);
  return record === null ? null : machineJobOf(record);
}

/** Any job's output after `from` on each stream, at most `maxChars` of
 *  each, and the positions to pass next time. Null for text that is not a
 *  job id and for a job with no record here. It moves no run's read
 *  position. */
export async function machineJobOutput(args: {
  host: Host;
  id: string;
  from: ReadPositions;
  maxChars: number;
}): Promise<JobOutput | null> {
  const { host, id, from, maxChars } = args;
  if ((await machineJob(host, id)) === null) {
    return null;
  }
  return jobOutputSince(host, id, from, maxChars);
}

/** Stops a job and everything it started, as `agency jobs stop <id>` does.
 *  Resolves with the job once it is no longer running, or as it is after a
 *  few seconds. A job that has ended is returned as it is. Null for text
 *  that is not a job id and for a job with no record here. */
export async function stopMachineJob(host: Host, id: string): Promise<MachineJob | null> {
  if (!isJobId(id)) {
    return null;
  }
  const record = await requestStop(host, id);
  return record === null ? null : machineJobOf(record);
}

/** Removes the folder of every job that is not running, with its output,
 *  as `agency jobs clean` does. Returns their ids. A session that holds a
 *  removed job then reads it as ended. */
export async function removeEndedMachineJobs(host: Host): Promise<string[]> {
  return removeEndedJobs(host);
}
