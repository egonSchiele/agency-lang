// The host: everything the runtime and the stdlib need from the platform
// they run on. A Node process, a browser, and a test each build one. See
// docs/dev/runtime/host.md and docs/superpowers/specs/2026-10-05-host-and-platforms.md.
//
// This file imports no Node module and uses no Node global, because every
// platform's entry point reaches it.

import type { Clock } from "../runtime/clock.js";
import type { LogLevel } from "../logger.js";

/** The seven things a host may lack or refuse. A function or node names
 *  the ones it needs with the `@capabilities(...)` tag, and the compiler
 *  checks them against the platform being compiled for. */
export const CAPABILITIES = [
  "fileRead",
  "fileWrite",
  "network",
  "subprocess",
  "env",
  "terminal",
  "llm",
] as const;

export type Capability = (typeof CAPABILITIES)[number];

/** The platforms a program can be compiled for. */
export type Platform = "node" | "browser";

/** Which capabilities each platform has. The compiler reads this to refuse
 *  a program that needs more than its platform can give, and the default
 *  host of each platform reads it to grant the same list. One table, so the
 *  two cannot disagree. */
export const PLATFORM_CAPABILITIES: Record<Platform, Capability[]> = {
  node: ["fileRead", "fileWrite", "network", "subprocess", "env", "terminal", "llm"],
  browser: ["network", "env", "terminal", "llm"],
};

/** The operating system a host runs on. `browserHost` reports `"unknown"`. */
export type OperatingSystem = "macos" | "linux" | "windows" | "wsl" | "unknown";

/** A directory an approval named, realpathed once by the host that made
 *  it. Every file operation takes one; nothing takes a bare string root.
 *  Only files under lib/host read its inside (`rootPath` in roots.ts). */
export type { Root } from "./roots.js";
import type { Root } from "./roots.js";

/** A whole path the approval named, as its real parent plus a final name
 *  that is never followed. */
export type Located = { root: Root; target: string };

export type Entry = { name: string; type: "file" | "dir" | "other"; size: number };

/** A symlinked entry of a directory. `target` is the real path of what it
 *  points at, and `type` what that is. Both say "nothing" for a link that
 *  points nowhere: `target` is null and `type` is `"other"`. */
export type Link = { name: string; target: string | null; type: Entry["type"] };

/** What `stat` says about a path. `null` from `stat` means nothing is
 *  there. */
export type FileStat = {
  kind: "file" | "dir" | "other";
  size: number;
  /** Milliseconds since the Unix epoch. */
  modifiedMs: number;
};

export const WRITE_MODES = ["overwrite", "append", "create-only"] as const;
export type WriteMode = (typeof WRITE_MODES)[number];
/** `makeFolders` creates the file's folder, and any folder above it that
 *  is missing, the root included, in the same step as the write: no other
 *  call runs between the check of the root, the creation, and the write. */
export type WriteOptions = { mode?: WriteMode; fileMode?: number; makeFolders?: boolean };
/** The open operations create no folders, so they take no `makeFolders`. */
export type OpenOptions = Omit<WriteOptions, "makeFolders">;

/** An open file for writes at positions, from `openForWrite`. */
export type WritableFile = {
  /** Write all of `data` at `position`, looping over a short write. */
  writeAt(data: Uint8Array, position: number): Promise<void>;
  truncate(size: number): Promise<void>;
  close(): Promise<void>;
};

export type AppendableFile = {
  /** Write all of `data` at the end of the file. */
  append(data: Uint8Array): Promise<void>;
  close(): Promise<void>;
};

/** The files. Every function takes a `Root` an approval named, and a host
 *  built with a narrower root reaches less. The rule every host keeps: under
 *  an approval that names directory D, no byte is read from or written to
 *  a path outside D, and a symlink below D is refused. Reading and
 *  resolving need `fileRead`; writing, moving, and deleting need
 *  `fileWrite`. See docs/dev/stdlib/contained-files.md. */
