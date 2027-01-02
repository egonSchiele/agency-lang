// The subprocess part of nodeHost, over child_process. Node-only.
//
// `run` collects the child's output and reports how it ended; what each
// ending means is the caller's decision (lib/stdlib/abortable.ts turns a
// cancelled child into an AgencyCancelledError, for example). A `program`
// command that cannot be started rejects with Node's own error, so a caller
// can read `code === "ENOENT"`. A `shell` command runs under bash, found on
// the search path; with no bash it rejects with a message that names bash.

import { spawn, type ChildProcess } from "child_process";
import { randomBytes } from "crypto";
import fs from "fs";
import path from "path";
import { GIT_CODE_ENV, GIT_RETARGET_ENV, namedBy } from "../gitEnvironment.js";
import type {
  Command,
  DetachedOptions,
  HostSubprocess,
  RunOptions,
  RunResult,
  RunningProcess,
  ShellSandbox,
} from "../host.js";
import { sandboxHosts } from "../host.js";
import { proxyAddress, sandboxProxyFor } from "./sandboxProxy.js";
import { sandboxedTarget } from "./seatbelt.js";
import { processState } from "../../runDirectory/lock.js";
import {
  OWN_GROUP,
  PIPE_GRACE_MS,
  TERM_GRACE_MS,
  groupAlive,
  killGroup,
  signalGroup,
  signalGroupById,
  trackChild,
  untrackChild,
} from "./processGroups.js";
import { liveStartTime } from "./processStartTime.js";

/**
 * Stream teardown error codes that are safe to swallow. They mean the pipe
 * went away — the child exited or we killed it (byte-cap, timeout, abort) —
 * rather than a genuine failure. Everything else on a stdio stream is routed
 * to the promise's reject so it becomes a normal Failure at the call site.
 */
const BENIGN_STREAM_ERRORS = ["EPIPE", "ECONNRESET"];

/**
 * Attach an `error` listener to a child's stdio stream. Each of stdin/stdout/
 * stderr is its own EventEmitter, and an `error` event with no listener is
 * re-thrown by Node from an event-loop tick — outside any try/catch — which
 * crashes the whole process instead of converting to a Failure. `child.on
 * ("error")` does NOT cover these; the stream emitters need their own guard.
 */
function guardStdioStream(
  stream: NodeJS.ReadableStream | NodeJS.WritableStream | null | undefined,
  reject: (err: unknown) => void,
): void {
  stream?.on("error", (err: NodeJS.ErrnoException) => {
    if (!BENIGN_STREAM_ERRORS.includes(err.code ?? "")) {
      reject(err);
    }
  });
}

/** The variables of an environment that have a value. `process.env` can
 *  hold undefined for a variable deleted with `delete`; a child's
 *  environment cannot. */
export function definedVariables(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) {
      out[key] = value;
    }
  }
  return out;
}

/** Variables removed from a shell script's environment, because each makes
 *  the script do something its text does not say. A trailing `*` matches
 *  every name with that prefix. */
const SHELL_ENV_REMOVED: string[] = [
  // Names a file bash sources before the script.
  "BASH_ENV",
  // Starts bash in POSIX mode, where macOS bash 3.2 prints `echo -n hi` as
  // `-n hi` and reads backslash escapes. `+o posix` does not undo it. GNU
  // programs in the child also stop reading options in POSIX order, which
  // changes no safeBash plan: the flag tables that care set optionsFirst.
  "POSIXLY_CORRECT",
  // Turn on shell options at startup; `xpg_echo` would change what `echo`
  // prints. bash reads BASHOPTS from 4.1 on.
  "SHELLOPTS",
  "BASHOPTS",
  // Sends `cd target` to $CDPATH/target and prints the folder.
  "CDPATH",
  // Drops names from a glob's expansion.
  "GLOBIGNORE",
  // An exported function arrives as `BASH_FUNC_<name>%%` (bash 4.3 and
  // later) or `BASH_FUNC_<name>()` (older), and shadows the program of that
  // name, so `git status` would run the function instead of git.
  "BASH_FUNC_*",
  // Make a `git` in the script act on another repository than the working
  // directory, or run a program the script does not name. safeBash asks
  // about a git command by its working directory, so with one of these set
  // the question would be about the wrong repository. The variables that
  // name git's SSH program are kept: a person sets those on purpose.
  ...GIT_RETARGET_ENV,
  ...GIT_CODE_ENV,
  // Send a `gh` in the script to another server (GH_HOST) or repository
  // (GH_REPO) than the one safeBash's question names, or make gh treat the
  // captured output as a terminal and start a pager (GH_FORCE_TTY). The
  // tokens are kept: a person sets GH_TOKEN and GITHUB_TOKEN on purpose.
  "GH_HOST",
  "GH_REPO",
  "GH_FORCE_TTY",
];

