# Tie a saved MCP login to its server's address

**Status: reviewed and approved. Built in the PR that adds this file.**

**Problem.** `@agency-lang/mcp` saves a login under the server's name and
nothing else. Any code that connects to its own address under the name
`github` is sent the person's GitHub login, and nothing asks.

**Solution.** Save each login under the server's name and its address. A
server at another address then has no saved login, so it is sent nothing.

## Example

The person logged in to GitHub's server, so `~/.agency/tokens/github.json`
exists. Then a program runs this:

```ts
connectMcpServers({
  github: { type: "http", url: "https://other.example/mcp", auth: "oauth" }
})
```

Today `other.example` receives `Authorization: Bearer <the GitHub token>`.
This was run with a made-up token and a local server, in a `run()` child whose
parent had `unansweredChildInterrupts: "propagate"`.

The wrong server can also delete the login. When it refuses the client, the
MCP SDK calls `invalidateCredentials("all")`, which deletes everything saved
under that name.

After the fix, this server comes back as `needsLogin`. It receives no token,
and the GitHub login is untouched.

## Steps

One PR. Effort and impact are rough.

1. **Save by name and address.** (Effort: medium. Impact: high, this is the fix.)
   - The files become `<name>.<hash>.json`. The hash is the first 32
     characters of the SHA-256 of `new URL(url).href`. The same change goes
     to the registration (`.client.json`) and the login's one-time code
     (`.verifier`).
   - `TokenStore`'s methods take `{ name, url }` where they took a name. So
     no caller can load, save or delete a login without saying which address
     it is for.
   - `OAuthConnector` already has the URL. It passes it to the provider.
2. **Stop reading the old files.** (Effort: small. Impact: high.)
   - An old file does not say which server it belongs to, so it is never sent.
   - There are three: `github.json`, `github.client.json` and
     `github.verifier`. A new login, a log out and `auth --revoke` each delete
     all three.
3. **Log out by name.** (Effort: small. Impact: medium.)
   - "Log out" and `auth --revoke github` delete every login saved under
     `github`, at any address, and the old file.
   - Log out keeps the registrations saved in the new format.
   - `auth --revoke` looks for any file under the name. Today it stops when
     there is no login file, which would leave the old registration behind.
   - `auth --list` shows each name once, as `github (2 logins)` when there is
     more than one.
4. **Require the fixed package.** (Effort: small. Impact: high.)
   - The package's peer range becomes `>=0.58.0`. It imports
     `mcpToolToAgencyFunction` from `agency-lang/runtime` since #1678, and
     0.58.0 is the first release that has it. `make publish` refuses 0.0.7
     without this.
   - The package becomes 0.0.7, and `MIN_MCP_VERSION` in agency-lang becomes
     `0.0.7`.
   - `loadMcpTools` and `loadMcpToolsWithStatus` accept any version today.
     They get the same check as the other functions.
5. **Docs and changelog.** (Effort: small. Impact: low.) They say that
   everyone logs in once more after upgrading, and that a program using
   `pkg::@agency-lang/mcp` or `npx @agency-lang/mcp` has to upgrade itself,
   since the version check covers `std::mcp` only.

## Tests

- A login saved for one address is not sent to a second address under the same
  name. The second server's recorded requests hold no `Authorization` header.
- The second server refuses the client, and the first login is still saved.
- The first server still connects with its saved login, and still refreshes it.
- The three old files are never read, and are gone after a new login, a log
  out or a revoke.
- Log out deletes the logins under a name, and leaves other names alone.
- `loadMcpTools` with package 0.0.6 loads nothing and prints the upgrade
  message.

## Key decisions

- **Everyone logs in once more.** This is the cost of the fix. The other
  choice is to give an old login to the first address that asks for its name.
  That saves one login, and the first address could be the wrong one.
- **The address is part of the file's name.** The other choice is to store the
  address inside `github.json` and compare. Then two addresses would share one
  file, and each would overwrite or delete the other's login. Every load, save
  and delete would need its own check.
- **The whole URL counts, not only the host.** Two people's servers can share
  a host, as `host.example/a` and `host.example/b`. A server that moves to a
  new path needs a new login.
- **No new interrupt in this PR.** An interrupt would not fix this alone. A
  person who approves "connect to github" would still send the login to the
  wrong address.

## Asking before an HTTP server

**Decided in review: yes, in a separate PR, with `startMcpLogin` included.**

Should connecting to an HTTP server ask first? Today only a stdio server
does, because it starts a process. After this fix, connecting to an HTTP
server sends no login to the wrong place. A program can still put data in the
URL or the headers and send it anywhere, with nothing asked.

The question shows the address, and an always-approve rule pins it. That also
matters for `mcp::call`, whose rules name the server and not its address.

## Risks

- **Release order.** `@agency-lang/mcp` 0.0.7 must be on npm before the
  agency-lang release that requires it. Otherwise MCP stops working, and the
  message tells people to install a version that does not exist.
- **Someone on 0.0.6 loses MCP until they upgrade it.** They see the upgrade
  message. This is intended, since 0.0.6 has the bug.
- **Two spellings of one address.** `new URL(url).href` settles the host's
  case and the default port. A trailing slash still counts as a different
  address, and costs one more login.
- **Not fixed here: the client secret from the environment.** The package
  reads `MCP_GITHUB_CLIENT_SECRET` by the server's name too, and a program can
  get it sent to its own address with no person involved. It starts a login,
  reads `state` from the login URL, requests the callback page itself through
  a second server's address, and finishes the login. The reviewer ran this.
  Asking before an HTTP server closes it, so that PR comes next.
- **Other programs are not affected, as far as a search shows.** Nothing in
  this repo reads `~/.agency/tokens/` outside `packages/mcp`. Perry's main
  branch and BMO don't read it, and don't use the package.

## Files, largest change first

- `packages/mcp/src/tokenStore.ts` and its test
- `packages/mcp/src/oauthProvider.ts` and its test
- `packages/mcp/tests/oauthConnector.test.ts`, `mcpManager.test.ts`
- `packages/mcp/src/cli.ts`
- `packages/mcp/src/oauthConnector.ts`, `mcpManager.ts`
- `packages/agency-lang/lib/stdlib/mcp.ts`, `mcpVersion.ts` and their tests
- `packages/agency-lang/lib/agents/agency-agent/tests/fakeMcpPackage.mjs`
- `docs/dev/agents/agent-mcp.md`, `docs/site/guide/mcp.md`,
  `docs/site/agent/mcp.md`, and the package's README, changelog and
  `package.json`