export type HostFiles = {
  /** The root for a directory a caller spelled, realpathed once. */
  root(dir: string): Promise<Root>;
  /** The root an approval already named, spelled the way the approver saw
   *  it: every existing component must be a real directory, so a link
   *  planted at the approved path while the prompt was pending is
   *  refused. */
  fixedRoot(dir: string): Promise<Root>;
  /** The real spelling of a directory, for an interrupt payload or a
   *  comparison of paths. */
  realDir(dir: string): Promise<string>;
  /** Split a whole path into its real parent and final name. */
  wholePath(path: string): Promise<Located>;
  /** The whole-path twin of `fixedRoot`: the real parent the approver saw,
   *  checked to still be spelled without links, plus the final name. */
  fixedPath(path: string): Promise<Located>;
  /** The real spelling of a whole path, for an interrupt payload. */
  realPath(path: string): Promise<string>;
  /** `target` under `root`, validated: a path this host's subprocess part
   *  understands, for a program such as ffmpeg or a module loader. */
  resolvePath(root: Root, target: string): Promise<string>;
  /** The `dir` and `filename` an interrupt payload shows for a single-file
   *  operation. Runs its steps in one piece, with no await between them,
   *  because it runs between a wrapper's call and its interrupt. A missing
   *  `dir` is refused unless `dirMayBeMissing` is true, which a write that
   *  creates its own folders passes. */
  locate(
    dir: string,
    filename: string,
    operation: "read" | "write",
    dirMayBeMissing?: boolean,
  ): Promise<{ dir: string; filename: string }>;
  /** The whole-path twin of `locate`: one path to its real folder and final
   *  name. An existing path becomes its whole real path, links included, so
   *  the final name is never a link. With `mayBeMissing`, a path whose
   *  folders are missing keeps its deepest existing folder's real path plus
   *  the rest as written; without it, a missing folder is refused. Same
   *  single-piece rule as `locate`. */
  locateFile(
    path: string,
    operation: "read" | "write",
    mayBeMissing?: boolean,
  ): Promise<{ dir: string; filename: string }>;
  /** Hold a lock on one path for the length of `work`. The lock belongs
   *  to the host, so it covers every run that shares it. */
  withLock<T>(root: Root, target: string, work: () => Promise<T>): Promise<T>;

  readText(root: Root, target: string): Promise<string>;
  readBytes(root: Root, target: string): Promise<Uint8Array>;
  /** The file in pieces, for one too large to buffer. */
  readChunks(root: Root, target: string): AsyncIterable<Uint8Array>;
  /** One level of a directory. Symlinked entries are left out. */
  list(root: Root, target: string): Promise<Entry[]>;
  /** The symlinked entries `list` leaves out, each with what it points
   *  at. A shell glob still matches them. */
  links(root: Root, target: string): Promise<Link[]>;
  stat(root: Root, target: string): Promise<FileStat | null>;

  writeText(root: Root, target: string, content: string, options?: WriteOptions): Promise<void>;
  writeBytes(root: Root, target: string, bytes: Uint8Array, options?: WriteOptions): Promise<void>;
  /** Read a file, call `change` with its text (`null` when it does not
   *  exist), and write the result. No other call on the same file runs
   *  between the read and the write. */
  updateText(root: Root, target: string, change: (current: string | null) => string): Promise<void>;
  openForWrite(root: Root, target: string, options?: OpenOptions): Promise<WritableFile>;
  /** A file kept open for appends, for a writer that adds a line at a
   *  time. Two handles on one file never write over each other. */
  openForAppend(root: Root, target: string, options?: OpenOptions): Promise<AppendableFile>;
  mkdir(root: Root, target: string): Promise<void>;
  /** Make `target` a folder only this user can use, or check that it is
   *  one already: a real folder, owned by this user, with no access for
   *  anyone else (mode 0700). Its parent must exist. Throws, naming the
   *  folder, when an existing one fails a check; it never changes an
   *  existing folder's mode. For a folder in a shared place such as
   *  `/tmp`, where another user could create it first. With `mustBeNew`,
   *  an existing folder is an error whose `code` is `EEXIST`, for a caller
   *  that picks a fresh name and must never share a folder. */
  privateDir(root: Root, target: string, options?: { mustBeNew?: boolean }): Promise<void>;
  remove(root: Root, target: string): Promise<void>;
  copy(from: Located, to: Located): Promise<void>;
  move(from: Located, to: Located): Promise<void>;
};