/** The environment a shell script runs with: `env` without the variables
 *  above. */
export function shellEnvironment(env: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (!namedBy(SHELL_ENV_REMOVED, key)) {
      out[key] = value;
    }
  }
  return out;
}

/** The first executable file named `program` in the folders of
 *  `searchPath`, or null. Synchronous because a shell script's spawn uses
 *  it, and `startChild` hands back `kill` before anything settles. A
 *  relative entry is skipped: it would resolve against the working
 *  directory, which an agent writes into. */
export function locateProgramSync(program: string, searchPath: string): string | null {
  const dirs = searchPath.split(path.delimiter).filter((d) => path.isAbsolute(d));
  const isWindows = process.platform === "win32";
  const extensions = isWindows ? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";") : [""];
  for (const dir of dirs) {
    for (const ext of extensions) {
      const candidate = path.join(dir, program + ext);
      try {
        if (!fs.statSync(candidate).isFile()) {
          continue;
        }
        if (!isWindows) {
          fs.accessSync(candidate, fs.constants.X_OK);
        }
        return candidate;
      } catch {
        // not here, or not executable: try the next one
      }
    }
  }
  return null;
}

/** Text anywhere in a variable's name that marks it as a secret
 *  (`OPENAI_APIKEY`, `PGPASSWORD`, `NPM_CONFIG__AUTH`). It also takes a
 *  few harmless ones such as `SSH_AUTH_SOCK`, which a command with no
 *  network does not need. */
const SECRET_NAME_TEXT = ["KEY", "TOKEN", "SECRET", "PASS", "AUTH", "CRED"];

/** A whole `_`-separated part of a name that marks it as a secret. Not
 *  matched anywhere, or `PATH` would go. */
const SECRET_NAME_PARTS = ["PAT"];

/** A URL with a password in it, as in `DATABASE_URL`. */
const URL_WITH_PASSWORD = /:\/\/[^/\s:@]+:[^/\s@]+@/;

function looksSecret(name: string, value: string): boolean {
  const upper = name.toUpperCase();
  return (
    SECRET_NAME_TEXT.some((text) => upper.includes(text)) ||
    upper.split("_").some((part) => SECRET_NAME_PARTS.includes(part)) ||
    URL_WITH_PASSWORD.test(value)
  );
}

/** `env` without the variables a sandboxed command must not see, and with
 *  the sandbox's own `variables` over it. The sandbox keeps a command from
 *  reading a secret on disk, and its output reaches the model; this keeps
 *  the common ones in the environment out. */
export function sandboxedEnvironment(
  env: Record<string, string>,
  variables: Record<string, string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (!looksSecret(key, value)) out[key] = value;
  }
  return { ...out, ...variables };
}

type SpawnTarget = { file: string; args: string[]; env: Record<string, string> | undefined };

/** The program, arguments, and environment a command spawns with. A shell
 *  script runs under the bash found on the search path, with the
 *  variables `shellEnvironment` removes taken out. */
function spawnTarget(command: Command, env: Record<string, string> | undefined): SpawnTarget {
  if (command.kind === "program") {
    return { file: command.program, args: command.args, env };
  }
  const variables = env ?? definedVariables(process.env);
  const bash = locateProgramSync("bash", variables.PATH ?? "");
  if (bash === null) {
    throw new Error(
      "bash was not found on the PATH. safeBash and the bash tool run their commands with bash.",
    );
  }
  return { file: bash, args: ["-c", command.script], env: shellEnvironment(variables) };
}

/** `spawnTarget`, inside `sandbox` when the run asked for it. A run that
 *  asked for a sandbox on a host with none is refused, never run outside. */
function spawnTargetFor(args: {
  command: Command;
  options: { env?: Record<string, string>; sandboxed?: boolean };
  sandbox: ShellSandbox | null;
  proxy: ProxyUse | null;
}): SpawnTarget {
  const { command, options, sandbox, proxy } = args;
  const target = spawnTarget(command, options.env);
  if (options.sandboxed !== true) return target;
  if (sandbox === null) {
    throw new Error("This host has no shell sandbox, so the command was not run.");
  }
  const port = proxy?.port ?? null;
  const inside = sandboxedTarget({ file: target.file, args: target.args }, sandbox, port);
  const env = target.env ?? definedVariables(process.env);
  const variables = { ...sandbox.environment, ...proxyVariables(port, proxy?.caller) };
  return { ...inside, env: sandboxedEnvironment(env, variables) };
}

