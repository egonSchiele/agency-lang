// The host for a Node process. It implements what Node can do and hands the
// parts to `makeHost`, which supplies the refusals for any capability left
// out. This file is Node-only: it may import Node modules freely.

import { randomBytes } from "crypto";
import { readFileSync } from "fs";
import os from "os";
import path from "path";
import readline from "readline";
import { fileURLToPath } from "url";
import { nanoid } from "nanoid";
import { consoleLogSink } from "../../logger.js";
import { getPackageRoot } from "../../importPaths.js";
import { rootPath } from "../roots.js";
import { root } from "./nodeFiles.js";
import { nodeFilesPart, type NodeFilesOptions } from "./nodeFilesPart.js";
import {
  definedVariables,
  nodeSubprocess,
  subprocessInside,
  subprocessWithSandbox,
} from "./nodeSubprocess.js";
import { canApplyProfile } from "./seatbelt.js";
import { realClock, type Clock } from "../../runtime/clock.js";
import {
  makeHost,
  PLATFORM_CAPABILITIES,
  type Capability,
  type Host,
  type HostEnv,
  type HostNetwork,
  type HostRandom,
  type HostSettings,
  type HostSubprocess,
  type HostSystem,
  type HostTerminal,
  type MakeHostArgs,
  type OperatingSystem,
  type ShellSandbox,
  type HostFunctions,
} from "../host.js";

export type NodeHostOptions = {
  /** The functions this host provides to `expected def` declarations. */
  functions?: HostFunctions;
  /** Defaults to every capability Node has, `PLATFORM_CAPABILITIES.node`. */
  capabilities?: Capability[];
  /** Options for the file part; the symlink tests pass `seams`. */
  files?: NodeFilesOptions;
  /** Defaults to the global `fetch`. The test runner passes one that
   *  answers from its fetch mocks. */
  network?: HostNetwork;
  /** Defaults to the real clock. A test passes a `FakeClock`. */
  clock?: Clock;
  /** The working folder of every run on this host: what `cwd()` returns,
   *  what a relative path and a policy's `.` are measured against, and
   *  where a command given no folder runs. An absolute path. It is fixed
   *  here, before any run starts, and nothing can change it afterwards: a
   *  policy's `.` says "this folder needs no approval", so code inside a
   *  run must not be able to move it. Left out, it is the process's folder
   *  at the time of each call. For a program that runs several runs in
   *  one process, each in its own folder. */
  cwd?: string;
  onUse?: MakeHostArgs["onUse"];
  onCallable?: MakeHostArgs["onCallable"];
  /** The shell sandbox a `sandboxed` run goes in. The host has none when
   *  this is left out or null, or when this process cannot apply one
   *  (not macOS, or already in a sandbox). */
  sandbox?: ShellSandbox | null;
  /** Called with each site the sandbox's proxy refused, once a sandboxed
   *  command that tried it has ended. For a front-end to show. */
  onSandboxBlocked?: (site: string) => void;
  /** Whether this process is itself in `sandbox`, as a child program of a
   *  run with `sandbox.containChildren` is. Its commands then start
   *  directly, in the sandbox the process is in. */
  insideSandbox?: boolean;
  /** Stands in for `canApplyProfile`: for a test, and for a child process
   *  whose parent has already asked. */
  sandboxProbe?: () => boolean;
};

export function nodeHost(options: NodeHostOptions = {}): Host {
  const { cwd } = options;
  if (cwd !== undefined && !path.isAbsolute(cwd)) {
    throw new Error(`nodeHost: cwd must be an absolute path, and "${cwd}" is not.`);
  }
  return makeHost({
    name: "node",
    capabilities: options.capabilities ?? PLATFORM_CAPABILITIES.node,
    onUse: options.onUse,
    onCallable: options.onCallable,
    functions: options.functions,
    parts: {
      files: nodeFilesPart(options.files, cwd),
      network: options.network ?? nodeNetwork,
      subprocess: subprocessFor(options),
      env: nodeEnv,
      terminal: nodeTerminal,
      system: cwd === undefined ? nodeSystem : systemIn(cwd),
      settings: nodeSettings,
      clock: options.clock ?? realClock,
      random: nodeRandom,
    },
  });
}

