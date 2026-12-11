# The weekly connection check

Not part of the published `agency-eval-daytona` tool: the package ships
only `dist/`.

It serves `served/served.agency` with `agency listen` in a Daytona
sandbox, behind Daytona's proxy, and calls it over HTTPS from
`caller.agency` with the `parent` scope. The connection tests in
`packages/agency-lang` run caller and listener on one machine; this
covers what needs a real network: the proxy, HTTPS, a reply held open
through the proxy, a paused run that survives a restart of the listener,
and a real model. `.github/workflows/daytona-connections.yml` runs it
every Sunday.

## Running it by hand

```bash
make -C packages/agency-lang
(cd packages/agency-lang && npm pack)
cd packages/eval-daytona
AGENCY_TARBALL=$PWD/../agency-lang/agency-lang-<version>.tgz \
DAYTONA_API_KEY=… OPENAI_API_KEY=… pnpm run connection-check
```

About 8 minutes and 2 cents. `node connection-check/check.mjs --clean`
deletes any sandbox a run left behind.

Do not run it while the workflow is running. `--clean` deletes every
sandbox this check made, so whichever run finishes first deletes the
other's sandbox in the middle of its checks. The workflow queues its own
runs for the same reason.

## Reading a result

Each check prints `ok` or `FAIL` with what it saw. The exit code says
which kind of failure it was:

- **1:** a check failed. Something about connections changed.
- **2:** setup failed: creating the sandbox, installing agency-lang in
  it, starting the listener, or making the address. Usually Daytona.

## How it works, and what to keep

- **Scripted replies for checks 1–10.** The served agent's model calls
  come from `AGENCY_LLM_MOCKS`, so a check never fails because a model
  chose differently. The listener keeps one queue of replies for its
  whole process, so each check restarts it with exactly the replies that
  check uses. Check 8 restarts it mid-call, with the replies left after
  the pause.
- **Check 11 uses a real model** (`gpt-6-luna`, set in
  `served/agency.json`). Its key goes only to that listener process,
  from a file removed once the listener is up. The model cannot get the
  key back out of that process: the caller rejects `bash`, and the
  serving policy approves a read only in `work/`, so a read of
  `/proc/self/environ` goes to the caller, which rejects it too. Keep
  the read rule that narrow.
- **Check 10 pins behaviour that is an open question:** without the
  scope, an interrupt nobody settles ends the agent's whole chat turn.
  If that changes, change the check.
- **The address and the key are secrets while the sandbox lives.** Never
  print them. `check.mjs` masks them in GitHub Actions and replaces them
  in anything it prints.
