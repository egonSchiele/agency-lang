// Where the offering side keeps each connection: who the caller is, a hash
// of the connection's secret, the scopes it holds, the chat so far, and
// the runs of it that paused for their caller's answer. See
// docs/dev/hosting/agent-connections.md.
import path from "path";
import type { MessageJSON } from "smoltalk";
import { z } from "zod";
import type { Host, Root } from "../../host/host.js";
import { agencyHomeDir } from "../../runtime/agencyHome.js";
import type { Interrupt } from "../../runtime/interrupts.js";
import { sha256Hex, toHex } from "../../utils/hash.js";
import { constantTimeStringEqual } from "../http/auth.js";
import {
  callerSchema,
  isConnectionId,
  type Caller,
  type Scope,
  type ServedCaller,
} from "../../runtime/connections/messages.js";

const CONNECTIONS_DIR = "connections";
const CONNECTION_FILE = "connection.json";
const PAUSED_DIR = "paused";
const ID_BYTES = 6;
/** A secret too long to guess: 128 bits. */
export const CONNECTION_SECRET_BYTES = 16;
const ID_ATTEMPTS = 20;

/** How many paused runs one connection may have waiting. One more takes
 *  the place of the oldest. */
export const PAUSED_RUN_LIMIT = 8;

const storedConnectionSchema = z.object({
  id: z.string(),
  secretHash: z.string(),
  caller: callerSchema,
  /** A hash of the key that verified the caller, or null for a caller
   *  that proved no name. The handler checks it against the keys it holds
   *  now, so removing or changing a key ends the connections it made. */
  keyHash: z.string().nullable(),
  createdAt: z.number(),
  /** The scopes the caller was granted. Read only through `holdsScope`
   *  (`scopes.ts`), which also checks the caller is still proven. A
   *  connection stored before scopes existed reads as holding none. */
  scopes: z.array(z.string()).default([]),
  messages: z.array(z.unknown()),
});

/** The caller a node of the served program is given for a request on
 *  `connection`. The one place that builds it, so the `tools` node and
 *  the `chat` node cannot be given different callers. */
export function servedCaller(connection: Pick<StoredConnection, "id" | "caller">): ServedCaller {
  return { ...connection.caller, connection: connection.id };
}

export type StoredConnection = Omit<z.infer<typeof storedConnectionSchema>, "messages"> & {
  messages: MessageJSON[];
};

/** What a caller sends to use a connection. */
export type ConnectionCredentials = { id: string; secret: string };

/** What was called: a tool is named, chat has no name, and `scopes` is a
 *  caller's request for a scope. */
export type ServedCall = { type: "tool"; name: string } | { type: "chat" } | { type: "scopes" };

/** A run that paused on interrupts its caller is to answer. */
export type StoredPausedRun = {
  /** The first interrupt's id, which is how an answer finds it. */
  id: string;
  call: ServedCall;
  /** As the run returned them, checkpoint and all. */
  interrupts: Interrupt[];
  /** From the host's clock, in milliseconds. The oldest is displaced. */
  pausedAt: number;
};

export type ConnectionStore = {
  /** `keyHash` is a hash of the key that verified the caller, or null. */
  create(caller: Caller, keyHash: string | null): Promise<ConnectionCredentials>;
  /** The connection, or null when the id is unknown or the secret is wrong. */
  open(id: string, secret: string): Promise<StoredConnection | null>;
  saveMessages(id: string, messages: MessageJSON[]): Promise<void>;
  /** Replaces the scopes the connection holds. */
  saveScopes(id: string, scopes: Scope[]): Promise<void>;
  /** Keeps a paused run beside its connection. When that makes more than
   *  `PAUSED_RUN_LIMIT`, the oldest is removed. It also removes what a
   *  take that never finished left behind. */
  savePausedRun(connectionId: string, run: StoredPausedRun): Promise<void>;
  /** The paused run with this id, left where it is. Null when there is
   *  none. */
  readPausedRun(connectionId: string, id: string): Promise<StoredPausedRun | null>;
  /** The paused run with this id, removed from the store. Of two calls
   *  for one run, only one gets it. */
  takePausedRun(connectionId: string, id: string): Promise<StoredPausedRun | null>;
  countPausedRuns(connectionId: string): Promise<number>;
  /** Removes the connection's paused runs: every one, or only its paused
   *  chat turn. Removing every one also removes what a take that never
   *  finished left behind. */
  removePausedRuns(connectionId: string, only?: "chat"): Promise<void>;
};

export { isConnectionId };

// A paused run's file is named `<pausedAt>-<what was called>-<id>.json`,
// so the store counts them, finds the oldest and finds a chat turn from
// the folder's listing alone. A file holds a checkpoint, which can be
// large.
const PAUSED_FILE = /^(\d+)-(tool|chat)-([A-Za-z0-9_-]{1,64})\.json$/;
const PAUSED_ID = /^[A-Za-z0-9_-]{1,64}$/;

type PausedFile = { file: string; pausedAt: number; kind: string; id: string };