// Read at the time of the call, not when this file loads, so a test that
// replaces the global `fetch` is honoured.
const nodeNetwork: HostNetwork = {
  fetch: (input, init) => globalThis.fetch(input, init),
};

const nodeEnv: HostEnv = {
  get: (name) => process.env[name] ?? null,
  set: (name, value) => {
    process.env[name] = value;
  },
  all: () => definedVariables(process.env),
};

const nodeSettings: HostSettings = {
  read: (name) => process.env[name] ?? null,
  // Through the console, by level, not `process.stderr.write`, so a
  // program that replaces the console sinks sees these messages too.
  log: consoleLogSink,
};

/** A blank line answered within this window of the prompt attaching cannot
 *  be a human reacting to the prompt (buffered lines arrive in ~1ms; human
 *  reaction to a newly-visible prompt is 150ms+). */
const BUFFERED_BLANK_LINE_MS = 25;

const nodeTerminal: HostTerminal = {
  // Through the console, for the same reason as `settings.log` above: the
  // REPL's console capture must see what `print` prints.
  print: (values) => console.log(...values),
  writeOut: (text) => {
    process.stdout.write(text);
  },
  writeErr: (text) => {
    process.stderr.write(text);
  },
  readAll: async () => {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer));
    }
    return Buffer.concat(chunks).toString("utf8");
  },
  isInteractive: () => process.stdin.isTTY === true,
  size: () => {
    const { columns, rows } = process.stdout;
    if (columns === undefined || rows === undefined) {
      return null;
    }
    return { columns, rows };
  },
  // Read at the time of the call, so a test can set the variables.
  supportsColor: () => {
    const noColor = process.env.NO_COLOR;
    if (noColor !== undefined && noColor !== "") {
      return false;
    }
    const force = process.env.FORCE_COLOR;
    if (force !== undefined && force !== "" && force !== "0" && force !== "false") {
      return true;
    }
    return process.stdout.isTTY === true;
  },
  readLine: (prompt, signal) => {
    if (signal?.aborted) {
      return Promise.reject(signal.reason);
    }
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    return new Promise<string>((resolve, reject) => {
      // Readline holds stdin exclusively, so a blocked read after Ctrl-C or
      // a race-loser abort would otherwise sit there forever.
      // Standard input ended (a pipe ran dry, or Ctrl-D): there is no line.
      const onClose = () => {
        signal?.removeEventListener("abort", onAbort);
        resolve("");
      };
      const onAbort = () => {
        // Closing the interface fires "close" too; that is not an end of
        // input.
        rl.removeListener("close", onClose);
        try {
          rl.close();
        } catch {}
        reject(signal?.reason);
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      rl.once("close", onClose);
      const ask = () => {
        const askedAt = Date.now();
        rl.question(prompt, (answer: string) => {
          // A blank line that lands faster than a human could react to the
          // prompt was buffered while the program was busy — an Enter
          // pressed to check on a slow run, not an answer — and would
          // otherwise become an accidental (empty) submission. Discard it
          // and re-ask; the next buffered line (real type-ahead) is
          // delivered normally. Deliberate blank answers arrive after
          // human-scale delay and are kept. Only interactive stdin is
          // filtered: piped input legitimately arrives instantly. Real wall
          // clock on purpose — this measures I/O latency, and fake-clock
          // tests use inputOverride, never this path.
          if (
            answer === "" &&
            process.stdin.isTTY &&
            Date.now() - askedAt < BUFFERED_BLANK_LINE_MS
          ) {
            ask();
            return;
          }
          signal?.removeEventListener("abort", onAbort);
          rl.removeListener("close", onClose);
          rl.close();
          resolve(answer);
        });
      };
      ask();
    });
  },
};

let cachedOperatingSystem: OperatingSystem | null = null;