/** What the Agency functions `env` and `setEnv` read and write. This is a
 *  capability because it hands any variable to the program, and so to an
 *  agent. The runtime's own reads go through `settings` instead. */
export type HostEnv = {
  get(name: string): string | null;
  set(name: string, value: string): void;
  /** Every variable, for a child process's environment. A copy: writing
   *  to it changes nothing. */
  all(): Record<string, string>;
};

/** The terminal, for `print`, `input`, and the stdlib functions that write
 *  to standard output or standard error. */
export type HostTerminal = {
  /** Print values on one line, the way `print` in Agency does. The values
   *  are not strings: a host formats them. `nodeHost` hands them to
   *  `console.log`, so an object prints the way Node prints it. */
  print(values: unknown[]): void;
  /** Write text to standard output, with no newline added. */
  writeOut(text: string): void;
  /** Write text to standard error, with no newline added. */
  writeErr(text: string): void;
  /** Show `prompt` and read one line. Rejects with the signal's reason when
   *  `signal` aborts while waiting, and resolves with "" when standard
   *  input ends first. */
  readLine(prompt: string, signal?: AbortSignal): Promise<string>;
  /** Everything on standard input until it ends, as text. */
  readAll(): Promise<string>;
  /** Whether a person is at the terminal. False under a pipe or in CI. */
  isInteractive(): boolean;
  /** The width and height in character cells, or null when standard
   *  output is not a terminal (a pipe, a file). */
  size(): TerminalSize | null;
  /** Whether output should carry ANSI colour. On Node that is the usual
   *  convention: no when `NO_COLOR` is set, yes when `FORCE_COLOR` is set
   *  to anything but an empty string, `0`, or `false`, and otherwise yes
   *  when standard output is a terminal. */
  supportsColor(): boolean;
};

export type TerminalSize = { columns: number; rows: number };

/** Facts about the process and the machine. Every host has these, so they
 *  are not a capability. `browserHost` answers each with a value the app
 *  gave it or a fixed default, and refuses only `exit`. */
export type HostSystem = {
  operatingSystem(): OperatingSystem;
  cwd(): string;
  homeDir(): string;
  tempDir(): string;
  /** The command line, as Node gives it: the runtime, the script, then the
   *  program's own arguments. */
  args(): string[];
  processId(): number;
  /** The id of the user the process runs as, for a name in a shared
   *  folder such as `/tmp`. A fixed `"0"` where there is none. */
  userId(): string;
  /** The directory of the module whose `import.meta.url` is given. */
  moduleDir(moduleUrl: string): string;
  /** Where the agency-lang package is installed, for the files it ships
   *  (the stdlib, its docs, the agents' skills and prompts) and for policy
   *  patterns that name them; null where the package is bundled into the
   *  program, as in a browser. */
  installDir(): string | null;
  /** The real spelling of a directory, the way file effects spell the
   *  paths in their payloads: links resolved through the part that exists,
   *  the rest as written, so a directory not made yet is spelled the way
   *  it will be. Synchronous, because the policy directories are resolved
   *  while a context is built. */
  realDir(dir: string): string;
  /** Whether the module whose `import.meta.url` is given is the one the
   *  process was started with. A compiled program runs its `main` node only
   *  when this is true. */
  isMainModule(moduleUrl: string): boolean;
  exit(code: number): never;
  /** Name the process, as `ps` and an activity monitor show it. A
   *  platform with no process name ignores it. */
  setTitle(title: string): void;
  /** The channel to the parent process, when the parent forked this one
   *  with an IPC channel the way Agency's subprocess runs do, or null.
   *  `send` throws once the parent is gone. */
  parentChannel(): ParentChannel | null;
  /** Run `fn` as the process ends, for a synchronous write such as the
   *  coverage file. On a platform whose process does not end, `fn` never
   *  runs. */
  onExit(fn: () => void): void;
};

