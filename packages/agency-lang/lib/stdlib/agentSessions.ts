import { currentRunOrNone } from "../runtime/asyncContext.js";
import type { Host, Root } from "../host/host.js";
import { currentHost } from "../runtime/currentHost.js";
import { processSlot } from "../runtime/processSlot.js";
import { checkpointIO } from "../runtime/checkpointIO.js";
import { Checkpoint } from "../runtime/state/checkpointStore.js";
import { stripSlug } from "../runtime/runner.js";
import { transcriptIn, transcriptOfMessages, type TranscriptMessage } from "./agentTranscript.js";
import { isPlainObject } from "../utils/isPlainObject.js";

/**
 * File I/O for the agency agent's saved sessions
 * (`lib/agents/agency-agent/lib/sessions.agency`). Plain filesystem work
 * under the agent's own state directory, like the REPL history file in
 * `cli.ts`: it is harness bookkeeping, not a tool, so it raises no
 * interrupt and is never handed to a model.
 *
 * Each session is two files, `<id>.json` (the run) and
 * `<id>.meta.json` (the record). The record's `runFormat` says what the
 * run file holds, so nobody has to open one to find out. There is no shared index: two agents in
 * the same directory would race on one, and a listing is cheap to derive.
 */

/**
 * What a session's run file holds.
 *
 * - `checkpoint`: one checkpoint of the session's one run, as
 *   `agency agent` saves it.
 * - `savedRun`: the interrupts a session program paused on, each with its
 *   checkpoint (`{ version, pause, cancelledTexts, failedTexts, turn }`).
 *   A front-end that runs each session as a program of its own writes
 *   this. `agency agent` does not resume it; session search still reads
 *   it.
 */
export type RunFormat = "checkpoint" | "savedRun";

const RUN_FORMATS: string[] = ["checkpoint", "savedRun"];

// The brain Perry gave its records before it ran the agent's own program.
// They carry no `runFormat`, and their run files are saved runs.
const OLD_PERRY_BRAIN = "perry";

/** The front-end that has a session open: its name, such as `terminal`,
 *  its process id, and `processId`, a random id its process made at start.
 *  Two holders are the same when the name and `processId` match: pids
 *  repeat across machines, and the system reuses one after a crash. The
 *  pid is kept for messages. */
export type SessionHolder = { frontEnd: string; pid: number; processId: string };

export type SessionRecord = {
  id: string;
  cwd: string;
  brain: string;
  created: number;
  lastActive: number;
  turns: number;
  title: string;
  /** The id of the session this one was forked from, when it is a fork. */
  forkedFrom?: string;
  /** The slug id of the thread the conversation runs on, such as "t3". */
  conversationThread?: string;
  /** What the run file holds. A record without it is a checkpoint. */
  runFormat?: RunFormat;
  /** The front-end that has this session open now, and its process id. */
  heldBy?: SessionHolder;
  /** The id of the named policy the session links to
   *  (`agentPolicyLibrary.ts`). Absent means policy.json. A front-end
   *  that links sessions to policies writes it, as Perry does; the
   *  terminal agent never reads it. */
  policy?: string;
  /** The trace id of the session's run, as its log records it. A
   *  front-end that shows logs writes it, as Perry does; the terminal
   *  agent never reads it. */
  traceId?: string;
};

/** What a record's run file holds. A record that does not say is a
 *  checkpoint: every record was, before the field existed. */
export function _recordRunFormat(record: SessionRecord): RunFormat {
  if (record.runFormat != null) return record.runFormat;
  return record.brain === OLD_PERRY_BRAIN ? "savedRun" : "checkpoint";
}

const META_SUFFIX = ".meta.json";

function checkpointFile(id: string): string {
  return `${id}.json`;
}

function metaFile(id: string): string {
  return `${id}${META_SUFFIX}`;
}

/** The parsed JSON of `name` under `dir`, or null when it is missing or
 *  malformed. */