/**
 * The operating system, cached because it cannot change while the process
 * runs. Follows the popular Node packages (sindresorhus/open, is-wsl,
 * node-notifier): `process.platform` first, and on Linux a look in
 * /proc/version for "microsoft", because WSL reports itself as Linux.
 * Anything not darwin, win32, or linux is "unknown".
 */
function operatingSystem(): OperatingSystem {
  if (cachedOperatingSystem !== null) {
    return cachedOperatingSystem;
  }
  const p = process.platform;
  if (p === "darwin") {
    cachedOperatingSystem = "macos";
  } else if (p === "win32") {
    cachedOperatingSystem = "windows";
  } else if (p === "linux") {
    let version = "";
    try {
      version = readFileSync("/proc/version", "utf8");
    } catch {
      version = "";
    }
    cachedOperatingSystem = /microsoft/i.test(version) ? "wsl" : "linux";
  } else {
    cachedOperatingSystem = "unknown";
  }
  return cachedOperatingSystem;
}

const nodeSystem: HostSystem = {
  operatingSystem,
  cwd: () => process.cwd(),
  homeDir: () => os.homedir(),
  tempDir: () => os.tmpdir(),
  args: () => process.argv,
  processId: () => process.pid,
  // Windows has no getuid; its temp folder is already per user.
  userId: () => (process.getuid === undefined ? "0" : String(process.getuid())),
  moduleDir: (moduleUrl) => path.dirname(fileURLToPath(moduleUrl)),
  isMainModule: (moduleUrl) => process.argv[1] === fileURLToPath(moduleUrl),
  installDir: () => {
    try {
      return getPackageRoot();
    } catch {
      return null;
    }
  },
  realDir: (dir) => {
    try {
      return rootPath(root(dir));
    } catch {
      return dir;
    }
  },
  exit: (code) => process.exit(code),
  setTitle: (title) => {
    process.title = title;
  },
  // Read at the time of the call: a test stands in for process.send.
  parentChannel: () => {
    const send = process.send;
    if (typeof send !== "function") {
      return null;
    }
    return {
      send: (message) => {
        send.call(process, message);
      },
      onMessage: (listener) => {
        process.on("message", listener);
        return () => {
          process.removeListener("message", listener);
        };
      },
    };
  },
  onExit: (fn) => {
    process.on("exit", fn);
  },
};

/** `nodeSystem` for a host whose working folder is `cwd`. */
function systemIn(cwd: string): HostSystem {
  return {
    ...nodeSystem,
    cwd: () => cwd,
    realDir: (dir) => {
      try {
        return rootPath(root(dir, cwd));
      } catch {
        return dir;
      }
    },
  };
}

/** The subprocess part for these options: with the sandbox when one was
 *  given and this process can apply it, and in the host's folder. */
function subprocessFor(options: NodeHostOptions): HostSubprocess {
  const base = sandboxedSubprocess(options);
  return options.cwd === undefined ? base : subprocessIn(base, options.cwd);
}

function sandboxedSubprocess(options: NodeHostOptions): HostSubprocess {
  if (options.sandbox == null) {
    return nodeSubprocess;
  }
  if (options.insideSandbox === true) {
    return subprocessInside(options.sandbox);
  }
  const probe = options.sandboxProbe ?? canApplyProfile;
  return probe()
    ? subprocessWithSandbox(options.sandbox, options.onSandboxBlocked)
    : nodeSubprocess;
}

/** `base` for a host whose working folder is `cwd`: a command given no
 *  folder runs there, where it would otherwise run in the process's
 *  folder. */
function subprocessIn(base: HostSubprocess, cwd: string): HostSubprocess {
  return {
    ...base,
    // `??` and not a spread: the stdlib passes `cwd: undefined` when the
    // caller named no folder, and a spread would let that key win.
    run: (command, options = {}) => base.run(command, { ...options, cwd: options.cwd ?? cwd }),
    start: (command, options = {}) => base.start(command, { ...options, cwd: options.cwd ?? cwd }),
  };
}

const nodeRandom: HostRandom = {
  id: () => nanoid(),
  bytes: (length) => new Uint8Array(randomBytes(length)),
};