function pausedFileOf(name: string): PausedFile | null {
  const match = PAUSED_FILE.exec(name);
  return match ? { file: name, pausedAt: Number(match[1]), kind: match[2], id: match[3] } : null;
}

// A run being taken is renamed to `taken-<when>-<random>`, read, and
// removed. `when` is the host's wall time at the rename. A process that
// dies before the remove leaves the file behind, and it holds a
// checkpoint: the agent's conversation, and the secrets of the
// connections that run held. No run is ever resumed from one.
const TAKEN_PREFIX = "taken-";
const TAKEN_FILE = /^taken-(\d+)-[0-9a-f]+$/;

/** A taken file younger than this may belong to a take that is still
 *  reading it: one minute. Keeping a run leaves such a file alone. */
const TAKE_LIMIT_MS = 60_000;

/** When the file was taken, in milliseconds since the Unix epoch. Zero
 *  for a name that does not say, which reads as left behind long ago. */
function takenAt(name: string): number {
  const match = TAKEN_FILE.exec(name);
  return match ? Number(match[1]) : 0;
}

/** A store that keeps each connection in `<agency home>/connections/<id>/`. */
export function fileConnectionStore(host: Host): ConnectionStore {
  const connectionsDir = path.join(agencyHomeDir(host), CONNECTIONS_DIR);

  /** The connections folder, made or checked as private on every use:
   *  whoever can write a connection's file can become its caller. */
  async function openConnectionsDir(): Promise<Root> {
    const home = await host.files.root(agencyHomeDir(host));
    await host.files.mkdir(home, "");
    await host.files.privateDir(home, CONNECTIONS_DIR);
    return host.files.root(connectionsDir);
  }

  async function newFolder(connectionsRoot: Root): Promise<string> {
    for (let attempt = 0; attempt < ID_ATTEMPTS; attempt++) {
      const id = `conn-${toHex(host.random.bytes(ID_BYTES))}`;
      try {
        await host.files.privateDir(connectionsRoot, id, { mustBeNew: true });
        return id;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
          throw error;
        }
      }
    }
    throw new Error(`Could not find a free connection id in ${ID_ATTEMPTS} tries.`);
  }

  /** The stored connection, or null when there is none. The id is checked
   *  before it is a path. */
  async function read(id: string): Promise<StoredConnection | null> {
    if (!isConnectionId(id)) {
      return null;
    }
    let root: Root;
    try {
      root = await host.files.root(path.join(connectionsDir, id));
    } catch {
      // No folder for this id: an unknown connection, which the caller
      // answers the same way as a wrong secret. Nothing to log.
      return null;
    }
    if ((await host.files.stat(root, CONNECTION_FILE)) === null) {
      return null;
    }
    let stored: unknown;
    try {
      stored = JSON.parse(await host.files.readText(root, CONNECTION_FILE));
    } catch {
      // A file that is not JSON is not a connection this code wrote. The
      // schema below refuses `undefined`, so the caller gets the same
      // answer as for an unknown id.
      stored = undefined;
    }
    const parsed = storedConnectionSchema.safeParse(stored);
    return parsed.success ? (parsed.data as StoredConnection) : null;
  }

  async function write(connection: StoredConnection): Promise<void> {
    const root = await host.files.root(path.join(connectionsDir, connection.id));
    await host.files.writeText(root, CONNECTION_FILE, JSON.stringify(connection));
  }

  /** Changes the stored connection. Throws when there is none. The read
   *  and the write are one step, so a chat turn that saves its messages
   *  cannot put back the scopes a request replaced meanwhile. */
  async function update(
    id: string,
    change: (connection: StoredConnection) => StoredConnection,
  ): Promise<void> {
    if ((await read(id)) === null) {
      throw new Error(`There is no connection ${id}.`);
    }
    const root = await host.files.root(path.join(connectionsDir, id));
    await host.files.updateText(root, CONNECTION_FILE, (current) => {
      const stored = storedConnectionSchema.parse(JSON.parse(current ?? "null"));
      return JSON.stringify(change(stored as StoredConnection));
    });
  }

  return {
    ...pausedRunsIn(host, connectionsDir),

    async create(caller, keyHash) {
      const id = await newFolder(await openConnectionsDir());
      const secret = toHex(host.random.bytes(CONNECTION_SECRET_BYTES));
      // The store keeps the hash and not the secret, so a copy of the
      // folder does not let its reader use a connection.
      await write({
        id,
        secretHash: sha256Hex(secret),
        caller,
        keyHash,
        createdAt: host.clock.now(),
        scopes: [],
        messages: [],
      });
      return { id, secret };
    },

    async open(id, secret) {
      const connection = await read(id);
      if (connection === null) {
        return null;
      }
      const matches = constantTimeStringEqual(connection.secretHash, sha256Hex(secret));
      return matches ? connection : null;
    },

    async saveMessages(id, messages) {
      await update(id, (connection) => ({ ...connection, messages }));
    },

    async saveScopes(id, scopes) {
      await update(id, (connection) => ({ ...connection, scopes }));
    },
  };
}

