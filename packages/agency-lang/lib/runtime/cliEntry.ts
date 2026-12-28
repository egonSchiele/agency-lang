import { readFileSync } from "node:fs";
import {
  AGENCY_ENTRY_NODE,
  AGENCY_RESUME_EDITS,
  AGENCY_RESUME_FILE,
  AGENCY_RESUME_FORCE,
  AGENCY_RESUME_OVERRIDES,
  EXIT_CODE_USAGE_ERROR,
  SPAWN_OUTPUT_LIMIT_BYTES,
} from "../constants.js";
import { capOutput } from "./outputCap.js";
import { takeLaunchSettings } from "./launchSettings.js";
import { verifyCheckpointChecksum } from "./checkpointChecksum.js";
import { OldCheckpointError } from "./errors.js";
import { canRestore } from "./oldCheckpoint.js";
import { exitProcessNow } from "./exitProcess.js";
import type { ResumeOverrides } from "./resumeSetup.js";
import { checkpointEditsSchema, type CheckpointEdit } from "./state/checkpointPatch/index.js";
import { Checkpoint } from "./state/checkpointStore.js";

const DEFAULT_ENTRY_NODE = "main";

type CliEntryArgs<T> = {
  /** Every node the compiled file registered on its graph. */
  nodeNames: string[];
  /** Run one of those nodes from the top, as a fresh program. */
  startNode: (nodeName: string) => Promise<T>;
  resume: (
    checkpoint: Checkpoint,
    overrides: ResumeOverrides,
    edits: CheckpointEdit[],
  ) => Promise<T>;
};

/** Start the node `agency run file.agency:node` named, or `main`. A name the
 *  file does not have is a usage error: print it and exit without the crash
 *  banner and stack trace a thrown error would get. */
function startEntryNode<T>(args: CliEntryArgs<T>): Promise<T> {
  const nodeName = process.env[AGENCY_ENTRY_NODE] || DEFAULT_ENTRY_NODE;
  if (!args.nodeNames.includes(nodeName)) {
    console.error(
      `This file has no node named "${nodeName}". Its nodes are: ${args.nodeNames.join(", ")}`,
    );
    // No node has started, so there are no logs to send.
    exitProcessNow(EXIT_CODE_USAGE_ERROR);
  }
  return args.startNode(nodeName);
}

function parseOverrides(raw: string | undefined): ResumeOverrides {
  if (!raw) {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`${AGENCY_RESUME_OVERRIDES} is not valid JSON: ${String(error)}`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${AGENCY_RESUME_OVERRIDES} must be a JSON object`);
  }
  for (const bucket of ["locals", "args", "globals"] as const) {
    const value = (parsed as Record<string, unknown>)[bucket];
    if (
      value !== undefined &&
      (typeof value !== "object" || value === null || Array.isArray(value))
    ) {
      throw new Error(`${AGENCY_RESUME_OVERRIDES}.${bucket} must be a JSON object`);
    }
    if (value && Object.prototype.hasOwnProperty.call(value, "__proto__")) {
      throw new Error(`${AGENCY_RESUME_OVERRIDES}.${bucket} contains an invalid variable name`);
    }
  }
  return parsed as ResumeOverrides;
}

/** The edits `agency resume --edit` carried, checked against their
 *  schema again here: the carrier is an environment variable, which
 *  anything could have set. */
function parseEdits(raw: string | undefined): CheckpointEdit[] {
  if (!raw) {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`${AGENCY_RESUME_EDITS} is not valid JSON: ${String(error)}`);
  }
  const checked = checkpointEditsSchema.safeParse(parsed);
  if (!checked.success) {
    const reasons = checked.error.issues.map((issue) => issue.message).join("; ");
    throw new Error(`${AGENCY_RESUME_EDITS} is not a list of edits: ${reasons}`);
  }
  return checked.data;
}

/** What the command line asked of the process itself: its title, which
 *  `ps` shows, and the limit on what a detached program saves to its
 *  output file. The command that started a detached program has exited by
 *  now, so the program limits itself. */
function applyLaunchSettings(): void {
  const { title, outputFile } = takeLaunchSettings();
  if (title !== null) {
    process.title = title;
  }
  if (outputFile !== null) {
    capOutput(SPAWN_OUTPUT_LIMIT_BYTES);
  }
}

export async function runCliEntry<T>(args: CliEntryArgs<T>): Promise<T> {
  applyLaunchSettings();
  const filename = process.env[AGENCY_RESUME_FILE];
  if (!filename) {
    return startEntryNode(args);
  }

  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(filename, "utf8"));
  } catch (error) {
    throw new Error(`Could not read checkpoint file "${filename}": ${String(error)}`);
  }

  const checkpoint = Checkpoint.fromJSON(raw);
  if (!checkpoint) {
    throw new Error(`Checkpoint file "${filename}" does not contain a valid Agency checkpoint`);
  }
  // Before the signature check, which such a checkpoint also fails. The
  // program did not crash, so print the reason alone: a thrown error
  // would get the crash banner and a stack trace.
  if (!canRestore(checkpoint)) {
    console.error(new OldCheckpointError().message);
    // Nothing has run, so there are no logs to send.
    exitProcessNow(1);
  }
  if (
    checkpoint.signature !== undefined &&
    process.env[AGENCY_RESUME_FORCE] !== "1" &&
    !verifyCheckpointChecksum(checkpoint)
  ) {
    throw new Error(`Checkpoint file "${filename}" failed checksum verification`);
  }
  return args.resume(
    checkpoint,
    parseOverrides(process.env[AGENCY_RESUME_OVERRIDES]),
    parseEdits(process.env[AGENCY_RESUME_EDITS]),
  );
}