/** The sandbox's proxy as one command uses it: its port, and the name the
 *  command's requests carry, so the proxy can say which sites it refused
 *  this command and not another chat's. */
type ProxyUse = { port: number; caller: string };

/** The addresses a command reaches without the proxy: its own servers. A
 *  request to one would otherwise go to the proxy, which refuses every
 *  address on this computer. */
const NO_PROXY = "localhost,127.0.0.1,::1";

/** The variables that send a sandboxed command's requests to the proxy on
 *  `proxyPort`, or none with no proxy. Both spellings of each, since tools
 *  read one or the other. A proxy the person set for their own network is
 *  replaced: the sandbox allows no other outbound address. `caller` is
 *  the command's name in the address (`proxyAddress`); none when left out. */
export function proxyVariables(proxyPort: number | null, caller?: string): Record<string, string> {
  if (proxyPort === null) return {};
  const proxy =
    caller === undefined
      ? `http://127.0.0.1:${proxyPort}`
      : proxyAddress({ port: proxyPort, caller });
  return {
    HTTP_PROXY: proxy,
    HTTPS_PROXY: proxy,
    ALL_PROXY: proxy,
    http_proxy: proxy,
    https_proxy: proxy,
    all_proxy: proxy,
    NO_PROXY,
    no_proxy: NO_PROXY,
    // Node's own `fetch` ignores the proxy variables without it.
    NODE_USE_ENV_PROXY: "1",
  };
}

function spawnCommand(
  command: Command,
  options: RunOptions,
  sandbox: ShellSandbox | null,
  proxy: ProxyUse | null,
): ChildProcess {
  const collect = options.collect ?? { stdout: true, stderr: true };
  const stdio = [
    "pipe",
    collect.stdout ? "pipe" : "ignore",
    collect.stderr ? "pipe" : "ignore",
  ] as ("pipe" | "ignore")[];
  const target = spawnTargetFor({ command, options, sandbox, proxy });
  return spawn(target.file, target.args, {
    cwd: options.cwd,
    env: target.env,
    stdio,
    detached: OWN_GROUP,
  });
}

/** See `HostSubprocess.startDetached`. Not tracked, so this process's end
 *  does not stop it. */
// `async`, so a refused output file or a missing bash is a rejection.
async function startDetached(
  command: Command,
  options: DetachedOptions = {},
): Promise<{ pid: number }> {
  const target = spawnTarget(command, options.env);
  const output = options.outputFile === undefined ? null : openForOutput(options.outputFile);
  let child: ChildProcess;
  try {
    child = spawn(target.file, target.args, {
      cwd: options.cwd,
      env: target.env,
      stdio: output === null ? "ignore" : ["ignore", output, output],
      detached: true,
      shell: false,
    });
  } finally {
    // The child has its own copy of the descriptor once spawn returns.
    if (output !== null) {
      fs.closeSync(output);
    }
  }
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("spawn", () => {
      child.unref();
      if (child.pid === undefined) {
        reject(new Error(`${target.file} started with no pid.`));
        return;
      }
      resolve({ pid: child.pid });
    });
  });
}

/** Only this user reads a detached process's output. The mode applies
 *  when the file is created. */
const OUTPUT_FILE_MODE = 0o600;

/** `file` opened for appending, created when missing. A symbolic link at
 *  the path is refused, not followed, as `agency run --detach` refuses one
 *  (lib/cli/detached.ts). */
function openForOutput(file: string): number {
  const { O_WRONLY, O_APPEND, O_CREAT, O_NOFOLLOW } = fs.constants;
  return fs.openSync(file, O_WRONLY | O_APPEND | O_CREAT | O_NOFOLLOW, OUTPUT_FILE_MODE);
}

/** How often `stopGroup` looks for the group to be gone. */
const GROUP_POLL_MS = 50;
/** How long `stopGroup` waits for a killed group before it gives up. A
 *  group that SIGKILL did not end is stuck in the kernel, and waiting
 *  longer changes nothing. */
const KILLED_GROUP_WAIT_MS = 2000;

