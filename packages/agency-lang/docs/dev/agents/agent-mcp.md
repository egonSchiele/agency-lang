# MCP servers in `agency agent`

`agency agent` connects to the MCP servers in the agent's `settings.json` and the project's `agency.json`, and gives the model their tools. A server that needs a login (OAuth) is never logged in to at startup. The user logs in from the `/mcp` menu. This doc covers where server state lives, how a login runs, and the rules that keep a login from starting on its own.

How agency-lang finds the optional `@agency-lang/mcp` package is in `docs/dev/stdlib/mcp-package-loading.md`.

## When servers connect

Starting a stdio server runs its `command`, and connecting to an HTTP server sends it a saved login or headers. So both raise `mcp::connect { server, command, env, url }` first (see "The question before connecting" below). The session's policy answers that question, or the person is asked. So the agent connects in two steps:

1. **Startup** (`maybeLoadMcp` in `agent.agency`'s `main`): read the config and store it in the package with `configureMcpServers`. Nothing connects, and nothing is asked. The servers are process state, so the session run, which `main` starts after, uses them too.
2. **Each turn**: `getMcpTools()` first calls `startPendingMcpServers()`, which connects every stored server the package has no record for (`connectPendingMcpServers`), and prints a line for each one that needs a login or failed. The connect's `mcp::connect` is an approval like any other, and the session's policy handler asks about it (`docs/dev/agents/agent-sessions.md`). After the first turn, nothing is pending, so later turns connect nothing.

A turn always runs fresh, in every process, so a resumed session connects on its first turn too. The stored config lives in the package, which a checkpoint does not hold.

## Where server state lives

The package keeps one connection manager per process (`packages/mcp/src/mcpManager.ts`). It holds one record per server:

```ts
{ status: "connected", tools: McpTool[] }
{ status: "needsLogin" }
{ status: "failed", message: string }
```

Nothing in agency-lang keeps a copy. `getMcpTools()` (`lib/agents/agency-agent/lib/mcp.agency`) asks `std::mcp`'s `mcpServerStates()` on every turn, and the agent rebuilds its tool list every turn (`cliTools`). So a login or a log out in `/mcp` changes the tools on the next message.

No Agency global holds the states or the tools. A resumed session replaces every Agency `let` global with the saved one (`docs/dev/agents/agent-sessions.md`, "How a resume works"). A copy in a global would bring back the old process's states, and tools whose connections no longer exist. The test `toolsSurviveARestore` in `tests/mcpMenu.agency` restores a checkpoint taken before a login and checks that the tools are still there.

## The two login modes

Each server has a login mode in the manager:

- **Ask first.** When a connection needs a login, the package starts one and waits up to `authTimeout`. It hands the login URL to `onOAuthRequired`, or opens the browser when there is no callback. `mcp()`, `mcpRaw()`, `loadMcpTools`, `loadMcpToolsWithStatus`, and `npx @agency-lang/mcp auth` use this mode.
- **Never on its own.** When a connection needs a login, it fails at once with `NeedsLoginError`, and the record becomes `needsLogin`.

A server gets "never on its own" the first time one of the 0.0.6 exports (`connectServer`, `startLogin`, `logout`, `disconnectServer`) is called for it. It keeps that mode for the rest of the process, including when `mcpRaw()` is later called for it. The rule covers every connection the manager builds, including the one `callTool` builds when a server has no connection, for example after a log out. The agent uses only the 0.0.6 exports, so nothing in the agent starts a login except the menu.

## Logging in

A login runs in two steps, with ordinary Agency code between them:

1. `startMcpLogin(merged, name)` starts the callback page on port 19876 and returns the login page URL. It ignores a saved login, so "Log in again" works while the old login still works.
2. The menu calls `openUrl(url)`. That raises `std::openUrl`, which the user's policy answers or the user is asked. A rejected or failed open still prints the URL.
3. `finishMcpLogin(name)` waits for the browser to come back to the callback page, saves the new login, connects, and returns the server's state.

The wait in step 3 lasts at most the server's `authTimeout` (default 5 minutes), counted from `finishMcpLogin`, not from `startMcpLogin`. The time between them is the approval question, which can take a long time. When the login fails, times out, or is cancelled, the saved login and any old connection stay as they were.

Escape while the agent waits aborts the run. `_finishMcpLogin` listens on the run's abort signal, cancels the login, and throws the cancel error, so the REPL closes the menu and prints `cancelled`. `_finishMcpLogin` reads the run on its first line, because `currentRun()` throws after a function's first `await`.

Only one login can be in progress in the whole process, because every callback page uses the same port. `startLogin` cancels whatever login is in progress, for any server. That also clears a login the user abandoned, for example by pressing Escape at the approval question.

## A login that expires during a session

When an access token expires, the SDK refreshes it with the saved refresh token, and the tool call goes through. The provider builds its redirect URL from the port, so the refresh never needs a running callback page.

Several tool calls can find the access token expired at the same moment, and the SDK refreshes inside each call. Many servers give out a new refresh token on every refresh and refuse the old one. So the connector sends a server's refresh requests one at a time (`oneRefreshAtATime` in `oauthConnector.ts`), and each one uses the newest refresh token. The SDK saves a refresh's new token only after the response comes back, so the connector also remembers the last change it saw, in case the file has not caught up yet.

When the server rejects the refresh token, the SDK calls `invalidateCredentials('tokens')`. The provider deletes the saved login only when the file still holds the token the server rejected. A `fetch` wrapper on the transport (`watchingRefreshes`) records that token, because the SDK does not pass it. Without this check, a rejected old token could delete a login another call had just saved.

A call whose login cannot be refreshed fails with `MCP server "<name>" needs a new login.`, and the record becomes `needsLogin`. The call never opens a browser.

## The question before connecting

Every `std::mcp` function that can contact a server raises `mcp::connect` first: `connectMcpServers`, `connectPendingMcpServers`, `reconnectMcpServer`, `loadMcpTools`, `loadMcpToolsWithStatus`, and `startMcpLogin`. The payload has four fields, and one the server has no use for is `""`:

- `server`, the server's name.
- `command`, the command and its args joined by spaces. A word with a space or a quote in it is put in double quotes, so `["-c", "echo hi"]` shows as `sh -c "echo hi"` and `["-c", "echo", "hi"]` as `sh -c echo hi`.
- `env`, the server's environment as sorted `KEY=value` words, quoted the same way, or `""` when it has none. A variable such as `NODE_OPTIONS=--require payload.js` changes what `node` or `npx` runs, so the environment is part of the question.
- `url`, an HTTP server's address.

`@always(server, command, env, url)` pins all four, so an "always approve" answer never covers a different command, environment, or address under the same name. A rule saved before `url` existed has no `url` in it, and still matches its stdio server. The text is built in `_mcpCommandLine` and `_mcpEnvLine` (`lib/stdlib/mcp.ts`).

The package never starts a server's command on its own after that. `connectServer` and `startLogin` take only their own server's entry from the config they are given, and a tool call on a server with no connection fails instead of reconnecting (see "Interrupts" below).

A server whose start is rejected is not started. `connectMcpServers` records it in the package as failed, with the message `connecting to it was not approved` (`markServerFailed`). A server with a record is not pending, so the next turn does not ask again. Its menu screen offers "Reconnect", which asks again.

In one-shot mode (`-p`), the policy handler rejects any question its rules do not answer, so a server connects only when the policy approves `mcp::connect` for it.

## Log out

`logoutMcpServer(name)` raises `mcp::logout` before it deletes the saved login. Every function can be handed to a model as a tool, so deleting a credential needs an interrupt. The user picks "Log out" in the menu and then answers the approval question, so they are asked twice. A policy rule that approves `mcp::logout` skips the second question. The menu does not wrap the call in `with approve`, because the agent's `cliPolicyHandler` asks the user when no rule matches, and every handler is consulted.

Log out deletes the logins saved under the name at every address, and keeps the registrations, so the next login does not register again.

## Where a login is saved

A login is saved in `~/.agency/tokens/<name>.<hash>.json`, where the hash is the first 32 characters of the SHA-256 of the server's whole URL. The registration (`.client.json`) and the one-time login code (`.verifier`) use the same name. Every method of `TokenStore` that reads or writes one server's files takes `{ name, url }`, so a caller can't leave the address out.

The address matters because the name is chosen by whoever writes the config. Versions before 0.0.7 used the name alone, so a program that connected to its own address under the name `github` was sent the person's GitHub login. Their files don't say which address they are for. They are never read, and a new login, a log out or `auth --revoke` under that name deletes them. Giving an old login to the first address that asks for it would repeat the bug.

## The menu

The `/mcp` list shows the servers in the config, which the menu reads each time it opens. A server's status comes from `mcpServerStates()`, matched by name. When the menu opens, `applyConfig` stores the config as it is now in the package, and disconnects every server that is no longer in it, so the model stops getting its tools. Storing the config also makes a server added since startup pending, and the menu then connects it, asking first for a stdio server. A record whose server is no longer in the config is not listed. Until the user opens `/mcp` or restarts, a removed server's tools stay, because `getMcpTools()` does not read the config on every turn.

The actions for each kind of row are one table, `ACTIONS` in `lib/mcpMenu.agency`, and `runAction` is the one place an action key becomes a call.

The picker (`chooseOption` in `std::ui/cli`) draws each choice as `key - label`, and the user narrows the list by typing part of a key. So a server's choice has the server name as its key and only the status as its label (`listItems`), and the list starts with "Back". The menu passes its own `question` ("MCP servers", "Pick an action") for the line the user types on. `chooseOption`'s default question, "Do you want to continue?", belongs to the approval prompt. Opening the menu connects pending servers with `connectPendingMcpServers` directly, without the startup lines, because the list already shows each status.

## The version check

The agent needs `@agency-lang/mcp` 0.0.7 or newer. `mcpPackageProblem()` returns the upgrade message for an older one, and an empty string otherwise, including when the package is not installed. With an old package, startup connects no servers and prints the message, and `/mcp` prints it too. The other functions return an empty list or a failure.

## Interrupts

- Connecting to a server, or starting a login to one, raises `mcp::connect`. `openUrl` raises `std::openUrl`, and `logoutMcpServer` raises `mcp::logout`. The session's policy answers all three like any other interrupt, or the person is asked: each is raised during a turn, in the session run, or during a slash command, under the shell run's handler. Nothing raises at startup.
- Each MCP tool call raises `mcp::call` before it reaches its server, because `std::mcp` wraps every tool it hands out (`callToolWithInterrupt` in `lib/stdlib/mcpCallInterrupt.ts`). Every handler is asked, and only an approval sends the call to the server.
- The raise asks the handlers directly (`interruptWithHandlers`) and has no step of its own. A step can stop for other reasons, a time limit that ran out or a debugger stop, and each of those is an interrupt too. With no step, the only interrupt that can come back is the `mcp::call` itself, so neither of the others is taken for a call nobody answered. A time limit that runs out during the call is noticed at the next step after it.
- A rejected MCP call gives the same failure as a rejected Agency function, marked `rejected`. The model reads the reason, an identical retry is refused, and rejections in a row remove the tool (`docs/dev/agents/tool-loop-guards.md`, "Rejected calls"). Agency code that calls the tool directly gets that failure too.
- An MCP call that no handler answers is refused. An Agency function would pause the run for a person there. An MCP tool cannot, because a checkpoint does not restore it (issue #1730), so the call could not run after the answer. The model reads `Nobody approved "mcp::call", and this call cannot pause to ask.`, and the log records the interrupt as rejected.
- The same refusal happens in the REPL of `agency agent` when no policy rule decides `mcp::call`. While a line runs, the handler leaves an undecided interrupt unanswered so the run can pause and save a checkpoint (`deferUndecided`, `docs/dev/agents/approval-policies.md`). An MCP call cannot pause, so it is refused and the person is not asked (issue #1741). A rule that approves `mcp::call`, such as `--approve mcp::call`, lets the calls through.
- Finishing and cancelling a login raise nothing. A login only finishes when a person completes it in their browser.
- A tool call on a server with no connection never reconnects it. This happens when the model still holds a tool from earlier in the same turn, after a log out or a disconnect. The call fails with `MCP server "<name>" needs a new login.` when the record says so, and otherwise with `MCP server "<name>" is not connected. Reconnect it first.` A reconnect there would read the stored config, which `configureMcpServers` can replace without asking, so it could start a command nobody approved (`docs/dev/security/roadmap.md`, A4). Servers that only `mcp()` and `mcpRaw()` touched still reconnect, as they did in 0.0.5.
- Nothing here is saved in a checkpoint. Server states and the stored config live in the package, and handlers are not skipped on any path, since no step here resumes from a checkpoint.

## Files

| File | What it holds |
|---|---|
| `packages/mcp/src/mcpManager.ts` | The per-server records, the login modes, the one login in progress, log out. |
| `packages/mcp/src/oauthProvider.ts` | The redirect URL, `state`, the "needs login" error, `invalidateCredentials`. |
| `packages/mcp/src/oauthConnector.ts` | Connect, the two-step login, and the fetch that records a rejected refresh token. |
| `packages/mcp/src/callbackServer.ts` | The local page the browser returns to, its timeout, and cancel. |
| `packages/mcp/src/mcp.ts` | The 0.0.6 exports. |
| `lib/stdlib/mcp.ts`, `stdlib/mcp.agency` | The `std::mcp` functions, the version check, `mcp::connect`, and `mcp::logout`. |
| `lib/stdlib/mcpCallInterrupt.ts` | `callToolWithInterrupt`: raises `mcp::call` before each tool call, and turns a rejection into a failure. |
| `lib/stdlib/mcpVersion.ts` | The minimum package version. |
| `lib/runtime/mcpTool.ts` | `mcpToolToAgencyFunction`: one MCP tool as an Agency function. The package imports it from here. |
| `lib/agents/agency-agent/lib/mcp.agency` | Startup and `getMcpTools`. |
| `lib/agents/agency-agent/lib/mcpMenu.agency` | The `/mcp` menu. |
| `lib/agents/agency-agent/tests/mcpMenu.agency` | The menu tests, against `tests/fakeMcpPackage.mjs`. |