type PausedRuns = Pick<
  ConnectionStore,
  "savePausedRun" | "readPausedRun" | "takePausedRun" | "countPausedRuns" | "removePausedRuns"
>;

/** The paused runs of the connections kept in `connectionsDir`: each
 *  connection's are in the folder `paused` beside its own file. */
function pausedRunsIn(host: Host, connectionsDir: string): PausedRuns {
  /** The folder of a connection's paused runs, or null when the
   *  connection has no folder. Made on first use when `make` is true. */
  async function pausedRoot(connectionId: string, make: boolean): Promise<Root | null> {
    if (!isConnectionId(connectionId)) {
      return null;
    }
    let root: Root;
    try {
      root = await host.files.root(path.join(connectionsDir, connectionId));
    } catch {
      // No folder: an unknown connection has no paused runs.
      return null;
    }
    if ((await host.files.stat(root, PAUSED_DIR)) === null) {
      if (!make) {
        return null;
      }
      await host.files.privateDir(root, PAUSED_DIR);
    }
    return host.files.root(path.join(connectionsDir, connectionId, PAUSED_DIR));
  }

  /** The connection's paused runs, oldest first, from the file names. */
  async function pausedFiles(root: Root): Promise<PausedFile[]> {
    const entries = await host.files.list(root, "");
    const files = entries.flatMap((entry) => pausedFileOf(entry.name) ?? []);
    return files.sort((a, b) => a.pausedAt - b.pausedAt);
  }

  async function pausedFile(root: Root, id: string): Promise<PausedFile | null> {
    const files = await pausedFiles(root);
    return files.find((each) => each.id === id) ?? null;
  }

  /** What a paused run's file holds, or null when it is not one. */
  async function readPaused(root: Root, file: string): Promise<StoredPausedRun | null> {
    try {
      return JSON.parse(await host.files.readText(root, file)) as StoredPausedRun;
    } catch {
      // Gone since it was listed, or not what this code wrote. Either
      // way no run can resume from it.
      return null;
    }
  }

  /** Removes the files that takes which never finished left behind:
   *  every one, or only those taken at or before `takenBy`. */
  async function removeTaken(root: Root, takenBy?: number): Promise<void> {
    const entries = await host.files.list(root, "");
    const left = entries
      .map((entry) => entry.name)
      .filter((name) => name.startsWith(TAKEN_PREFIX))
      .filter((name) => takenBy === undefined || takenAt(name) <= takenBy);
    for (const name of left) {
      try {
        await host.files.remove(root, name);
      } catch {
        // Gone already: the take that made it finished, or another call
        // removed it first.
      }
    }
  }

  return {
    async savePausedRun(connectionId, run) {
      const root = await pausedRoot(connectionId, true);
      if (root === null || !PAUSED_ID.test(run.id) || run.call.type === "scopes") {
        throw new Error(`The paused run ${run.id} of ${connectionId} cannot be kept.`);
      }
      const file = `${run.pausedAt}-${run.call.type}-${run.id}.json`;
      await host.files.writeText(root, file, JSON.stringify(run));
      const files = await pausedFiles(root);
      for (const oldest of files.slice(0, Math.max(0, files.length - PAUSED_RUN_LIMIT))) {
        await host.files.remove(root, oldest.file);
      }
      // Another run of this connection may be mid-take right now, so only
      // a file old enough to have been left behind is removed.
      await removeTaken(root, host.clock.wallTime() - TAKE_LIMIT_MS);
    },

    async readPausedRun(connectionId, id) {
      const root = await pausedRoot(connectionId, false);
      const found = root === null ? null : await pausedFile(root, id);
      return root === null || found === null ? null : readPaused(root, found.file);
    },

    async takePausedRun(connectionId, id) {
      const root = await pausedRoot(connectionId, false);
      const found = root === null ? null : await pausedFile(root, id);
      if (root === null || found === null) {
        return null;
      }
      // Renamed before it is read: of two answers for one run, the
      // second finds no file to rename, so only one resumes the run.
      const taken = `${TAKEN_PREFIX}${host.clock.wallTime()}-${toHex(host.random.bytes(ID_BYTES))}`;
      try {
        await host.files.move({ root, target: found.file }, { root, target: taken });
      } catch {
        // Another answer took it first.
        return null;
      }
      const run = await readPaused(root, taken);
      await host.files.remove(root, taken);
      return run;
    },

    async countPausedRuns(connectionId) {
      const root = await pausedRoot(connectionId, false);
      return root === null ? 0 : (await pausedFiles(root)).length;
    },

    async removePausedRuns(connectionId, only) {
      const root = await pausedRoot(connectionId, false);
      if (root === null) {
        return;
      }
      const files = await pausedFiles(root);
      for (const each of files.filter((file) => only === undefined || file.kind === only)) {
        await host.files.remove(root, each.file);
      }
      // Every paused run is going, so a take in progress may lose its
      // file too. A taken file is not known to be a chat turn, so it
      // stays when only the chat turn is removed.
      if (only === undefined) {
        await removeTaken(root);
      }
    },
  };
}