/** Resolves when the group is gone, or after `ms`. True when it is gone. */
async function groupGone(pid: number, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (groupAlive(pid)) {
    if (Date.now() >= deadline) {
      return false;
    }
    await new Promise((resolve) => setTimeout(resolve, GROUP_POLL_MS));
  }
  return true;
}

/** See `HostSubprocess.stopGroup`. */
async function stopGroup(pid: number): Promise<void> {
  signalGroupById(pid, "SIGTERM");
  if (await groupGone(pid, TERM_GRACE_MS)) {
    return;
  }
  if (OWN_GROUP) {
    signalGroupById(pid, "SIGSTOP");
  }
  signalGroupById(pid, "SIGKILL");
  await groupGone(pid, KILLED_GROUP_WAIT_MS);
}

/** See `HostSubprocess.processStartedAt`. */
function processStartedAt(pid: number): number | null {
  const time = liveStartTime(pid);
  return "started" in time ? time.started : null;
}

/** Collect a stream's text, keeping at most `limit` bytes when `limit`
 *  is positive. Past the limit the prefix that fits is kept and
 *  `onOverflow` runs once. */
function collector(
  limit: number,
  onOverflow: () => void,
): {
  take: (data: string) => void;
  text: () => string;
} {
  let text = "";
  let bytes = 0;
  let full = false;
  return {
    take(data) {
      if (full) {
        return;
      }
      if (limit > 0) {
        const chunkBytes = Buffer.byteLength(data, "utf8");
        if (bytes + chunkBytes > limit) {
          // Keep only the byte-prefix that fits, so memory stays bounded
          // even when the child delivers one large chunk.
          text += Buffer.from(data, "utf8")
            .subarray(0, limit - bytes)
            .toString("utf8");
          full = true;
          onOverflow();
          return;
        }
        bytes += chunkBytes;
      }
      text += data;
    },
    text: () => text,
  };
}

/** Start the child, wire its output, input, timeout, and signal, and
 *  settle `ended` when it closes. */
function startChild(
  command: Command,
  options: RunOptions,
  sandbox: ShellSandbox | null,
  proxy: ProxyUse | null = null,
): {
  child: ChildProcess;
  ended: Promise<RunResult>;
  kill: RunningProcess["kill"];
  output: RunningProcess["output"];
} {
  const child = spawnCommand(command, options, sandbox, proxy);
  trackChild(child);
  let truncated: "stdout" | "stderr" | null = null;
  let timedOut = false;
  let aborted = false;
  let stopping = false;
  let killPending = false;
  const timers: ReturnType<typeof setTimeout>[] = [];
  const later = (work: () => void, ms: number) => {
    timers.push(setTimeout(work, ms));
  };
  const maxOutputBytes = options.maxOutputBytes ?? 0;
  const killSignal = options.killSignal ?? "SIGTERM";
  const kill: RunningProcess["kill"] = (signal) => {
    signalGroup(child, signal ?? killSignal);
  };
  // A process that left the group can hold an output pipe open long after
  // the child is gone, and `close` waits for the pipes.
  const releasePipes = () => {
    later(() => {
      child.stdout?.destroy();
      child.stderr?.destroy();
    }, PIPE_GRACE_MS);
  };
  // The host's own stop, for the time limit, the abort signal, and the
  // output cap. The kill is not cancelled when the child closes: a
  // process that ignored SIGTERM and holds no pipe is still in the group.
  const stop = () => {
    if (stopping) {
      return;
    }
    stopping = true;
    kill();
    if (killSignal === "SIGTERM") {
      killPending = true;
      setTimeout(() => {
        killGroup(child);
        untrackChild(child);
      }, TERM_GRACE_MS).unref();
    }
    if (child.exitCode !== null || child.signalCode !== null) {
      releasePipes();
    }
  };
  child.on("exit", () => {
    if (stopping) {
      releasePipes();
    }
  });
  // Each stream has its own limit, as execFile's maxBuffer works. The
  // first to overflow is the one reported.
  const overflow = (stream: "stdout" | "stderr") => () => {
    if (truncated === null) {
      truncated = stream;
    }
    stop();
  };
  const stdout = collector(maxOutputBytes, overflow("stdout"));
  const stderr = collector(maxOutputBytes, overflow("stderr"));

  const ended = new Promise<RunResult>((resolve, reject) => {
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", stdout.take);
    child.stderr?.on("data", stderr.take);

    // Guard every stdio stream against a stray `error` event, or an unhandled
    // one crashes the process. The common case is EPIPE on stdin: a child that
    // ignores stdin (a file reader like `hexdump`) or exits early closes its
    // stdin pipe with no reader, so our write raises EPIPE. stdout/stderr can
    // likewise emit late errors when we kill the child mid-read.
    guardStdioStream(child.stdin, reject);
    guardStdioStream(child.stdout, reject);
    guardStdioStream(child.stderr, reject);
    if (options.input !== undefined && options.input.length > 0) {
      child.stdin!.end(options.input);
    } else {
      child.stdin!.end();
    }

    if (options.timeoutMs !== undefined && options.timeoutMs > 0) {
      later(() => {
        timedOut = true;
        stop();
      }, options.timeoutMs);
    }
    const onAbort = () => {
      aborted = true;
      stop();
    };
    const signal = options.signal;
    if (signal !== undefined) {
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener("abort", onAbort, { once: true });
      }
    }
    const cleanup = () => {
      timers.forEach(clearTimeout);
      if (!killPending) {
        untrackChild(child);
      }
      signal?.removeEventListener("abort", onAbort);
    };

    child.on("close", (code, endedBy) => {
      cleanup();
      resolve({
        exitCode: code,
        signal: endedBy,
        stdout: stdout.text(),
        stderr: stderr.text(),
        truncated,
        timedOut,
        aborted,
      });
    });
    child.on("error", (err) => {
      cleanup();
      reject(err);
    });
  });
  const output = () => ({ stdout: stdout.text(), stderr: stderr.text() });
  return { child, ended, kill, output };
}