export type ParentChannel = {
  send(message: unknown): void;
  /** Hand every message from the parent to `listener` until the returned
   *  function is called. */
  onMessage(listener: (message: unknown) => void): () => void;
  /** Whether the parent asked for the run's log lines, which hold whole
   *  prompts. Absent is no, except for a parent process, which says so in
   *  its run instruction. Read it through `wantsLog` (runParent.ts). */
  wantsLog?: boolean;
};

/** How the runtime reads what it needs for itself and reports what it must.
 *  `read` answers the test switches, the log level, and the API key a
 *  connector sends; on Node it reads the same variables as `env.get`. The
 *  difference is who asks: a program calling `env("KEY")` goes through the
 *  `env` capability, which a host can refuse, and the runtime reading
 *  `AGENCY_MAX_COST` goes through here, which no host refuses. */
export type HostSettings = {
  read(name: string): string | null;
  /** Where a line from the runtime's logger goes. The level is the
   *  logger's; the line is already formatted. Never throws. */
  log(level: LogLevel, text: string): void;
};

/** Random values. `nodeHost` and `browserHost` use the platform's secure
 *  source; `memoryHost` returns a sequence a test can predict. */
export type HostRandom = {
  /** A short unique id, the way `nanoid()` makes one. */
  id(): string;
  bytes(length: number): Uint8Array;
};

/** What a host runs: a program with its arguments, or a script bash runs. */
export type Command =
  { kind: "program"; program: string; args: string[] } | { kind: "shell"; script: string };

/** What a shell command may touch, as absolute folder paths. */
export type ShellSandbox = {
  /** Folders the command may write in. */
  writable: string[];
  /** The writable folders that were opened for the work itself, for the
   *  note a failed command gets. `writable` also holds temp folders, tool
   *  caches and git's own files, which that note should not point at.
   *  When left out, the note names the first writable folder. */
  workFolders?: string[];
  /** Folders inside a writable one that stay read-only, with all they hold. */
  protected: string[];
  /** Paths that cannot be replaced, renamed or removed. What is inside one stays writable. */
  pinned: string[];
  /** Folders the command may not read. */
  unreadable: string[];
  /** Folders inside an unreadable one that it may read. */
  readable: string[];
  /** Files and folders inside a readable one that it still may not read,
   *  such as a token a tool keeps in its own folder. */
  hidden: string[];
  /** Variables the command runs with, over its own. They point tools away
   *  from what the sandbox blocks, such as a cache under the home folder. */
  environment: Record<string, string>;
  /** The sites the command may reach, through the host's proxy: a name,
   *  `*.name` for its subdomains, or `name:port` for a port other than 80
   *  and 443. Empty or left out: no network. Read it with `sandboxHosts`. */
  hosts?: string[];
  /** Whether the command may open ports on this computer and reach the
   *  ones that are open, its own and every other program's. Not when left
   *  out. */
  localPorts?: boolean;
  /** Whether the command may ask the Mac's certificate service to check
   *  a certificate. A tool that uses the Mac's own certificate store, as
   *  pnpm 12 does, cannot open an https connection without it. Not when
   *  left out, because it is a way around `hosts`: the service fetches a
   *  missing issuer from an address written in the certificate, the
   *  command can write the certificate, and the service is outside the
   *  sandbox. So a command can send data in an address to any site, or a
   *  GET to a local service. Turn it on only where that is acceptable. */
  certificateService?: boolean;
  /** How many days old a package version must be before a package tool
   *  in the sandbox installs it new. The tools enforce it themselves,
   *  from variables in `environment`; this field is what the note a
   *  failed command gets reads. None when left out or 0. */
  packageAgeDays?: number;
  /** Programs the command may not start. None when left out. */
  refusedPrograms?: RefusedPrograms;
};

/** Programs a sandboxed command may not start, such as a program that
 *  crashes in the sandbox. Starting one fails with "Operation not
 *  permitted", and the program never runs. */
export type RefusedPrograms = {
  /** Absolute paths. A folder refuses every program inside it, such as an
   *  app bundle. */
  paths: string[];
  /** Added, as written, to the note a failed command gets: what to do in
   *  place of the refused programs. */
  note: string;
};

