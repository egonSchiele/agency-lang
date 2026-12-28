import { withoutCallerRun } from "@/config/config.js";
import { keepEnd, LOGGED_VALUE_MAX_BYTES } from "@/eval/valueCap.js";
import type { RunLimits } from "@/runtime/ipc.js";
import { StatelogClient } from "@/statelogClient.js";

import { runCommand, type CommandOutcome, type CommandResult } from "./spawnRunner.js";

/** What `agentStart` and `agentEnd` name as the entry node, since a command
 *  has none. */
const ENTRY_NODE = "command";

/** Says in the file itself that no agent wrote it, for a trace read away from
 *  its run directory. */
const HARNESS_STATELOG_TAG = "written-by-eval-harness";

/**
 * Run a command that is not an Agency program, and write the statelog it
 * cannot write: its input, its stdout as the output, its times, and how it
 * failed. Storage, grading, and labeling then work as they do for any run.
 * The log says nothing about LLM calls, tools, or cost, because the harness
 * cannot see them; `flags.agentStatelog: false` on the run row says so to
 * every reader. A command that never started leaves no statelog, so no
 * grader scores a workdir that no agent touched. Never throws.
 */
export async function runCommandWithoutStatelog(args: {
  argv: string[];
  input?: string | Record<string, any>;
  cwd: string;
  statelogPath: string;
  traceId: string;
  pipeOutput: boolean;
  limits: RunLimits;
}): Promise<CommandResult> {
  const statelog = new StatelogClient({
    host: "",
    apiKey: "",
    projectId: "",
    traceId: args.traceId,
    debugMode: false,
    observability: true,
    logFile: args.statelogPath,
    metadata: { tags: [HARNESS_STATELOG_TAG] },
  });
  const stdout = new OutputEnd(LOGGED_VALUE_MAX_BYTES);
  const start: { atMs?: number; logged?: Promise<void> } = {};
  const outcome = await runCommand({
    argv: args.argv,
    cwd: args.cwd,
    // The agent may itself start an Agency program, which must not write into
    // this run's trace.
    env: withoutCallerRun(process.env),
    pipeOutput: args.pipeOutput,
    limits: args.limits,
    onStarted: () => {
      start.atMs = Date.now();
      start.logged = statelog.agentStart({ entryNode: ENTRY_NODE, input: args.input });
    },
    onStdout: (chunk) => stdout.add(chunk),
  });
  if (start.atMs === undefined) {
    return outcome.result;
  }
  await start.logged;
  await logEnd(statelog, outcome, stdout.text(), Date.now() - start.atMs);
  return outcome.result;
}

async function logEnd(
  statelog: StatelogClient,
  outcome: CommandOutcome,
  output: string,
  timeTaken: number,
): Promise<void> {
  const { result, stderrTail } = outcome;
  if (stderrTail !== "") {
    await statelog.debug("end of the command's stderr", { stderr: stderrTail });
  }
  if (output !== "") {
    await statelog.evalOutputRecorded({ value: output, threadId: null });
  }
  if (!result.ok) {
    await statelog.error({ errorType: "runtimeError", message: result.errorMessage });
  }
  await statelog.agentEnd({ entryNode: ENTRY_NODE, timeTaken });
}

/** The end of a stream of any length, kept in bounded memory. The final
 *  answer usually comes last, so the start is what goes. */
class OutputEnd {
  private chunks: Buffer[] = [];
  private bytes = 0;
  private dropped = 0;

  constructor(private readonly maxBytes: number) {}

  add(chunk: Buffer): void {
    this.chunks.push(chunk);
    this.bytes += chunk.length;
    // A text has at least as many bytes of JSON as of UTF-8, so nothing past
    // `maxBytes` could be kept.
    while (this.bytes - this.chunks[0].length >= this.maxBytes) {
      this.bytes -= this.chunks[0].length;
      this.dropped += this.chunks[0].length;
      this.chunks.shift();
    }
  }

  /** Without trailing newlines, as `$(...)` in a shell reads a command. */
  text(): string {
    // Decoded as one piece, so a character split across chunks stays whole.
    const text = Buffer.concat(this.chunks)
      .toString("utf8")
      .replace(/[\r\n]+$/, "");
    return keepEnd(text, this.maxBytes, this.dropped);
  }
}