async function readJson(host: Host, dir: Root, name: string): Promise<unknown> {
  try {
    if ((await host.files.stat(dir, name)) === null) return null;
    return JSON.parse(await host.files.readText(dir, name));
  } catch {
    return null;
  }
}

function isSessionHolder(value: unknown): value is SessionHolder {
  return (
    isPlainObject(value) &&
    typeof value.frontEnd === "string" &&
    Number.isInteger(value.pid) &&
    typeof value.processId === "string" &&
    value.processId !== ""
  );
}

/** True for a session record, such as one read back from its file. */
export function isSessionRecord(value: unknown): value is SessionRecord {
  if (!isPlainObject(value)) return false;
  const isText = (key: string): boolean => typeof value[key] === "string";
  const isCount = (key: string): boolean => {
    const field: unknown = value[key];
    return typeof field === "number" && Number.isFinite(field) && field >= 0;
  };
  // Agency writes a field that was never set as null.
  const forkIsValid = value.forkedFrom == null || isText("forkedFrom");
  const threadIsValid = value.conversationThread == null || isText("conversationThread");
  const formatIsValid =
    value.runFormat == null ||
    (typeof value.runFormat === "string" && RUN_FORMATS.includes(value.runFormat));
  const heldByIsValid = value.heldBy == null || isSessionHolder(value.heldBy);
  const policyIsValid = value.policy == null || isText("policy");
  const traceIsValid = value.traceId == null || isText("traceId");
  return (
    policyIsValid &&
    traceIsValid &&
    forkIsValid &&
    threadIsValid &&
    heldByIsValid &&
    formatIsValid &&
    isText("id") &&
    isText("cwd") &&
    isText("brain") &&
    isText("title") &&
    isCount("created") &&
    isCount("lastActive") &&
    isCount("turns")
  );
}

/** Every session in `dir`, most recently active first, whatever its run
 *  file holds. A malformed record file is skipped. */
export async function _listSessions(dir: string): Promise<SessionRecord[]> {
  const host = currentHost();
  const sessions = await host.files.root(dir);
  return listSessions(host, sessions);
}

async function listSessions(host: Host, sessions: Root): Promise<SessionRecord[]> {
  if ((await host.files.stat(sessions, ".")) === null) return [];
  const records: SessionRecord[] = [];
  for (const entry of await host.files.list(sessions, ".")) {
    if (entry.type !== "file" || !entry.name.endsWith(META_SUFFIX)) continue;
    const parsed = await readJson(host, sessions, entry.name);
    if (isSessionRecord(parsed)) records.push(parsed);
  }
  records.sort((a, b) => b.lastActive - a.lastActive);
  return records;
}

/** The record of session `id` in `dir`, or null when it has none or its
 *  file is malformed. Reads that one file. */
export async function _readSessionRecord(dir: string, id: string): Promise<SessionRecord | null> {
  const host = currentHost();
  const parsed = await readJson(host, await host.files.root(dir), metaFile(id));
  return isSessionRecord(parsed) ? parsed : null;
}

/** Write the checkpoint, then the record. Returns "" on success, else the
 *  error message. */
export async function _saveSession(
  dir: string,
  record: SessionRecord,
  checkpoint: unknown,
): Promise<string> {
  const host = currentHost();
  return saveSession(host, dir, record, checkpoint);
}

export async function saveSession(
  host: Host,
  dir: string,
  record: SessionRecord,
  checkpoint: unknown,
): Promise<string> {
  return writeInSessions(host, dir, async (sessions) => {
    const saved =
      _recordRunFormat(record) === "checkpoint"
        ? await checkpointIO(host.settings).exportCheckpoint(checkpoint)
        : checkpoint;
    await host.files.writeText(sessions, checkpointFile(record.id), JSON.stringify(saved));
    await host.files.writeText(sessions, metaFile(record.id), JSON.stringify(record));
  });
}

// The host a record's lock is taken on outside a run. A lock lives on its
// host, and `currentHost()` with no run current builds a new host on every
// call, so this one is kept for the process.
const processLockHost = processSlot<Host>("agency.sessionLockHost", () => currentHost());

