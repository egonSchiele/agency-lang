import { spawn, type ChildProcess } from "child_process";
import { StringDecoder } from "string_decoder";

import { CONFIG_OVERRIDES_ENV, serializeConfigOverrides, TRACE_ID_ENV } from "@/config/config.js";
import { ttyColor } from "@/utils/termcolors.js";
import type { RunLimits } from "@/runtime/ipc.js";

import { makeCostCapTracker } from "./subprocess.js";
import { makeStatelogCostTailer } from "./costTail.js";
import { groupKill, supervise } from "./childSupervisor.js";

/** Substituted argv must fit the OS argument-size limit; the raw failure is
 *  an opaque E2BIG from spawn. Conservative cap, checked before spawning. */
export const MAX_COMMAND_BYTES = 128 * 1024;

/** How long after SIGTERM before SIGKILL, when a limit trips. */
const KILL_GRACE_MS = 5_000;

/** How long to wait for the rest of the output once the command itself has
 *  exited. A process it left running may hold the pipes open for good. */
const OUTPUT_DRAIN_MS = 1_000;

const COST_POLL_MS = 1_000;

const BYTES_PER_MB = 1024 * 1024;

/** Keep this much of the drained stderr for error messages. */
const STDERR_TAIL_CHARS = 2_000;

export type CommandResult = { ok: true } | { ok: false; errorMessage: string };

/** How a command ended, and the end of what it wrote to stderr. */
export type CommandOutcome = { result: CommandResult; stderrTail: string };

export type CommandToRun = {
  argv: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  pipeOutput: boolean;
  limits: RunLimits;
  /** Stop the command when the statelog it writes shows more spend than this. */
  costCap?: { statelogPath: string; maxCostUsd: number };
  /** Called once the process exists. Never called for a command that could
   *  not start. */
  onStarted?: () => void;
  /** Called with every chunk of stdout, whatever the forwarding cap says. */
  onStdout?: (chunk: Buffer) => void;
};

/**
 * Run a command that writes its own statelog: spawn (not fork, so there is no
 * IPC channel) in the workdir, with the statelog handoff in the env. Every
 * compiled Agency process the command starts, directly or through
 * descendants, reads AGENCY_CONFIG_OVERRIDES at startup and writes its
 * statelog to the harness's expected path, and AGENCY_TRACE_ID keeps the
 * whole tree on one trace id (including descendants started without IPC).
 * Never throws; failures settle as { ok: false }.
 */
export async function runCommandInSpawn(args: {
  argv: string[];
  cwd: string;
  statelogPath: string;
  traceId: string;
  pipeOutput: boolean;
  limits: RunLimits;
  maxCostUsd: number;
}): Promise<CommandResult> {
  // Memory: weaker than the fork runner's, and deliberately so —
  // --max-old-space-size bounds the V8 heap of Node processes only (not
  // native allocations, not non-Node commands). Acceptable because these
  // commands are Agency CLIs, which are Node.
  const memoryMb = Math.max(1, Math.floor(args.limits.memory / BYTES_PER_MB));
  const outcome = await runCommand({
    argv: args.argv,
    cwd: args.cwd,
    env: {
      ...process.env,
      [CONFIG_OVERRIDES_ENV]: serializeConfigOverrides({
        observability: true,
        log: { logFile: args.statelogPath },
      }),
      [TRACE_ID_ENV]: args.traceId,
      NODE_OPTIONS: [process.env.NODE_OPTIONS, `--max-old-space-size=${memoryMb}`]
        .filter(Boolean)
        .join(" "),
    },
    pipeOutput: args.pipeOutput,
    limits: args.limits,
    costCap: { statelogPath: args.statelogPath, maxCostUsd: args.maxCostUsd },
  });
  return outcome.result;
}

/** Run one command in its own process group under the run's limits. Shared by
 *  both kinds of command agent. Never throws. */