/** The subprocess part, with `sandbox` for the runs that ask for one.
 *  `startDetached` takes no `sandboxed` option, so a detached command
 *  never goes in it. */
export function subprocessWithSandbox(
  sandbox: ShellSandbox | null,
  onBlocked: (site: string) => void = () => undefined,
): HostSubprocess {
  /** The child, started with the proxy for the sandbox's sites when the
   *  run goes in a sandbox that has any. `ended` then also says which
   *  sites the proxy refused while the child ran. */
  const startInSandbox = async (
    command: Command,
    options: RunOptions,
  ): Promise<ReturnType<typeof startChild>> => {
    const hosts = options.sandboxed === true && sandbox !== null ? sandboxHosts(sandbox) : [];
    const proxy = hosts.length > 0 ? await sandboxProxyFor(hosts) : null;
    const startedAt = Date.now();
    // A name for this command alone, so it hears only of the sites it
    // was refused: every chat with the same list shares the proxy.
    const caller = randomBytes(8).toString("hex");
    const started = startChild(
      command,
      options,
      sandbox,
      proxy === null ? null : { port: proxy.port, caller },
    );
    if (proxy === null) return started;
    const ended = started.ended.then((result) => {
      const blockedSites = proxy.blockedFor({ caller, sinceMs: startedAt });
      blockedSites.forEach(onBlocked);
      return blockedSites.length === 0 ? result : { ...result, blockedSites };
    });
    return { ...started, ended };
  };
  return {
    // `async`, so a throw from `spawnCommand` (no bash, no sandbox) is a rejection.
    run: async (command, options = {}) => (await startInSandbox(command, options)).ended,
    locate: async (program) => locateProgramSync(program, process.env.PATH ?? ""),
    sandbox: () => sandbox,
    start: async (command, options = {}) => {
      const { child, ended, kill, output } = await startInSandbox(command, options);
      // A rejection with nobody waiting yet must not be unhandled; `wait`
      // hands it to the caller.
      ended.catch(() => undefined);
      return { pid: child.pid ?? null, kill, wait: () => ended, output };
    },
    startDetached,
    processState,
    processStartedAt,
    stopGroup,
    reportBlockedSite: onBlocked,
  };
}

export const nodeSubprocess: HostSubprocess = subprocessWithSandbox(null);

/** The subprocess part of a process that is itself in `sandbox`. macOS
 *  puts every program such a process starts in the same sandbox, and
 *  refuses to put a second one inside it. So a `sandboxed` run starts
 *  directly, with the environment and the proxy this process was given. */
export function subprocessInside(sandbox: ShellSandbox): HostSubprocess {
  const direct = (options: RunOptions = {}): RunOptions => ({ ...options, sandboxed: false });
  return {
    ...nodeSubprocess,
    sandbox: () => sandbox,
    run: (command, options) => nodeSubprocess.run(command, direct(options)),
    start: (command, options) => nodeSubprocess.start(command, direct(options)),
  };
}