function lockHost(): Host {
  const run = currentRunOrNone();
  if (run !== undefined) return run.ctx.host;
  return processLockHost.get();
}

/** Runs `work` holding the lock on session `id`'s record, so a read of the
 *  record and the write after it have no other locked work between them.
 *  It is the host's lock: it covers this process, not another one. */
export async function _withRecordLock<T>(
  dir: string,
  id: string,
  work: () => Promise<T>,
): Promise<T> {
  const host = lockHost();
  return host.files.withLock(await host.files.root(dir), metaFile(id), work);
}

/** Write the record alone, leaving the run file as it is. Returns "" on
 *  success, else the error message. */
export async function _saveSessionRecord(dir: string, record: SessionRecord): Promise<string> {
  const host = currentHost();
  return writeInSessions(host, dir, async (sessions) => {
    await host.files.writeText(sessions, metaFile(record.id), JSON.stringify(record));
  });
}

/** Runs `write` in `dir`, made first if it is missing. Returns "" on
 *  success, else the error message. */
async function writeInSessions(
  host: Host,
  dir: string,
  write: (sessions: Root) => Promise<void>,
): Promise<string> {
  try {
    const sessions = await host.files.root(dir);
    await host.files.mkdir(sessions, ".");
    // writeText renames a finished sibling over the target, so a crash
    // mid-write never leaves a half-written file.
    await write(sessions);
    return "";
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

/** The parsed checkpoint, or null when the file is missing or malformed. */
export async function _readCheckpointFile(dir: string, id: string): Promise<unknown> {
  const host = currentHost();
  return readAgencyCheckpoint(host, await host.files.root(dir), id);
}

/** Whether a run file's JSON is a checkpoint `restore` can read. */
export function _isCheckpoint(runFile: unknown): boolean {
  return Checkpoint.fromJSON(runFile) !== null;
}

export type { TranscriptMessage };

type ThreadJSON = {
  messages: { role?: string; content?: unknown }[];
};

/**
 * What a saved session shows a person: its transcript list when the
 * checkpoint has one, and otherwise the user and assistant messages of
 * its conversation thread, named by its slug id. A session saved before
 * the list existed has none.
 */
export function _readTranscript(checkpointJson: unknown, threadId: string): TranscriptMessage[] {
  const cp = Checkpoint.fromJSON(checkpointJson);
  if (!cp) {
    return [];
  }
  const list = transcriptIn(cp);
  if (list !== null) {
    return list;
  }
  const thread = threadId === "" ? null : savedThread(cp, threadId);
  return thread === null ? [] : transcriptOfMessages(thread.messages);
}

// Every frame on the saved stack carries the thread store; the outermost
// frame's copy is the one the REPL was waiting in.
function savedThread(cp: Checkpoint, threadId: string): ThreadJSON | null {
  const rawId = stripSlug(threadId);
  for (const frame of cp.stack.stack ?? []) {
    const thread = frame.threads?.threads[rawId];
    if (thread) {
      return thread as ThreadJSON;
    }
  }
  return null;
}

/** One message of a saved session that matched a search. */
export type SessionHit = {
  sessionId: string;
  title: string;
  /** When the session was last used, in milliseconds since the Unix epoch. */
  lastActive: number;
  role: "user" | "assistant";
  snippet: string;
};

// A search reads this many of the most recent sessions. Each one is a whole
// checkpoint file, so an old project's every session is too much to read.
const MAX_SESSIONS_SEARCHED = 50;

// The most hits one session gives, so one long session cannot fill the list.
const MAX_HITS_PER_SESSION = 3;

// Characters shown on each side of the first matched word.
const SNIPPET_RADIUS = 200;

/** The words of a query, lower-cased. A message matches when it holds every
 *  one of them, in any order and any letter case. */
export function queryWords(query: string): string[] {
  return query
    .toLowerCase()
    .split(/\s+/)
    .filter((word) => word !== "");
}

/** The text around the first place `word` appears in `text`, with `…` on a
 *  side that was cut. */
function snippetAround(text: string, word: string): string {
  const at = text.toLowerCase().indexOf(word);
  const start = Math.max(0, at - SNIPPET_RADIUS);
  const end = Math.min(text.length, at + word.length + SNIPPET_RADIUS);
  const before = start > 0 ? "…" : "";
  const after = end < text.length ? "…" : "";
  return `${before}${text.slice(start, end)}${after}`;
}

/** The messages that hold every word, newest first, as snippets. */
export function matchingMessages(
  messages: TranscriptMessage[],
  words: string[],
): TranscriptMessage[] {
  if (words.length === 0) {
    return [];
  }
  const holdsEveryWord = (message: TranscriptMessage) => {
    const text = message.content.toLowerCase();
    return words.every((word) => text.includes(word));
  };
  return messages
    .filter(holdsEveryWord)
    .reverse()
    .map((message) => ({ role: message.role, content: snippetAround(message.content, words[0]) }));
}

/**
 * Search the conversations of the sessions saved in `dir` for messages
 * that hold every word of `query`. Sessions are read most recent first,
 * and `skipId` (the running session) is left out. Returns at most `limit`
 * hits.
 */
export async function _searchSessions(
  dir: string,
  query: string,
  skipId: string,
  limit: number,
): Promise<SessionHit[]> {
  const host = currentHost();
  const sessions = await host.files.root(dir);
  const words = queryWords(query);
  const records = (await listSessions(host, sessions)).filter((record) => record.id !== skipId);
  const hits: SessionHit[] = [];
  let unreadable = 0;
  for (const record of records.slice(0, MAX_SESSIONS_SEARCHED)) {
    if (hits.length >= limit) {
      break;
    }
    let checkpoint: unknown;
    try {
      checkpoint =
        _recordRunFormat(record) === "checkpoint"
          ? await readAgencyCheckpoint(host, sessions, record.id)
          : checkpointIn(await readJson(host, sessions, checkpointFile(record.id)));
    } catch {
      // Count locked sessions without logging their contents or names.
      unreadable++;
      continue;
    }
    const transcript = _readTranscript(checkpoint, record.conversationThread ?? "");
    const matches = matchingMessages(transcript, words).slice(0, MAX_HITS_PER_SESSION);
    hits.push(
      ...matches.map((match) => ({
        sessionId: record.id,
        title: record.title,
        lastActive: record.lastActive,
        role: match.role,
        snippet: match.content,
      })),
    );
  }
  if (unreadable > 0) {
    host.settings.log("warn", `Session search skipped ${unreadable} unreadable checkpoint(s).`);
  }
  return hits.slice(0, limit);
}

async function readAgencyCheckpoint(host: Host, sessions: Root, id: string): Promise<unknown> {
  const saved = await readJson(host, sessions, checkpointFile(id));
  if (saved === null) {
    return null;
  }
  return checkpointIO(host.settings).importCheckpoint(saved);
}

/** The checkpoint to read a saved run's conversation from. A saved run
 *  holds one in each interrupt it paused on, and they all carry the
 *  conversation. */
export function checkpointIn(runFile: unknown): unknown {
  if (typeof runFile !== "object" || runFile === null) return null;
  const pause: unknown = (runFile as Record<string, unknown>).pause;
  if (!Array.isArray(pause) || typeof pause[0] !== "object" || pause[0] === null) return null;
  return (pause[0] as Record<string, unknown>).checkpoint ?? null;
}

/** Tell Herdr which session the pane holds and how to reopen it after a
 *  Herdr restart, through the hook the line-mode REPL installs. Herdr runs
 *  the command in the pane's directory, which is the directory the session
 *  is saved under. */
export function reportHerdrSession(id: string): void {
  const hook = (globalThis as any).__agencyHerdrSession;
  if (typeof hook === "function") {
    hook({ id, resumeArgv: ["agency", "agent", "--resume", id] });
  }
}
