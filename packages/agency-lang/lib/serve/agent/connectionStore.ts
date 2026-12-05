// Where the offering side keeps each connection: who the caller is, a hash
// of the connection's secret, and the chat so far. See
// docs/dev/hosting/agent-connections.md.
import path from "path";
import type { MessageJSON } from "smoltalk";
import { z } from "zod";
import type { Host, Root } from "../../host/host.js";
import { agencyHomeDir } from "../../runtime/agencyHome.js";
import { sha256Hex, toHex } from "../../utils/hash.js";
import { constantTimeStringEqual } from "../http/auth.js";
import { callerSchema, type Caller } from "./messages.js";

const CONNECTIONS_DIR = "connections";
const CONNECTION_FILE = "connection.json";
const CONNECTION_ID = /^conn-[0-9a-f]{12}$/;
const ID_BYTES = 6;
/** A secret too long to guess: 128 bits. */
export const CONNECTION_SECRET_BYTES = 16;
const ID_ATTEMPTS = 20;

const storedConnectionSchema = z.object({
  id: z.string(),
  secretHash: z.string(),
  caller: callerSchema,
  /** A hash of the key that verified the caller, or null for a caller
   *  that proved no name. The handler checks it against the keys it holds
   *  now, so removing or changing a key ends the connections it made. */
  keyHash: z.string().nullable(),
  createdAt: z.number(),
  messages: z.array(z.unknown()),
});

export type StoredConnection = Omit<z.infer<typeof storedConnectionSchema>, "messages"> & {
  messages: MessageJSON[];
};

/** What a caller sends to use a connection. */
export type ConnectionCredentials = { id: string; secret: string };

export type ConnectionStore = {
  /** `keyHash` is a hash of the key that verified the caller, or null. */
  create(caller: Caller, keyHash: string | null): Promise<ConnectionCredentials>;
  /** The connection, or null when the id is unknown or the secret is wrong. */
  open(id: string, secret: string): Promise<StoredConnection | null>;
  saveMessages(id: string, messages: MessageJSON[]): Promise<void>;
};

export function isConnectionId(text: string): boolean {
  return CONNECTION_ID.test(text);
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

  return {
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
      const connection = await read(id);
      if (connection === null) {
        throw new Error(`There is no connection ${id}.`);
      }
      await write({ ...connection, messages });
    },
  };
}