export function runCommand(args: CommandToRun): Promise<CommandOutcome> {
  const totalBytes = Buffer.byteLength(args.argv.join(" "));
  if (totalBytes > MAX_COMMAND_BYTES) {
    const errorMessage =
      `the substituted command is ${totalBytes} bytes, over the ${MAX_COMMAND_BYTES}-byte cap ` +
      `(the OS rejects oversized argv with an opaque E2BIG) — an object task this large ` +
      `should travel via the input's files, not argv`;
    return Promise.resolve(notStarted(errorMessage));
  }
  return new Promise((resolve) => {
    try {
      new RunningCommand(args, resolve).start();
    } catch (error) {
      // Node refuses some arguments outright, such as one holding a null byte.
      resolve(notStarted(error instanceof Error ? error.message : String(error)));
    }
  });
}

function notStarted(errorMessage: string): CommandOutcome {
  return { result: { ok: false, errorMessage }, stderrTail: "" };
}

/** One spawned command, from start to the single outcome it settles with. */
class RunningCommand {
  private readonly child: ChildProcess;
  private readonly killTree: (signal: NodeJS.Signals) => void;
  private unsupervise = (): void => {};
  private settled = false;
  /** Why the harness is stopping the command, once a limit has tripped. */
  private stopReason: string | undefined;
  private pipedBytes = 0;
  private stderrTail = "";
  private readonly stderrDecoder = new StringDecoder("utf8");
  private readonly timers: NodeJS.Timeout[] = [];

  constructor(
    private readonly args: CommandToRun,
    private readonly resolve: (outcome: CommandOutcome) => void,
  ) {
    this.child = spawn(args.argv[0], args.argv.slice(1), {
      cwd: args.cwd,
      env: args.env,
      // Never leave a pipe unread: a full ~64 KB pipe buffer blocks a chatty
      // agent forever, and the wall clock would then report a timeout with no
      // cause. Both streams are always drained below.
      stdio: ["ignore", "pipe", "pipe"],
      // Own process group, so limit kills reach the whole TREE. The command is
      // typically a CLI wrapper whose grandchild does the real work; killing
      // only the direct child orphans the grandchild, which keeps running and
      // spending while holding our pipes open (observed: a wall-clocked agent
      // that survived 8 more minutes). Detaching also removes the tree from
      // the terminal's foreground group, so Ctrl-C no longer reaches it on its
      // own — the supervisor's SIGINT forwarding is what delivers it, as a
      // group kill.
      detached: true,
    });
    this.killTree = groupKill(this.child);
  }

  start(): void {
    this.unsupervise = supervise(this.killTree);
    this.child.on("spawn", () => this.args.onStarted?.());
    this.child.on("error", (error: NodeJS.ErrnoException) => this.settle(this.startError(error)));
    this.child.on("exit", (code, signal) => this.exited(code, signal));
    this.child.on("close", (code, signal) => this.settle(this.endResult(code, signal)));
    this.forwardOutput();
    this.watchCost();
    this.timers.push(
      setTimeout(() => this.stop(this.timeoutMessage()), this.args.limits.wallClock),
    );
  }

  /** Deliberate divergence from the fork runner: the fork path FAILS the run
   *  at the stdout limit (lib/runtime/ipc.ts settleWithLimitFailure), which is
   *  right for programmatic subprocess use. A benchmark must not score a
   *  chatty-but-correct agent zero for verbosity, so here the cap only stops
   *  forwarding. `pipedBytes` counts BOTH streams, so limits.stdout acts as a
   *  combined-output forwarding cap. */
  private forwardOutput(): void {
    this.child.stdout?.on("data", (chunk: Buffer) => {
      this.args.onStdout?.(chunk);
      if (this.mayForward(chunk)) {
        process.stdout.write(chunk);
      }
    });
    this.child.stderr?.on("data", (chunk: Buffer) => {
      const text = this.stderrDecoder.write(chunk);
      this.stderrTail = (this.stderrTail + text).slice(-STDERR_TAIL_CHARS);
      if (this.mayForward(chunk)) {
        // Red so the agent's error stream reads as one at a glance; raw when
        // stderr is not a terminal.
        process.stderr.write(process.stderr.isTTY ? ttyColor.red(chunk.toString()) : chunk);
      }
    });
  }