/** The sites a sandbox's commands may reach. The network fields are
 *  optional so that a sandbox written before they existed, by a program
 *  that names every field, still means what it meant: no network. */
export function sandboxHosts(sandbox: ShellSandbox): string[] {
  return sandbox.hosts ?? [];
}

export type RunOptions = {
  /** The working directory; the host's own when left out. */
  cwd?: string;
  /** The child's whole environment; the host's own when left out. */
  env?: Record<string, string>;
  /** Sent to standard input, which is then closed. Without it standard
   *  input is closed at once. */
  input?: string | Uint8Array;
  /** The child is killed when it has run this long. 0 or absent: no limit. */
  timeoutMs?: number;
  /** The child is killed when this fires. */
  signal?: AbortSignal;
  /** Each of standard output and standard error is kept up to this many
   *  bytes; past it the child is killed and `truncated` names the stream.
   *  0 or absent: no limit. */
  maxOutputBytes?: number;
  /** Whether standard output and standard error are collected. A child
   *  that writes for minutes, such as a speech player, is not collected. */
  collect?: { stdout: boolean; stderr: boolean };
  /** The signal a kill sends. SIGTERM when left out. */
  killSignal?: "SIGTERM" | "SIGKILL";
  /** Run the command in the host's shell sandbox. A host with none
   *  refuses the run rather than run it outside. */
  sandboxed?: boolean;
};

/** How a child ended. The caller decides what each case means. */
export type RunResult = {
  /** The exit code, or null when a signal ended the child. */
  exitCode: number | null;
  /** The signal that ended the child, or null. */
  signal: string | null;
  stdout: string;
  stderr: string;
  /** The stream that reached `maxOutputBytes`, for which the child was
   *  killed, or null. */
  truncated: "stdout" | "stderr" | null;
  /** The child was killed because `timeoutMs` passed. */
  timedOut: boolean;
  /** The child was killed because `signal` fired. */
  aborted: boolean;
  /** The sites the sandbox's proxy refused while the child ran: ones not
   *  on its list. Absent for a run outside a sandbox, or one that was
   *  refused none. They are this command's own. A request from a tool
   *  that drops the command's name from the proxy's address counts for
   *  every sandboxed command with the same list running at that moment. */
  blockedSites?: string[];
};

/** A child that was started and is still running. */
export type RunningProcess = {
  /** The child's pid, which is also its process group. Null when the
   *  platform gave none because the child never started; `wait()` then
   *  rejects with the reason. */
  pid: number | null;
  kill(signal?: "SIGTERM" | "SIGKILL"): void;
  /** Resolves when the child ends. */
  wait(): Promise<RunResult>;
  /** The output collected so far, kept within `maxOutputBytes`. */
  output(): { stdout: string; stderr: string };
};

/** Subprocesses. `run` starts a child and waits for it. A program that
 *  cannot be started rejects with the platform's error (`ENOENT` on
 *  Node), not a result. `start` hands back the running child, for a
 *  caller that stops it on an event of its own, such as a keypress.
 *  `locate` is the path a program name resolves to on the search path,
 *  the way the shell finds it (`PATH`, and `PATHEXT` on Windows), or
 *  null when nothing executable has that name. */
export type HostSubprocess = {
  run(command: Command, options?: RunOptions): Promise<RunResult>;
  start(command: Command, options?: RunOptions): Promise<RunningProcess>;
  locate(program: string): Promise<string | null>;
  /** The sandbox a `sandboxed` run goes in, or null when this host has
   *  none. */
  sandbox(): ShellSandbox | null;
  /** Starts the command in its own process group with its three standard
   *  streams ignored, and resolves once it has started. This process does
   *  not wait for it, and its end does not stop it. Background jobs use
   *  it (docs/dev/stdlib/jobs.md). */
  startDetached(command: Command, options?: DetachedOptions): Promise<{ pid: number }>;
  /** Whether a process with this pid exists. "unknown" when the platform
   *  could not say. */
  processState(pid: number): "alive" | "gone" | "unknown";
  /** When the process started, in milliseconds, or null when it cannot be
   *  read: the process is gone, or the platform has no `ps -o lstart`. A
   *  caller compares it with a time it saved, so a pid the system has
   *  given to another process is not taken for the one it started. */
  processStartedAt(pid: number): number | null;
  /** SIGTERM to the process group `pid` leads, then SIGKILL after the
   *  host's grace period. Resolves when the group is gone, or when it
   *  has given up waiting. */
  stopGroup(pid: number): Promise<void>;
};

