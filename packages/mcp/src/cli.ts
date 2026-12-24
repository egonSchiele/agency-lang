#!/usr/bin/env node

import { readMcpConfig } from "./configReader.js";
import { OAuthConnector } from "./oauthConnector.js";
import { TokenStore } from "./tokenStore.js";
import { isOAuthServer } from "./types.js";
import type { McpHttpServerConfig } from "./types.js";
import type { OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";

const store = new TokenStore();
const args = process.argv.slice(2);

async function main() {
  if (args.includes("--list")) {
    await listAuth();
  } else if (args.includes("--revoke")) {
    const idx = args.indexOf("--revoke");
    const serverName = args[idx + 1];
    if (!serverName) {
      console.error("Usage: @agency-lang/mcp auth --revoke <server-name>");
      process.exit(1);
    }
    await revokeAuth(serverName);
  } else if (args[0] === "auth" && args[1]) {
    await authServer(args[1]);
  } else {
    console.error(
      "Usage: @agency-lang/mcp auth <server-name> | --list | --revoke <server-name>",
    );
    process.exit(1);
  }
}

async function authServer(serverName: string): Promise<void> {
  const config = readMcpConfig();
  if (!config[serverName]) {
    const available = Object.keys(config);
    console.error(
      `MCP server "${serverName}" not found in agency.json. Available servers: ${
        available.length > 0 ? available.join(", ") : "(none)"
      }`,
    );
    process.exit(1);
  }

  if (!isOAuthServer(config[serverName])) {
    console.error(`MCP server "${serverName}" is not configured with auth: "oauth".`);
    process.exit(1);
  }

  const httpConfig = config[serverName] as McpHttpServerConfig;

  const existing = await store.loadTokens({ name: serverName, url: httpConfig.url });
  if (existing) {
    console.log(`Token already exists for "${serverName}". Use --revoke to remove it first.`);
    return;
  }

  console.log(`Starting OAuth authorization for "${serverName}"...`);

  const connector = new OAuthConnector(serverName, httpConfig.url, store, {
    timeoutMs: httpConfig.authTimeout,
    clientId: httpConfig.clientId,
    clientSecret: httpConfig.clientSecret,
  });

  try {
    const { client } = await connector.connect();
    console.log(`Successfully authorized "${serverName}". Token stored.`);
    await client.close();
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    console.error(`Authorization failed for "${serverName}": ${msg}`);
    process.exit(1);
  }
}

async function listAuth(): Promise<void> {
  const saved = await store.listLogins();
  if (saved.length === 0) {
    console.log("No stored OAuth tokens.");
    return;
  }
  console.log("Stored OAuth tokens:");
  for (const { name, logins } of saved) {
    console.log(`  ${name} (${describeLogins(logins)})`);
  }
}

/** One name can have a login at more than one address. */
function describeLogins(logins: OAuthTokens[]): string {
  if (logins.length > 1) {
    return `${logins.length} logins`;
  }
  return `refresh token: ${logins[0].refresh_token ? "yes" : "no"}`;
}

async function revokeAuth(serverName: string): Promise<void> {
  if (await store.deleteAllNamed(serverName)) {
    console.log(`Removed everything saved for "${serverName}".`);
  } else {
    console.log(`Nothing is saved for "${serverName}".`);
  }
}

main().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
