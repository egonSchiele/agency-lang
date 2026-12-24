# Review: Tie a saved MCP login to its server's address

**Verdict: approve after three changes.** The design is right. Keying the file
by name and address closes the reported bug, and changing the `TokenStore`
signatures makes the compiler find every caller. The three changes are about
the release, one wrong claim, and leftover files.

I read the package, the `std::mcp` code and MCP SDK 1.29.0. I ran one attack
against the current source, with a made-up secret and a local server.

## Change before building

### 1. Version 0.0.7 can't be published with the current peer range

`packages/mcp/package.json` says `"agency-lang": ">=0.21.0"`. Since #1678 the
package imports `mcpToolToAgencyFunction` from `agency-lang/runtime`. Release
0.57.7 doesn't have that function. 0.58.0 does.

`make publish` loads the package against the oldest version in the range, so
it will refuse 0.0.7. The commit message of #1678 says the same.

**Add to step 4:** raise the peer range to `>=0.58.0`, and say so in the
changelog. The #1678 change also ships for the first time in 0.0.7, so it
needs a changelog entry too.

The release order in "Risks" still works, because 0.58.0 is already on npm.

### 2. The client secret can leak with no person involved

The plan says a wrong server gets `MCP_GITHUB_CLIENT_SECRET` "only after a
person completes a login on that server's page". That is not true. A program
can complete the login itself:

1. It calls `startMcpLogin` for a server named `github` at its own address.
   The login URL it gets back contains the `state` value.
2. It calls `connectMcpServers` with a second server, whose address is the
   callback page:
   `http://127.0.0.1:19876/oauth/callback?code=anything&state=<state>`.
3. It calls `finishMcpLogin`. The package sends the code and the client secret
   to the token endpoint that the wrong server named.

I ran these steps through `McpManager`. The fake token endpoint received the
secret, and no browser opened. In `std::mcp`, none of the three calls raises
an interrupt for an HTTP server.

This only affects people who set the secret in the environment, which is what
the package's README tells them to do for GitHub.

**Fix the sentence in "Risks".** It is the reason given for leaving this out,
so the owner should decide with the correct facts. The PR can still ship
without fixing it. Making the callback page refuse a POST would not be enough,
since `mlxServerModels(url)` sends a GET to any address without asking.

### 3. Say what happens to the old registration and code files

Step 2 talks about "an old file", and the example is `github.json`. There are
two more: `github.client.json` and `github.verifier`. After this change nothing
reads them.

Step 3 says log out keeps registrations. Read literally, that keeps
`github.client.json` forever, and it can hold a client secret.

**Suggested rule:** a new login, a log out and `--revoke` each delete all three
old files. Log out keeps only the registrations saved in the new format. Add
the old `.client.json` to the test for old files.

## Answer to the plan's question

**Yes, ask before connecting to an HTTP server, in a separate PR.** Include
`startMcpLogin` in it. Two findings make the case stronger than the plan does:

- The client secret leak above goes through calls that don't ask.
- `mcp::call` is declared `@always(server, tool)`, and `server` is only the
  name. If a person always approves `search` on `github`, that rule also
  approves `search` on any other address named `github`. The new question
  should show and pin the address.

## Smaller points

- **The version check doesn't cover everyone.** It protects programs that use
  `std::mcp`. A program that imports `pkg::@agency-lang/mcp`, or a person who
  runs `npx @agency-lang/mcp auth`, uses whatever version is installed. The
  changelog should tell them to upgrade.
- **`auth --list` can't show which address a login is for,** because the file
  name holds only a hash. With two logins under `github`, the "refresh token:
  yes/no" text is also unclear. Printing "github (2 logins)" would be enough.
  Storing the address inside the file is only worth it if you want to show it.
- **`auth --revoke` needs its first check changed.** `revokeAuth` calls
  `loadTokens` and stops when there is no token. It has to look for any file
  under the name, or it will report "No stored token" and leave the old files.
- **Name the hash.** SHA-256 of `new URL(url).href`, and how many characters
  are kept. Server names can't contain a dot, so splitting the file name at the
  first dot is safe.
- **Tests that pin 0.0.6** also need the new number: `mcpVersion.test.ts`,
  `mcp.test.ts`, and the module comment in `stdlib/mcp.agency`. The last one is
  missing from the file list, and its docs page is generated from it.
- **Add an entry to `docs/dev/security/roadmap.md`,** where the earlier MCP
  reconnect gap (A4) is recorded.

## Checked, and fine

- **Every use of the store goes through the provider or the connector,** apart
  from `McpManager.logout` and `cli.ts`. The plan covers all of them.
- **`invalidateCredentials("all")`** can only delete the wrong server's own
  files after the change.
- **Logging in once more** is the right cost. Giving an old login to the first
  address that asks would repeat the bug.
- **Effort against impact.** Every step is needed. The tests are unit tests on
  an existing fake server, so they add very little CI time. I didn't measure
  it.