/** Where and with what a detached command starts. */
export type DetachedOptions = {
  /** The working directory; the host's own when left out. */
  cwd?: string;
  /** The command's whole environment; the host's own when left out. */
  env?: Record<string, string>;
  /** A file both output streams are appended to, created when missing
   *  with only this user able to read it. A symbolic link there is
   *  refused. The streams are ignored when left out. */
  outputFile?: string;
};

/** The network, as the platform's own `fetch`: the same arguments and the
 *  same `Response`. A host can refuse it, limit it to a list of sites, or
 *  answer from scripted responses, the way the test runner's fetch mocks
 *  do. */
export type HostNetwork = {
  fetch(input: string | URL | Request, init?: RequestInit): Promise<Response>;
};

/** The parts a host is built from. `files`, `network`, `subprocess`,
 *  `env`, and `terminal` are capabilities, so a host may leave them out; `makeHost`
 *  then supplies parts that refuse. The other parts are required. */
export type HostParts = {
  files?: HostFiles;
  network?: HostNetwork;
  subprocess?: HostSubprocess;
  env?: HostEnv;
  terminal?: HostTerminal;
  system: HostSystem;
  settings: HostSettings;
  clock: Clock;
  random: HostRandom;
};

/** The interrupt the runtime raises before each call of a host function.
 *  Its data is the call's arguments by parameter name. */
export type HostInterrupt = {
  effect: string;
  message: string;
};

/** What a host function is told about one call. */
export type HostCall = {
  /** Aborted when the run is cancelled. */
  signal: AbortSignal;
};

/** A function the host provides to Agency code that declared it with
 *  `expected def`. `args` holds the call's arguments by parameter name, as
 *  JSON values, and the function checks them itself. It returns a JSON
 *  value and throws on an error. See
 *  docs/dev/language/expected-functions.md. */
export type HostFunction = {
  run: (args: Record<string, unknown>, call: HostCall) => Promise<unknown> | unknown;
  /** Absent means the call needs no approval. */
  interrupt?: HostInterrupt;
};

export type HostFunctions = Record<string, HostFunction>;

export type Host = {
  /** Names the host in error messages: "node", "browser", "memory". */
  name: string;
  /** What this host has. `requireCapabilities` checks against it, and a
   *  `run()` child is given the same list. */
  capabilities: Capability[];
  /** See `MakeHostArgs.onCallable`. Absent on every host but the test
   *  runner's. */
  onCallable?: (event: CallableEvent) => void;
  files: HostFiles;
  network: HostNetwork;
  subprocess: HostSubprocess;
  env: HostEnv;
  terminal: HostTerminal;
  system: HostSystem;
  settings: HostSettings;
  clock: Clock;
  random: HostRandom;
  /** The functions this host provides to `expected def` declarations, by
   *  name. Empty on a host that was given none. */
  functions: HostFunctions;
};

/** The capability each capability part needs. A part not listed here
 *  (`system`, `settings`, `clock`, `random`) is on every host. `files`
 *  needs two: `fileRead` for the part, and `fileWrite` for the functions
 *  in FILE_WRITE_FUNCTIONS. */
export const PART_CAPABILITY = {
  files: "fileRead",
  network: "network",
  subprocess: "subprocess",
  env: "env",
  terminal: "terminal",
} as const satisfies Record<string, Capability>;

export type CapabilityPart = keyof typeof PART_CAPABILITY;

/** The functions of the files part that write, move, or delete. They need
 *  `fileWrite`; the rest of the part needs `fileRead`. */
export const FILE_WRITE_FUNCTIONS: (keyof HostFiles)[] = [
  "writeText",
  "writeBytes",
  "updateText",
  "openForWrite",
  "openForAppend",
  "mkdir",
  "privateDir",
  "remove",
  "copy",
  "move",
];

