# Plan: document serving an agent behind a proxy, tunnel or hosted sandbox

## Why

On 2026-12-10 we ran an agent under `agency listen` in a Daytona sandbox
and called it from a Mac with the `parent` scope. It all worked, but four
things had to be found by trying, and the guide says none of them:

1. **Reaching a port that needs a token.** Daytona's preview addresses
   want a header, and `connect` sends only its own headers. A signed
   preview URL, which carries its token in the host name, works with
   nothing extra.
2. **`--allowed-host` is the name the listener sees, not the name the
   caller typed.** Daytona's proxy rewrites `Host` to `localhost:8700`
   and puts the caller's name in `X-Forwarded-Host`. With
   `--allowed-host <preview host name>`, every request is refused. With
   `--allowed-host localhost`, it works. The Host check then protects
   nothing, and the proxy's token is what keeps others out.
3. **The proxy must pass a long reply through as it is written.** A call
   is a stream held open up to thirty minutes, with a space every 20
   seconds. Daytona's proxy passed lines within about 0.35 s and held a
   reply for 340 s. A proxy that buffers, or that caps a request's total
   time, breaks watching and long waits.
4. **An address that changes breaks saved "always" answers.** "Always"
   saves a rule with `from.address`. A signed URL expires, and a new one
   is a new address. A `from.group` rule keeps working.

## What changes

One file: `packages/agency-lang/docs/site/guide/connecting-agents.md`.

A new subsection at the end of "Running an agent you own somewhere
else", after "Serving such an agent from your own app", called
**"Behind a proxy or in a hosted sandbox"**. About 40 lines:

- One short paragraph on when this applies: the agent runs where the
  caller cannot reach its port directly, such as a cloud sandbox, a
  tunnel, or a server behind a reverse proxy.
- **The address must carry everything needed to reach the agent.**
  `connect` sends no headers of yours. Use an address with its token
  built in, or make the port public and let the key and the serving
  policy decide who gets in.
- **Name the host the listener sees.** A proxy may rewrite `Host`. Say
  how to find out, with the log line the listener prints when it refuses
  a request for its Host (checked, see below). Example: Daytona sends
  `localhost`.
- **The proxy has to stream.** What a call needs from it: lines passed as
  written, and a request allowed to stay open thirty minutes. The 20
  second space means an idle timeout above 20 seconds is fine.
- **Use groups, not addresses, in your rules** when the address changes.
  Show the `from.group` rule from the policies guide.
- **A worked example for Daytona**, short: a signed preview URL from the
  Daytona SDK, then the `agency listen` line with `--host 0.0.0.0
  --allowed-host localhost`, then the caller's `connect`. Daytona is
  named only in this example, so the rest reads for any proxy.

Nothing changes in code. `agency listen --help` says `--allowed-host` is
the "names callers use for this agent", which is wrong behind a proxy
like this one. Fixing that text is a one-line code change I would leave
for you to decide, not part of this plan.

## Checks before writing it

- Run `agency listen --host 0.0.0.0 --allowed-host something-else` on this
  Mac and send it a request with another `Host`. Record the status, what
  the caller's `connect` fails with, and what the listener logs, so the
  guide can quote them.
- Read the docs site's build for the guide (link check, `make` target if
  there is one) and run it.

## Not in this plan

- The finding that, without the scope, an unsettled interrupt ends a
  whole `chat` turn on the serving side instead of going back to its
  model. That is a behaviour question, not a doc gap, and needs your call
  first.
- `docs/dev/hosting/agent-connections.md` already notes that an app
  behind a reverse proxy must pass the caller's own address. Nothing else
  changes there.