  private mayForward(chunk: Buffer): boolean {
    this.pipedBytes += chunk.length;
    return this.args.pipeOutput && this.pipedBytes <= this.args.limits.stdout;
  }

  /** Cost cap, without an IPC channel: the child appends promptCompletion
   *  events (each carrying its call's cost) to the statelog the harness
   *  pointed it at. Tail that file, billing each poll's delta against the
   *  shared tracker (the fork runner bills the same tracker from IPC
   *  telemetry). */
  private watchCost(): void {
    if (this.args.costCap === undefined) {
      return;
    }
    const costTail = makeStatelogCostTailer(this.args.costCap.statelogPath);
    const costCap = makeCostCapTracker(this.args.costCap.maxCostUsd);
    let billedTotal = 0;
    this.timers.push(
      setInterval(() => {
        const total = costTail.poll();
        const tripped = costCap.add(total - billedTotal);
        billedTotal = total;
        if (tripped) {
          this.stop(costCap.exceededMessage());
        }
      }, COST_POLL_MS),
    );
  }

  /** Stop the tree politely, then kill it. The outcome is settled at the kill:
   *  a process that moved to its own group survives it and may hold the pipes
   *  open, so waiting for `close` could wait forever. */
  private stop(reason: string): void {
    if (this.stopReason !== undefined) {
      return;
    }
    this.stopReason = reason;
    this.killTree("SIGTERM");
    this.timers.push(
      setTimeout(() => this.settle({ ok: false, errorMessage: reason }), KILL_GRACE_MS),
    );
  }

  /** The command itself is gone. `close` follows once every process holding
   *  the pipes is gone too, which a background process can put off for good,
   *  so give the output a moment and then settle. While the tree is being
   *  stopped, the grace period decides instead: the command's children may
   *  still be shutting down. */
  private exited(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.stopReason !== undefined) {
      return;
    }
    this.clearTimers();
    this.timers.push(setTimeout(() => this.settle(this.endResult(code, signal)), OUTPUT_DRAIN_MS));
  }

  private settle(result: CommandResult): void {
    if (this.settled) {
      return;
    }
    this.settled = true;
    this.clearTimers();
    // Whatever is left in the group is a leftover: nothing may keep writing
    // in the workdir while it is copied and graded.
    this.killTree("SIGKILL");
    this.unsupervise();
    // A process outside the group may still hold the pipes, which would keep
    // this process alive after the suite is done.
    this.child.stdout?.destroy();
    this.child.stderr?.destroy();
    this.resolve({ result, stderrTail: this.stderrTail.trim() });
  }

  private clearTimers(): void {
    // One list for timeouts and intervals: Node clears either with either.
    for (const timer of this.timers.splice(0)) {
      clearTimeout(timer);
    }
  }

  private startError(error: NodeJS.ErrnoException): CommandResult {
    const errorMessage =
      error.code === "ENOENT"
        ? `command not found: ${JSON.stringify(this.args.argv[0])}`
        : error.message;
    return { ok: false, errorMessage };
  }

  private endResult(code: number | null, signal: NodeJS.Signals | null): CommandResult {
    if (this.stopReason !== undefined) {
      return { ok: false, errorMessage: this.stopReason };
    }
    if (code === 0) {
      return { ok: true };
    }
    const stderr = this.stderrTail.trim();
    const tail = stderr === "" ? "" : `\nstderr tail:\n${stderr}`;
    const by = signal === null ? "" : ` signal ${signal}`;
    return { ok: false, errorMessage: `command exited with code ${code}${by}${tail}` };
  }

  private timeoutMessage(): string {
    return (
      `wall clock limit exceeded (${this.args.limits.wallClock}ms; eval.limits.wallClockSec raises it). ` +
      `If the command waits for input it can never receive, this is the likely cause — ` +
      `it must run one-shot (e.g. agency agent -p) with a headless policy`
    );
  }
}
