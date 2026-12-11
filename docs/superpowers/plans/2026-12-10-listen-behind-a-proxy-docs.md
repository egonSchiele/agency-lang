# Plan: serving an agent behind a proxy, tunnel or hosted sandbox

The record for PR #1642: docs, and a refused host that names itself.
Revised after the architecture review and the plan review
(`2026-12-10-listen-behind-a-proxy-docs-review.md`), so it describes what
was built.

## Why

On 2026-12-10 we ran an agent under `agency listen` in a Daytona sandbox
and called it from a Mac with the `parent` scope. It all worked, but four
things had to be found by trying, and the docs said none of them:

1. **Reaching a port that needs a token.** Daytona's preview addresses
   want a header, and `connect` sends only its own headers. A signed
   preview URL, which carries its token in the host name, works with
   nothing extra.
2. **`--allowed-host` is the name the listener sees, not the name the
   caller typed.** Daytona's proxy rewrites `Host` to `localhost:8700`
   and puts the caller's name in `X-Forwarded-Host`. So the owner passes
   `--allowed-host localhost`, and the proxy's token is what keeps others
   out. Nothing told the owner that name: the log said only
   `POST /connect → 403`, and `connect` named the caller's own host.
3. **The proxy must pass a long reply through as it is written.** A call
   is a stream held open up to thirty minutes, with a space every 20
   seconds. Daytona's proxy passed lines within about 0.35 s and held a
   reply for 340 s.
4. **An address that changes breaks saved "always" answers.** "Always"
   saves a rule with `from.address`. A signed URL expires, and a new one
   is a new address. A `from.group` rule keeps working.

## Part 1: the docs

### The guide

`docs/site/guide/connecting-agents.md`: a new subsection, "Behind a proxy
or in a hosted sandbox", at the end of "Running an agent you own
somewhere else".

- When this applies: the agent runs where the caller cannot reach its
  port directly, such as a cloud sandbox, a tunnel, or a reverse proxy.
- **The address must carry everything.** `connect` sends no headers of
  yours. Use an address with its token built in, or make the port
  public, run the agent with `--keys`, and let the key and the serving
  policy decide who gets in.
- **`--allowed-host` names the host the listener sees.** A proxy may
  rewrite `Host`; Daytona's sends `localhost`. Shows the two messages
  that name a refused host (Part 2): `connect`'s and the log line.
- **The proxy has to stream:** lines passed on as written, and a request
  allowed to stay open thirty minutes. A quiet-connection limit over 20
  seconds is fine.
- **Write rules by group when the address changes,** with the
  `from.group` rule.
- **A short Daytona example:** a signed preview URL from the SDK, the
  `agency listen` line with `--host 0.0.0.0 --allowed-host localhost`, and
  the caller's `connect`, with a sentence on handing the URL from the
  TypeScript side to the Agency node. Daytona is named only in this
  example.

### The dev doc

`docs/dev/hosting/agent-connections.md`: a new section, "Behind a proxy",
after "What a listener of an app's own must do", for whoever changes this
code:

- **The `Host` check reads `Host` and nothing else** (`isHostAllowed`,
  `lib/serve/http/security.ts`), never `X-Forwarded-Host`. Behind a proxy
  that sends a fixed name, the check passes every request the proxy
  forwards, and the proxy's access control takes over. Trusting
  `X-Forwarded-Host` would undo the check: a web page cannot set `Host`,
  but it can set `X-Forwarded-Host`, so a page that rebinds a name to the
  agent could send whatever name the check allows.
- **A refused `Host` names itself** (Part 2): the reply's `host` field,
  the log line, and `connectRefusal`'s message, with what each does to
  the sender's text.
- **`connect` sends only Agency's headers** (`headersFor`,
  `parentHeaders`), so an address that needs an auth header cannot be
  reached.
- **`caller.address` is the proxy's** (`req.socket.remoteAddress`),
  pointing to "Connections".
- **A stream needs a proxy that passes lines on,** pointing to "A reply
  that takes a long time", with what Daytona's proxy did when measured.
- **`from.address` is the address string,** so a saved rule stops
  matching when the address changes.

## Part 2: a refused host names itself, and the help text

The owner asked for these in the same PR. Neither changes what is
allowed or refused, only what the owner is told. This is the version the
architecture review chose (its options A, B and C).

- **The log.** `makeGuardedRequestListener` (`security.ts`): the
  request's existing log line gains the reason, so a refusal is still one
  line: `POST /connect → 403 (1ms): host "localhost" is not allowed`. The
  name is quoted with `JSON.stringify`. The allowed names are already in
  the startup line. This listener is shared with `agency serve http`,
  which has no `--allowed-host` flag, so the line names no flag.
- **The reply.** The 403 body carries the refused name, port removed:
  `{"error":"Forbidden host","host":"localhost"}`. `refusedHostName`
  replaces control characters other than tab and newline
  (`stripControlCharacters`), and cuts the name to 100 characters.
  `errorReplySchema` (`messages.ts`) gets an optional `host`.
- **`connect`'s message.** `connectRefusal` (`agentClient.ts`) names the
  refused host, if it looks like a host name, because a model may read
  the message:

  ```
  The agent at `https://8700-abc.daytonaproxy01.net` does not answer to the name `localhost`,
  which is the name that reached it. Its owner can allow it with --allowed-host.
  ```

  An agent that sends no `host`, or one that is not a host name, gets the
  old message, which names the address's host.
- **The help text.** `--allowed-host` in `scripts/agency.ts`, and the
  comment on `ListenerConfig.allowedHosts` in `agentServer.ts`, say it is
  the name as requests arrive: the name callers use, or the name a proxy
  in front sends, such as `localhost`.

### Tests

- `lib/serve/agent/agentServer.test.ts`, "the agent server's Host check":
  a new case sends `Host: localhost:<port>` to a listener that allows
  `bmo.test`. The reply is `{"error":"Forbidden host","host":"localhost"}`,
  and the log has a line ending `: host "localhost" is not allowed`. The
  `connect` case after it expects the new message.
- `lib/runtime/connections/agentClient.test.ts`: the old message for an
  agent that sends no `host`, the new one for an agent that does, and the
  old one for a `host` that is not a host name.
- Run with `lib/serve/http/adapter.test.ts`, which uses the same
  listener.

## Dropped: a test through a proxy on every PR

An earlier version had a Part 3: a small proxy in a test, in front of the
listener, rewriting `Host`. The plan review showed it would catch
nothing the tests above miss:

- The listener cannot tell that a proxy rewrote `Host`. It sees a request
  with `Host: localhost`, and `agentServer.test.ts` already sends those.
- The refused name in the reply and the log, and in `connect`'s message,
  are tested on each side, and end to end over real HTTP.
- Lines arriving before the reply ends is already tested over HTTP
  ("takes a decision while the call's reply is still open"). Through a
  proxy the test wrote, it could fail only if that proxy buffered, and
  nothing in Agency can change that.

A real proxy is what can break, and the weekly Daytona check (a separate
plan) uses one.

## Checked

- On this Mac, a listener given `--allowed-host proxied.example`: other
  `Host` values got a 403, the log named no host, and `connect` named the
  caller's own host. These are the gaps Part 2 fixes.
- The docs site builds (`pnpm run docs`).

## Not in this plan

- Without the scope, an unsettled interrupt ends a whole `chat` turn on
  the serving side, instead of going back to its model. That is a
  behaviour question for the owner, not a doc gap.
