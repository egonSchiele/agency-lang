/**
 * Runs one node of a compiled program, in a child process of its own. The
 * script that starts it (lib/templates/cli/evaluate.mustache) only imports
 * the program and calls `runNodeCall` with parsed JSON, so nothing a test
 * file says is ever read as JavaScript.
 *
 * This file imports nothing from the runtime. The program may be running on
 * its own copy of `agency-lang`, so the interrupt functions come from the
 * program's exports.
 */
import { writeFileSync } from "fs";

/** A node's arguments: by parameter name, or a list in parameter order. */
export type NodeArgs = Record<string, unknown> | unknown[];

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
  "A scripted approval in a test file does not count under --agency-only. " +
  "Approve the effect with --approve or --policy.";

/** One value per parameter, in order. A parameter the call leaves out is
 *  `undefined`, which is what makes its default apply. Throws on a value
 *  that no parameter takes. */
export function bindNodeArgs(nodeName: string, params: string[], args: NodeArgs): unknown[] {
  if (Array.isArray(args)) {
    if (args.length > params.length) {
      throw new Error(
        `Node "${nodeName}" takes ${params.length} argument(s), but the call passes ${args.length}.`,
      );
    }
    return params.map((_param, position) => args[position]);
  }
  for (const name of Object.keys(args)) {
    if (!params.includes(name)) {
      const known =
        params.length === 0 ? "It takes none" : `Its parameters are: ${params.join(", ")}`;
      throw new Error(`Node "${nodeName}" has no parameter "${name}". ${known}.`);
    }
  }
  return params.map((param) => (Object.hasOwn(args, param) ? args[param] : undefined));
}

/** The parameter names the compiler exported for a node. Requiring them also
 *  means no other export of the program can be called by name. */
function paramsOf(program: CompiledProgram, nodeName: string): string[] {
  const params = program[`__${nodeName}NodeParams`];
  if (!Array.isArray(params) || typeof program[nodeName] !== "function") {
    const nodes = Object.keys(program).flatMap((name) => PARAMS_EXPORT.exec(name)?.[1] ?? []);
    throw new Error(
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
      throw new Error(`Unknown interrupt action: ${handler.action}`);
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
        throw new Error(
          `Unexpected interrupt #${used}: "${interrupt.message}". No handler provided.`,
        );
      }
      if (handler.expectedMessage !== undefined && interrupt.message !== handler.expectedMessage) {
        throw new Error(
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
    throw new Error(`Expected ${handlers.length} interrupts but only ${used} occurred.`);
  }
  return result;
}

/** Calls the node and writes its result to `call.resultsFile`. */
export async function runNodeCall(program: CompiledProgram, call: NodeCall): Promise<void> {
  const args = bindNodeArgs(call.nodeName, paramsOf(program, call.nodeName), call.args);
  const node = program[call.nodeName] as (...args: unknown[]) => Promise<NodeResult>;
  // A compiled node takes its options, such as the run's policy, after its
  // own parameters. They are always given here, so that no argument can land
  // in their place.
  let result = await node(...args, {});
  if (call.interruptHandlers !== undefined) {
    result = await answerInterrupts(
      program,
      result,
      call.interruptHandlers,
      call.ignoreScriptedApprovals,
    );
  }
  writeFileSync(call.resultsFile, JSON.stringify(result, null, 2));
}