/** The capability one function of a capability part needs. */
export function functionCapability(part: CapabilityPart, fn: string): Capability {
  if (part === "files" && FILE_WRITE_FUNCTIONS.includes(fn as keyof HostFiles)) {
    return "fileWrite";
  }
  return PART_CAPABILITY[part];
}

/** Thrown when code asks a host for something it cannot do. Agency turns an
 *  error thrown inside a function into a failure result, so a program sees
 *  a failed call with this message. A refusing host never reports success
 *  for work it did not do. */
export class UnsupportedOnHostError extends Error {
  readonly capability: Capability;
  readonly hostName: string;
  /** The host function that was called, as "part.function", when one was. */
  readonly functionName: string | null;

  constructor(args: { capability: Capability; hostName: string; functionName?: string }) {
    const subject = args.functionName ? `${args.functionName} needs` : "This needs";
    super(
      `${subject} the ${args.capability} capability, which the ${args.hostName} host does not have.`,
    );
    this.name = "UnsupportedOnHostError";
    this.capability = args.capability;
    this.hostName = args.hostName;
    this.functionName = args.functionName ?? null;
  }
}

/** A function or node starting, with what its `@capabilities` tag names,
 *  or ending. `enterCallable` (lib/runtime/capabilities.ts) reports both
 *  to the host's `onCallable`, when it has one. */
export type CallableEvent =
  { kind: "enter"; name: string; capabilities: Capability[] } | { kind: "exit"; name: string };

export type MakeHostArgs = {
  name: string;
  capabilities: Capability[];
  parts: HostParts;
  /** Called with the function's name, as "part.function", and its
   *  capability before any capability function runs. The test runner uses
   *  it to record which capabilities a test used. */
  onUse?: (functionName: string, capability: Capability) => void;
  /** Called when a function or node starts and when it ends. The test
   *  runner uses it with `onUse` to attribute each host use to the
   *  functions that were running. Decided once, when the host is built,
   *  so a program cannot turn it on or point it somewhere by changing a
   *  setting at run time. */
  onCallable?: (event: CallableEvent) => void;
  /** The host functions, by name. See `HostFunction`. */
  functions?: HostFunctions;
};

/**
 * Build a host from its parts. For each capability part:
 *
 * - when its capability is granted, the part comes from `parts`, and a
 *   missing part is an error here, not later;
 * - when it is not, the host gets a part whose every function throws
 *   `UnsupportedOnHostError`.
 *
 * So no host writes a refusal, and a host with fewer capabilities is the
 * same code with a shorter list.
 */
export function makeHost(args: MakeHostArgs): Host {
  const { name, capabilities, parts, onUse, onCallable } = args;
  for (const capability of capabilities) {
    if (!CAPABILITIES.includes(capability)) {
      throw new Error(`Unknown capability "${capability}" for the ${name} host.`);
    }
  }
  checkHostFunctions(args.functions ?? {}, name);
  const given = parts as unknown as Record<string, Record<string, unknown> | undefined>;
  const built: Record<string, object> = {};
  for (const part of Object.keys(PART_CAPABILITY) as CapabilityPart[]) {
    const capability = PART_CAPABILITY[part];
    if (!capabilities.includes(capability)) {
      built[part] = refusedPart(part, capability, name);
      continue;
    }
    const implementation = given[part];
    if (implementation === undefined) {
      throw new Error(`The ${name} host grants ${capability} but its parts have no ${part}.`);
    }
    built[part] = wrapPart(part, implementation, capabilities, name, onUse);
  }
  return {
    name,
    capabilities: [...capabilities],
    onCallable,
    files: built.files as HostFiles,
    network: built.network as HostNetwork,
    subprocess: built.subprocess as HostSubprocess,
    env: built.env as HostEnv,
    terminal: built.terminal as HostTerminal,
    system: parts.system,
    settings: parts.settings,
    clock: parts.clock,
    random: parts.random,
    functions: { ...args.functions },
  };
}

