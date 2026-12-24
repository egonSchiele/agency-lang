import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { TokenStore, type ServerKey } from "../src/tokenStore.js";
import fs from "fs";
import path from "path";
import os from "os";

function serverAt(name: string, url = "https://example.com/mcp"): ServerKey {
  return { name, url };
}

describe("TokenStore", () => {
  let store: TokenStore;
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agency-token-test-"));
    store = new TokenStore(tmpDir);
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("should return undefined when no tokens exist", async () => {
    const tokens = await store.loadTokens(serverAt("github"));
    expect(tokens).toBeUndefined();
  });

  it("should save and load tokens", async () => {
    const tokens = { access_token: "abc", token_type: "bearer" };
    await store.saveTokens(serverAt("github"), tokens);
    const loaded = await store.loadTokens(serverAt("github"));
    expect(loaded).toEqual(tokens);
  });

  it("should overwrite existing tokens", async () => {
    await store.saveTokens(serverAt("github"), { access_token: "old", token_type: "bearer" });
    await store.saveTokens(serverAt("github"), { access_token: "new", token_type: "bearer" });
    const loaded = await store.loadTokens(serverAt("github"));
    expect(loaded?.access_token).toBe("new");
  });

  it("deleteLogin deletes the login and keeps the registration", async () => {
    const info = { client_id: "client-1", redirect_uris: ["http://127.0.0.1:19876/oauth/callback"] };
    await store.saveTokens(serverAt("linear"), { access_token: "abc", token_type: "bearer" });
    await store.saveClientInfo(serverAt("linear"), info);
    await store.deleteLogin(serverAt("linear"));
    expect(await store.loadTokens(serverAt("linear"))).toBeUndefined();
    expect(await store.loadClientInfo(serverAt("linear"))).toEqual(info);
  });

  it("deleteServer deletes the login", async () => {
    await store.saveTokens(serverAt("github"), { access_token: "abc", token_type: "bearer" });
    await store.deleteServer(serverAt("github"));
    const loaded = await store.loadTokens(serverAt("github"));
    expect(loaded).toBeUndefined();
  });

  it("should save and load PKCE code verifier", async () => {
    await store.saveCodeVerifier(serverAt("github"), "verifier123");
    const loaded = await store.loadCodeVerifier(serverAt("github"));
    expect(loaded).toBe("verifier123");
  });

  it("should delete PKCE code verifier", async () => {
    await store.saveCodeVerifier(serverAt("github"), "verifier123");
    await store.deleteCodeVerifier(serverAt("github"));
    const loaded = await store.loadCodeVerifier(serverAt("github"));
    expect(loaded).toBeUndefined();
  });

  it("should save and load client info", async () => {
    const info = { client_id: "my-client", client_secret: "secret" };
    await store.saveClientInfo(serverAt("github"), info);
    const loaded = await store.loadClientInfo(serverAt("github"));
    expect(loaded).toEqual(info);
  });

  it("should list stored server names", async () => {
    await store.saveTokens(serverAt("github"), { access_token: "a", token_type: "bearer" });
    await store.saveTokens(serverAt("slack"), { access_token: "b", token_type: "bearer" });
    const saved = await store.listLogins();
    expect(saved.map((entry) => entry.name)).toEqual(["github", "slack"]);
  });

  describe("two addresses under one name", () => {
    const real = serverAt("github", "https://github.example/mcp");
    const other = serverAt("github", "https://other.example/mcp");
    const login = { access_token: "real", token_type: "bearer" };

    it("a login saved for one address is not found at another", async () => {
      await store.saveTokens(real, login);
      await store.saveClientInfo(real, { client_id: "c1" });
      await store.saveCodeVerifier(real, "v1");
      expect(await store.loadTokens(other)).toBeUndefined();
      expect(await store.loadClientInfo(other)).toBeUndefined();
      expect(await store.loadCodeVerifier(other)).toBeUndefined();
    });

    it("a different path on the same host is a different server", async () => {
      await store.saveTokens(serverAt("github", "https://host.example/a"), login);
      expect(await store.loadTokens(serverAt("github", "https://host.example/b"))).toBeUndefined();
    });

    it("the host's case and the default port do not matter", async () => {
      await store.saveTokens(real, login);
      expect(await store.loadTokens(serverAt("github", "https://GitHub.example:443/mcp"))).toEqual(login);
    });

    it("deleteServer at one address leaves the other login alone", async () => {
      await store.saveTokens(real, login);
      await store.deleteServer(other);
      expect(await store.loadTokens(real)).toEqual(login);
    });

    it("listLogins shows the name once, with both logins", async () => {
      await store.saveTokens(real, login);
      await store.saveTokens(other, login);
      expect(await store.listLogins()).toEqual([{ name: "github", logins: [login, login] }]);
    });

    it("deleteLoginsNamed deletes both logins, keeps the registrations, and leaves other names", async () => {
      await store.saveTokens(real, login);
      await store.saveTokens(other, login);
      await store.saveClientInfo(real, { client_id: "c1" });
      await store.saveTokens(serverAt("github-2"), login);
      await store.deleteLoginsNamed("github");
      expect((await store.listLogins()).map((entry) => entry.name)).toEqual(["github-2"]);
      expect(await store.loadClientInfo(real)).toEqual({ client_id: "c1" });
    });

    it("deleteAllNamed deletes everything under the name, and says whether there was anything", async () => {
      await store.saveTokens(real, login);
      await store.saveClientInfo(other, { client_id: "c1" });
      await store.saveTokens(serverAt("github-2"), login);
      expect(await store.deleteAllNamed("github")).toBe(true);
      expect(await store.deleteAllNamed("github")).toBe(false);
      expect(await store.loadClientInfo(other)).toBeUndefined();
      expect(await store.loadTokens(serverAt("github-2"))).toEqual(login);
    });
  });

  // macOS ignores the case of a file name, and Linux does not. A log out has
  // to delete whatever a login under the same spelling would have loaded.
  describe("a name that differs from the saved one only by case", () => {
    const login = { access_token: "abc", token_type: "bearer" };

    async function saveAsGitHub(): Promise<{ sameFile: boolean }> {
      await store.saveTokens(serverAt("GitHub"), login);
      return { sameFile: (await store.loadTokens(serverAt("github"))) !== undefined };
    }

    it("deleteLoginsNamed deletes the login when it is the same file, and only then", async () => {
      const { sameFile } = await saveAsGitHub();
      await store.deleteLoginsNamed("github");
      expect(await store.loadTokens(serverAt("github"))).toBeUndefined();
      expect(await store.loadTokens(serverAt("GitHub"))).toEqual(sameFile ? undefined : login);
    });

    it("deleteAllNamed does the same, and says whether it deleted anything", async () => {
      const { sameFile } = await saveAsGitHub();
      expect(await store.deleteAllNamed("github")).toBe(sameFile);
      expect(await store.loadTokens(serverAt("GitHub"))).toEqual(sameFile ? undefined : login);
    });
  });

  describe("files saved before 0.0.7, under the name alone", () => {
    const OLD_FILES = ["github.json", "github.client.json", "github.verifier"];

    beforeEach(() => {
      for (const file of OLD_FILES) {
        fs.writeFileSync(path.join(tmpDir, file), JSON.stringify({ access_token: "old", client_id: "old" }));
      }
    });

    function oldFilesLeft(): string[] {
      return OLD_FILES.filter((file) => fs.existsSync(path.join(tmpDir, file)));
    }

    it("are never read or listed", async () => {
      expect(await store.loadTokens(serverAt("github"))).toBeUndefined();
      expect(await store.loadClientInfo(serverAt("github"))).toBeUndefined();
      expect(await store.loadCodeVerifier(serverAt("github"))).toBeUndefined();
      expect(await store.listLogins()).toEqual([]);
    });

    it("are deleted by a new login under the name", async () => {
      await store.saveTokens(serverAt("github"), { access_token: "new", token_type: "bearer" });
      expect(oldFilesLeft()).toEqual([]);
    });

    it("are deleted by a log out", async () => {
      await store.deleteLoginsNamed("github");
      expect(oldFilesLeft()).toEqual([]);
    });

    it("are deleted by a revoke, which reports that it found something", async () => {
      expect(await store.deleteAllNamed("github")).toBe(true);
      expect(oldFilesLeft()).toEqual([]);
    });

    it("stay when another name logs in", async () => {
      await store.saveTokens(serverAt("slack"), { access_token: "new", token_type: "bearer" });
      expect(oldFilesLeft()).toEqual(OLD_FILES);
    });
  });

  it("should reject server names with path traversal characters", async () => {
    await expect(store.saveTokens(serverAt("../evil"), { access_token: "x", token_type: "bearer" }))
      .rejects.toThrow(/Invalid MCP server name/);
    await expect(store.saveTokens(serverAt("foo/bar"), { access_token: "x", token_type: "bearer" }))
      .rejects.toThrow(/Invalid MCP server name/);
    await expect(store.saveTokens(serverAt("foo bar"), { access_token: "x", token_type: "bearer" }))
      .rejects.toThrow(/Invalid MCP server name/);
  });

  it("should allow valid server names with hyphens and underscores", async () => {
    await store.saveTokens(serverAt("my-server_1"), { access_token: "x", token_type: "bearer" });
    const loaded = await store.loadTokens(serverAt("my-server_1"));
    expect(loaded?.access_token).toBe("x");
  });

  it("should set file permissions to 0600", async () => {
    await store.saveTokens(serverAt("github"), { access_token: "abc", token_type: "bearer" });
    const [file] = fs.readdirSync(tmpDir);
    const stat = fs.statSync(path.join(tmpDir, file));
    expect(stat.mode & 0o777).toBe(0o600);
  });
});
