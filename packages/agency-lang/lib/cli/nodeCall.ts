/**
 * Runs one node of a compiled program, in a child process of its own. The
 * script that starts it (lib/templates/cli/evaluate.mustache) only imports
 * the program and calls `runNodeCall` with parsed JSON, so nothing a test
 * file says is ever read as JavaScript.
 *
 * The program may be running on its own copy of `agency-lang`, so the
 * interrupt functions come from the program's exports. The one runtime file
 * imported here has no imports and no state.
 */
import { writeFileSync } from "fs";
import { bindNodeArgs, type NodeArgs } from "../runtime/nodeArgs.js";

export type InterruptHandler = {
  action: "approve" | "reject" | "resolve";
  value?: any;
  resolvedValue?: any;
  expectedMessage?: string;
};

/** What to run. It reaches the child as JSON. */
export type NodeCall = {
  nodeName: string;
  args: NodeArgs;
  /** Absent: an interrupt nobody handled is returned as the result. */
  interruptHandlers?: InterruptHandler[];
  /** Under `--agency-only`, a scripted approval is used up and rejects. */
  ignoreScriptedApprovals: boolean;
  resultsFile: string;
};

type NodeResult = { data: any };

/** How the call ended, as the child writes it to `resultsFile`. No file means
 *  the process stopped before it got here: JavaScript the program imports
 *  threw while loading, or something called `process.exit`. */
export type NodeCallEnding =
  /** `paused`: the node stopped at an interrupt that nobody answered. */
  | { ended: "returned" | "paused"; result: NodeResult }
  | { ended: "stopped"; by: StoppedBy; error: string };

/** What stopped the call:
 *  - `program`: the program threw.
 *  - `runner`: a check in this file failed. Its message can repeat text from
 *    the test file, so it must not count as an error of the program.
 *  - `budget`: the `--max-cost` or `--max-time` of the whole run ran out. */
export type StoppedBy = "program" | "runner" | "budget";

/** A check of the test runner's failed. */
class RunnerError extends Error {}

/** The exports of a compiled program that this file uses. */
export type CompiledProgram = {
  hasInterrupts: (data: unknown) => boolean;
  approve: (value?: unknown) => unknown;
  reject: (value?: unknown) => unknown;
  respondToInterrupts: (interrupts: unknown[], responses: unknown[]) => Promise<NodeResult>;
  [name: string]: unknown;
};

const PARAMS_EXPORT = /^__(.+)NodeParams$/;

const SCRIPTED_APPROVAL_REFUSED =
  "interrupt rejected: a scripted approval in a test file does not count under --agency-only. " +
  "Approve the effect with --approve or --policy.";

/** The parameter names the compiler exported for a node. Requiring them also
 *  means no other export of the program can be called by name. */
function paramsOf(program: CompiledProgram, nodeName: string): string[] {
  const params = program[`__${nodeName}NodeParams`];
  if (!Array.isArray(params) || typeof program[nodeName] !== "function") {
    const nodes = Object.keys(program).flatMap((name) => PARAMS_EXPORT.exec(name)?.[1] ?? []);
    throw new RunnerError(
      `There is no node "${nodeName}" in the compiled program. ` +
        (nodes.length > 0
          ? `Its nodes are: ${nodes.join(", ")}.`
          : "It lists no nodes. If an older Agency compiled it, compile it again."),
    );
  }
  return params;
}

function answerFor(
  program: CompiledProgram,
  handler: InterruptHandler,
  ignoreScriptedApprovals: boolean,
): unknown {
  const approves = handler.action === "approve" || handler.action === "resolve";
  if (approves && ignoreScriptedApprovals) {
    return program.reject(SCRIPTED_APPROVAL_REFUSED);
  }
  switch (handler.action) {
    case "approve":
      return program.approve(handler.value);
    case "resolve":
      return program.approve(handler.resolvedValue);
    case "reject":
      return program.reject(handler.value);
    default:
      throw new RunnerError(`Unknown interrupt action: ${handler.action}`);
  }
}

/** Answers each interrupt with the next handler until the node finishes.
 *  Every handler has to be used. */
async function answerInterrupts(
  program: CompiledProgram,
  first: NodeResult,
  handlers: InterruptHandler[],
  ignoreScriptedApprovals: boolean,
): Promise<NodeResult> {
  let result = first;
  let used = 0;
  while (program.hasInterrupts(result.data)) {
    const interrupts: { message: string }[] = result.data;
    const responses = interrupts.map((interrupt) => {
      const handler = handlers[used];
      used++;
      if (handler === undefined) {
        throw new RunnerError(
          `Unexpected interrupt #${used}: "${interrupt.message}". No handler provided.`,
        );
      }
      if (handler.expectedMessage !== undefined && interrupt.message !== handler.expectedMessage) {
        throw new RunnerError(
          `Interrupt #${used} message mismatch.\n` +
            `  Expected: "${handler.expectedMessage}"\n` +
            `  Actual: "${interrupt.message}"`,
        );
      }
      return answerFor(program, handler, ignoreScriptedApprovals);
    });
    result = await program.respondToInterrupts(interrupts, responses);
  }
  if (used < handlers.length) {
    throw new RunnerError(`Expected ${handlers.length} interrupts but only ${used} occurred.`);
  }
  return result;
}

async function callNode(program: CompiledProgram, call: NodeCall): Promise<NodeResult> {
  const bound = bindNodeArgs(call.nodeName, paramsOf(program, call.nodeName), call.args);
  if ("error" in bound) {
    throw new RunnerError(bound.error);
  }
  const node = program[call.nodeName] as (...args: unknown[]) => Promise<NodeResult>;
  // A compiled node takes its options, such as the run's policy, after its
  // own parameters. They are always given here, so that no argument can land
  // in their place.
  const result = await node(...bound.args, {});
  if (call.interruptHandlers === undefined) {
    return result;
  }
  return answerInterrupts(program, result, call.interruptHandlers, call.ignoreScriptedApprovals);
}

function stoppedBy(error: any): StoppedBy {
  if (error instanceof RunnerError) {
    return "runner";
  }
  // Only the run's own budget gets this far. A guard() in the program turns
  // its trip into a Failure. `instanceof` cannot be used, because the program
  // may have its own copy of the runtime.
  return error?.agencyCause?.kind === "guardTrip" ? "budget" : "program";
}

/** Calls the node, and writes how that ended to `call.resultsFile`. An error
 *  is thrown again. */
export async function recordNodeCall(program: CompiledProgram, call: NodeCall): Promise<void> {
  const write = (ending: NodeCallEnding) =>
    writeFileSync(call.resultsFile, JSON.stringify(ending, null, 2));
  const result = await callNode(program, call).catch((error) => {
    const message = error instanceof Error ? error.message : String(error);
    write({ ended: "stopped", by: stoppedBy(error), error: message });
    throw error;
  });
  write({ ended: program.hasInterrupts(result.data) ? "paused" : "returned", result });
}

/** What the generated script calls. The process exits with 1 on any error.
 *  Node prints an error of the program's with its stack. A failed check of
 *  this file's prints one line, because its stack only shows this file. */
export async function runNodeCall(program: CompiledProgram, call: NodeCall): Promise<void> {
  try {
    await recordNodeCall(program, call);
  } catch (error) {
    if (!(error instanceof RunnerError)) {
      throw error;
    }
    // Exit once the line is written. A program can leave timers behind that
    // would keep the process alive.
    process.stderr.write(`${error.message}\n`, () => process.exit(1));
  }
}