const HOST_FUNCTION_FIELDS: string[] = ["run", "interrupt"] satisfies (keyof HostFunction)[];

/** Refuse a host function whose interrupt would never be raised, because
 *  its field is misspelled or its effect is missing. Ignoring the mistake
 *  would run the function with no approval. */
function checkHostFunctions(functions: HostFunctions, hostName: string): void {
  for (const [functionName, provided] of Object.entries(functions)) {
    const unknown = Object.keys(provided).find((field) => !HOST_FUNCTION_FIELDS.includes(field));
    if (unknown !== undefined) {
      throw new Error(
        `Unknown field "${unknown}" on the function ${functionName} of the ${hostName} host. A host function has \`run\` and, to ask approval before each call, \`interrupt\`.`,
      );
    }
    const { interrupt } = provided;
    if (interrupt === undefined) {
      continue;
    }
    if (typeof interrupt?.effect !== "string" || typeof interrupt.message !== "string") {
      throw new Error(
        `The \`interrupt\` of the function ${functionName} of the ${hostName} host needs an \`effect\` and a \`message\`, both strings.`,
      );
    }
  }
}

/** A part whose every function throws, for a capability the host lacks.
 *  A Proxy, so the host need not know the part's function names: any
 *  name a caller asks for refuses with that name in the message. */
function refusedPart(part: string, capability: Capability, hostName: string): object {
  return new Proxy(
    {},
    {
      get: (_target, property) => {
        if (typeof property !== "string") {
          return undefined;
        }
        return () => {
          throw new UnsupportedOnHostError({
            capability,
            hostName,
            functionName: `${part}.${property}`,
          });
        };
      },
    },
  );
}

/** Functions that describe the host and do nothing: asking one uses no
 *  capability, so it is not refused and not reported to `onUse`. A host
 *  that refuses the whole part still refuses them (`refusedPart`). */
const DESCRIBING_FUNCTIONS: string[] = ["subprocess.sandbox"];

/** The part with each function wrapped: a function whose own capability
 *  (`fileWrite`, for a write on the files part) is not granted refuses,
 *  and the rest call `onUse` first when there is one. */
function wrapPart(
  part: CapabilityPart,
  implementation: Record<string, unknown>,
  capabilities: Capability[],
  hostName: string,
  onUse: MakeHostArgs["onUse"],
): object {
  const wrapped: Record<string, unknown> = {};
  for (const [fn, value] of Object.entries(implementation)) {
    if (typeof value !== "function" || DESCRIBING_FUNCTIONS.includes(`${part}.${fn}`)) {
      wrapped[fn] = value;
      continue;
    }
    const capability = functionCapability(part, fn);
    const functionName = `${part}.${fn}`;
    if (!capabilities.includes(capability)) {
      wrapped[fn] = () => {
        throw new UnsupportedOnHostError({ capability, hostName, functionName });
      };
      continue;
    }
    if (!onUse) {
      wrapped[fn] = value;
      continue;
    }
    wrapped[fn] = (...callArgs: unknown[]) => {
      onUse(functionName, capability);
      return value(...callArgs);
    };
  }
  return wrapped;
}

/** The host's shell sandbox, or null when it has none, including a host
 *  that refuses subprocesses. */
export function shellSandboxOf(host: Host): ShellSandbox | null {
  try {
    return host.subprocess.sandbox();
  } catch (error) {
    if (error instanceof UnsupportedOnHostError) return null;
    throw error;
  }
}

/** Throw `UnsupportedOnHostError` for the first capability in `needed` that
 *  `host` lacks. The one function that reads `host.capabilities`. `what`
 *  names the caller in the message. */
export function requireCapabilities(host: Host, needed: Capability[], what?: string): void {
  for (const capability of needed) {
    if (!host.capabilities.includes(capability)) {
      throw new UnsupportedOnHostError({ capability, hostName: host.name, functionName: what });
    }
  }
}

/** A copy of `host` with `clock` replaced. For the callers that pass a
 *  `FakeClock` to a `RuntimeContext` and want the rest of the host as is. */
export function withClock(host: Host, clock: Clock): Host {
  return { ...host, clock };
}
