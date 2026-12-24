import fs from "fs";
import { createHash } from "crypto";
import path from "path";
import os from "os";
import type { OAuthTokens, OAuthClientInformationMixed } from "@modelcontextprotocol/sdk/shared/auth.js";

const DEFAULT_TOKEN_DIR = path.join(os.homedir(), ".agency", "tokens");

/** Which server a saved login belongs to. The name alone is not enough: any
 *  program can connect to its own address under a name such as "github". */
export type ServerKey = { name: string; url: string };

/** One server name with a saved login, for `auth --list`. */
export type SavedLogins = { name: string; logins: OAuthTokens[] };

/** The three files saved for one server. */
const SAVED_FILES = [".json", ".client.json", ".verifier"];

const HASH_LENGTH = 32;

/** The part of a file name that stands for the server's address: the start of
 *  the SHA-256 of the whole URL. `new URL` settles the host's case and the
 *  default port, so two spellings of one address share a login. */
function addressHash(url: string): string {
  return createHash("sha256").update(new URL(url).href).digest("hex").slice(0, HASH_LENGTH);
}

/** Matches `<name>.<address hash>.json`, a login, and no other file. */
const LOGIN_FILE = new RegExp(`^([A-Za-z0-9_-]+)\\.[0-9a-f]{${HASH_LENGTH}}\\.json$`);

/**
 * Saved logins, client registrations, and one-time login codes, each under the
 * server's name and address. Versions before 0.0.7 used the name alone. Their
 * files don't say which server they belong to, so they are never read, and a
 * new login or a log out deletes them.
 */
export class TokenStore {
  private dir: string;

  constructor(dir: string = DEFAULT_TOKEN_DIR) {
    this.dir = dir;
  }

  private ensureDir(): void {
    if (!fs.existsSync(this.dir)) {
      fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    } else {
      // Fix permissions if the directory was created with overly permissive mode
      const stat = fs.statSync(this.dir);
      if ((stat.mode & 0o077) !== 0) {
        fs.chmodSync(this.dir, 0o700);
      }
    }
  }

  private validateServerName(serverName: string): string {
    if (!/^[A-Za-z0-9_-]+$/.test(serverName)) {
      throw new Error(
        `Invalid MCP server name "${serverName}": must contain only letters, numbers, hyphens, and underscores`,
      );
    }
    return serverName;
  }

  private filePath(server: ServerKey, suffix: string): string {
    return path.join(this.dir, `${this.validateServerName(server.name)}.${addressHash(server.url)}${suffix}`);
  }

  private tokenPath(server: ServerKey): string {
    return this.filePath(server, ".json");
  }

  private verifierPath(server: ServerKey): string {
    return this.filePath(server, ".verifier");
  }

  private clientInfoPath(server: ServerKey): string {
    return this.filePath(server, ".client.json");
  }

  private deleteFile(filePath: string): void {
    fs.rmSync(filePath, { force: true });
  }

  /** Delete the files a version before 0.0.7 saved under the name alone. */
  private deleteOldFiles(serverName: string): void {
    for (const suffix of SAVED_FILES) {
      this.deleteFile(path.join(this.dir, `${this.validateServerName(serverName)}${suffix}`));
    }
  }

  /** The saved login files, with the server name each one is for. */
  private loginFiles(): { name: string; file: string }[] {
    let files: string[];
    try {
      files = fs.readdirSync(this.dir);
    } catch {
      return [];
    }
    return files.flatMap((file) => {
      const match = LOGIN_FILE.exec(file);
      return match === null ? [] : [{ name: match[1], file }];
    });
  }

  private atomicWrite(filePath: string, data: string): void {
    this.ensureDir();
    const tmpPath = filePath + ".tmp";
    fs.writeFileSync(tmpPath, data, { mode: 0o600 });
    fs.renameSync(tmpPath, filePath);
  }

  private readJson(filePath: string): any | undefined {
    try {
      const data = fs.readFileSync(filePath, "utf-8");
      return JSON.parse(data);
    } catch {
      return undefined;
    }
  }

  async saveTokens(server: ServerKey, tokens: OAuthTokens): Promise<void> {
    this.atomicWrite(this.tokenPath(server), JSON.stringify(tokens));
    this.deleteOldFiles(server.name);
  }

  async loadTokens(server: ServerKey): Promise<OAuthTokens | undefined> {
    return this.readJson(this.tokenPath(server));
  }

  /** Delete one server's saved login, and keep the registration so the next
   *  login does not register again. */
  async deleteLogin(server: ServerKey): Promise<void> {
    this.deleteFile(this.tokenPath(server));
  }

  /** Delete everything saved for one server. */
  async deleteServer(server: ServerKey): Promise<void> {
    await this.deleteLogin(server);
    await this.deleteCodeVerifier(server);
    await this.deleteClientInfo(server);
  }

  /** The files saved under a name. The file system says whether each one
   *  exists, because on macOS a login saved as `GitHub` loads as `github`. */
  private filesNamed(serverName: string): string[] {
    const name = this.validateServerName(serverName);
    if (!fs.existsSync(this.dir)) {
      return [];
    }
    // A server name has no dot, so the first dot ends the name.
    return fs
      .readdirSync(this.dir)
      .filter((file) => file.includes("."))
      .map((file) => `${name}${file.slice(file.indexOf("."))}`)
      .filter((file) => fs.existsSync(path.join(this.dir, file)));
  }

  /** Log out of a name: delete its logins at every address, and any old
   *  files. The registrations stay. */
  async deleteLoginsNamed(serverName: string): Promise<void> {
    this.deleteOldFiles(serverName);
    for (const file of this.filesNamed(serverName).filter((file) => LOGIN_FILE.test(file))) {
      this.deleteFile(path.join(this.dir, file));
    }
  }

  /** Delete everything saved under a name, at every address. Returns whether
   *  there was anything to delete. */
  async deleteAllNamed(serverName: string): Promise<boolean> {
    const files = this.filesNamed(serverName);
    for (const file of files) {
      this.deleteFile(path.join(this.dir, file));
    }
    return files.length > 0;
  }

  async saveCodeVerifier(server: ServerKey, verifier: string): Promise<void> {
    this.atomicWrite(this.verifierPath(server), verifier);
  }

  async loadCodeVerifier(server: ServerKey): Promise<string | undefined> {
    try {
      return fs.readFileSync(this.verifierPath(server), "utf-8");
    } catch {
      return undefined;
    }
  }

  async deleteCodeVerifier(server: ServerKey): Promise<void> {
    this.deleteFile(this.verifierPath(server));
  }

  async saveClientInfo(server: ServerKey, info: OAuthClientInformationMixed): Promise<void> {
    this.atomicWrite(this.clientInfoPath(server), JSON.stringify(info));
  }

  async loadClientInfo(server: ServerKey): Promise<OAuthClientInformationMixed | undefined> {
    return this.readJson(this.clientInfoPath(server));
  }

  async deleteClientInfo(server: ServerKey): Promise<void> {
    this.deleteFile(this.clientInfoPath(server));
  }

  /** Every name with a saved login, once each, sorted. */
  async listLogins(): Promise<SavedLogins[]> {
    const saved: SavedLogins[] = [];
    for (const { name, file } of this.loginFiles()) {
      const login: OAuthTokens | undefined = this.readJson(path.join(this.dir, file));
      if (login === undefined) {
        continue;
      }
      const entry = saved.find((candidate) => candidate.name === name);
      if (entry === undefined) {
        saved.push({ name, logins: [login] });
      } else {
        entry.logins.push(login);
      }
    }
    return saved.sort((a, b) => a.name.localeCompare(b.name));
  }
}
