// The TypeScript side of caller tools in std::connect: the functions a
// program lends an agent it calls, and the callable the serving program
// gets for one. The loop that runs a lent function, and the proxy that
// asks for one, are Agency code in stdlib/connect.agency. See "Caller
// tools" in docs/dev/hosting/agent-connections.md.
import { z } from "zod";
import { AgencyFunction } from "../runtime/agencyFunction.js";
import { currentRun, type Run } from "../runtime/asyncContext.js";
import { createTool, toolNameProblem } from "../runtime/createdTool.js";
import {
  answerCallerTools,
  startCall,
  type AgentClientDeps,
  type CallStep,
} from "../runtime/connections/agentClient.js";
import { checkedArgs } from "../runtime/connections/checkedArgs.js";
import type { HeldConnection } from "../runtime/connections/heldConnections.js";
import {
  CALLER_TOOLS_MAX,
  CALLER_TOOL_ANSWERS_MAX_BYTES,
  CALLER_TOOL_CALL_MAX,
  CALLER_TOOL_EFFECT,
  CHAT_TOOL_NAME,
  callerToolResultSchema,
  callerToolSchema,
  type CallerToolRequest,
  type CallerToolResult,
  type WireCallerTool,
} from "../runtime/connections/messages.js";
import { fromWireTool } from "../runtime/connections/wireTool.js";
import { failure, isSuccess, success, type ResultValue } from "../runtime/result.js";
import { returnSchemaOf } from "../runtime/returnSchemaOf.js";
import { describedTool } from "./describedTool.js";

function depsOf(run: Run): AgentClientDeps {
  return {
    fetch: (input, init) => run.ctx.host.network.fetch(input, init),
    signal: run.ctx.getAbortSignal(run.stack),
  };
}

function heldBy(run: Run, connectionId: string): HeldConnection | null {
  return run.ctx.heldConnections.find((each) => each.id === connectionId) ?? null;
}

// ── The calling side ──

/** The functions `connect` was given as `callerTools`, checked. Throws
 *  the one-sentence reason when the list cannot be lent. Every entry must
 *  be a function this runtime built: a value made from data, such as a
 *  model's argument, is never one. */
export function lentFunctions(given: unknown, maxNameLength: number): AgencyFunction[] {
  if (!Array.isArray(given)) {
    throw new Error("callerTools must be a list of functions.");
  }
  if (given.length > CALLER_TOOLS_MAX) {
    throw new Error(`A program lends at most ${CALLER_TOOLS_MAX} caller tools.`);
  }
  const tools: AgencyFunction[] = [];
  for (const [index, entry] of given.entries()) {
    if (!AgencyFunction.isBranded(entry)) {
      throw new Error(`Entry ${index} of callerTools is not a function.`);
    }
    const problem = toolNameProblem(entry.name, maxNameLength);
    if (problem !== null) {
      throw new Error(`${problem}.`);
    }
    if (entry.name === CHAT_TOOL_NAME) {
      throw new Error(`A caller tool cannot be named ${CHAT_TOOL_NAME}.`);
    }
    if (tools.some((tool) => tool.name === entry.name)) {
      throw new Error(`Two caller tools are named ${entry.name}.`);
    }
    tools.push(entry);
  }
  return tools;
}

/** What the other agent is told about each lent function: its
 *  description, and the schema of what it returns when that is known.
 *  Bound arguments are in neither. */
export function describedCallerTools(tools: AgencyFunction[]): WireCallerTool[] {
  return tools.map((tool) => {
    let described: WireCallerTool;
    try {
      described = { ...describedTool(tool), returns: returnSchemaOf(tool) };
    } catch (error) {
      throw new Error(`The caller tool ${tool.name} cannot be described: ${String(error)}`);
    }
    if (!callerToolSchema.safeParse(described).success) {
      throw new Error(`The description of the caller tool ${tool.name} is too long to send.`);
    }
    return described;
  });
}

/** Whether this run lends tools on the connection. `_callAgentTool`
 *  takes the path it took before caller tools when it does not. */
export function _lendsCallerTools(connectionId: string): boolean {
  return (heldBy(currentRun(), connectionId)?.callerTools ?? []).length > 0;
}

/** How a call stands after one reply, as `_callAgentTool` reads it.
 *  Built here and never read from the other agent's value, so a tool
 *  whose own value looks like a request is still only a value. */
export type CallerToolStep = {
  done: boolean;
  value: unknown;
  call: string;
  requests: CallerToolRequest[];
};

function stepFrom(step: CallStep | { success: false; error: string }): CallerToolStep {
  if (!step.success) {
    throw new Error(step.error);
  }
  return step.done
    ? { done: true, value: step.value, call: "", requests: [] }
    : { done: false, value: null, call: step.call, requests: step.requests };
}

function heldOrThrow(run: Run, connectionId: string): HeldConnection {
  const held = heldBy(run, connectionId);
  if (held === null) {
    throw new Error("This run is not connected to that agent.");
  }
  return held;
}

/** Sends one call over a connection this run lends tools on. Throws the
 *  one-sentence reason when the call fails. */
export async function _startCallerToolCall(
  connectionId: string,
  toolName: string,
  args: Record<string, unknown>,
): Promise<CallerToolStep> {
  const run = currentRun();
  const held = heldOrThrow(run, connectionId);
  return stepFrom(await startCall(depsOf(run), held, toolName, args));
}

/** Throws when a call has asked for more caller tools than one call may.
 *  `asked` counts the round about to run, so that round runs nothing.
 *  The other agent's paused run is left to be displaced. */
export function _checkCallerToolCount(connectionId: string, asked: number): true {
  if (asked > CALLER_TOOL_CALL_MAX) {
    const { address } = heldOrThrow(currentRun(), connectionId);
    throw new Error(
      `The agent at \`${address}\` asked for more than ${CALLER_TOOL_CALL_MAX} caller tools in one call.`,
    );
  }
  return true;
}

type CallerToolAnswer = { id: string; result: CallerToolResult };

const TOO_LARGE = "The tool returned a value that is too large to send.";

const sizeOf = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;

/** The answers of one round, small enough to post. All of a round's
 *  answers go in one request, and the other agent's listener closes the
 *  connection on a request that is too large, which reads here as an
 *  agent that cannot be reached. So while the answers are over the limit,
 *  the largest value is replaced with a failure the other agent's code
 *  can read. */
export function answersThatFit(answers: CallerToolAnswer[], maxBytes: number): CallerToolAnswer[] {
  const fitted = [...answers];
  const sizes = fitted.map((answer) => sizeOf(answer));
  const total = () => sizes.reduce((sum, size) => sum + size, 0);
  while (total() > maxBytes) {
    const largest = sizes.indexOf(Math.max(...sizes));
    if (!fitted[largest].result.ok) {
      // Only failures are left, and each is one sentence.
      break;
    }
    fitted[largest] = _callerToolRefused(fitted[largest].id, TOO_LARGE);
    sizes[largest] = sizeOf(fitted[largest]);
  }
  return fitted;
}

/** Posts the results of the tools a reply asked for, and returns how the
 *  call stands after the next reply. */
export async function _answerCallerTools(
  connectionId: string,
  call: string,
  answers: CallerToolAnswer[],
): Promise<CallerToolStep> {
  const run = currentRun();
  const held = heldOrThrow(run, connectionId);
  const body = { call, answers: answersThatFit(answers, CALLER_TOOL_ANSWERS_MAX_BYTES) };
  return stepFrom(await answerCallerTools(depsOf(run), held, body));
}

/** The lent function a request names, and the request's arguments under
 *  each parameter's own name. Throws what is wrong with the request, and
 *  the function then does not run. The other agent wrote the request, so
 *  it is checked against the function itself, whatever was described. */
export function _callerToolFor(
  connectionId: string,
  request: CallerToolRequest,
): { tool: AgencyFunction; args: Record<string, unknown> } {
  const held = heldOrThrow(currentRun(), connectionId);
  // Only a function this runtime built or rebuilt is run: the list comes
  // back from a checkpoint, which a person can edit.
  const tool = (held.callerTools ?? []).find(
    (each) => AgencyFunction.isBranded(each) && each.name === request.tool,
  );
  if (tool === undefined) {
    throw new Error(`This program lends no tool named ${request.tool}.`);
  }
  const checked = checkedArgs(tool, request.args ?? {});
  if ("problem" in checked) {
    throw new Error(`Not valid arguments for ${tool.name}: ${checked.problem}`);
  }
  return { tool, args: checked.args };
}

/** `value` as JSON can carry it, or undefined when it cannot. A function
 *  that returns nothing sends null. */
function asJson(value: unknown): { value: unknown } | undefined {
  if (value === undefined) {
    return { value: null };
  }
  try {
    const text = JSON.stringify(value);
    return text === undefined ? undefined : { value: JSON.parse(text) };
  } catch {
    // A value with a cycle, or one JSON has no form for.
    return undefined;
  }
}

const NOT_APPROVED = "The call was not approved.";

/** The answer to a request whose function did not return a value: it was
 *  not run, it failed, or an interrupt it raised was rejected. */
export function _callerToolRefused(
  id: string,
  reason: string,
  rejected: boolean = false,
): { id: string; result: CallerToolResult } {
  // A rejection's own message can name what was rejected, so the other
  // agent is sent one fixed sentence.
  return { id, result: { ok: false, error: rejected ? NOT_APPROVED : reason, rejected } };
}

/** The answer to one request whose function returned a value. A plain
 *  value and a success are one success. A failure never gets here:
 *  `runCallerTool` answers it with `_callerToolRefused`. */
export function _callerToolAnswer(
  id: string,
  outcome: unknown,
): { id: string; result: CallerToolResult } {
  const sent = asJson(isSuccess(outcome) ? outcome.value : outcome);
  if (sent === undefined) {
    return _callerToolRefused(id, "The tool returned a value that cannot be sent.");
  }
  return { id, result: { ok: true, value: sent.value } };
}

// ── The serving side ──

/** A JSON Schema with what does not change its meaning here taken out:
 *  the words written for a reader, the dialect line, and the order of
 *  keys and of `required`. Two schemas that describe one shape then print
 *  as one text.
 *
 *  A yes-or-no `additionalProperties` is taken out too. A function's
 *  schema says `false`, because a function refuses an argument it does
 *  not take, and the schema of a type says nothing. Code written for the
 *  type sends only the type's own keys, so the two fit.
 *
 *  `default` is taken out as well. The schema of a type writes
 *  `"default": null` on an optional property, and a function's schema
 *  writes no default for an optional argument, so with it no type could
 *  match a function that has one. */
function comparable(schema: unknown): unknown {
  if (Array.isArray(schema)) {
    return schema.map(comparable);
  }
  if (typeof schema !== "object" || schema === null) {
    return schema;
  }
  const source = schema as Record<string, unknown>;
  const kept: Record<string, unknown> = {};
  for (const key of Object.keys(source).sort()) {
    if (key === "$schema" || key === "description" || key === "title" || key === "default") {
      continue;
    }
    const value = source[key];
    if (key === "additionalProperties" && typeof value === "boolean") {
      continue;
    }
    kept[key] = key === "required" && Array.isArray(value) ? [...value].sort() : comparable(value);
  }
  return kept;
}

/** Whether two JSON Schemas describe one shape. This is an exact match
 *  after `comparable`, and not subtyping: a tool with one more optional
 *  parameter than the program expects does not match. */
export function sameSchema(first: unknown, second: unknown): boolean {
  return JSON.stringify(comparable(first)) === JSON.stringify(comparable(second));
}

type SchemaValue = { toJSONSchema: (io?: "input" | "output") => unknown };

function isSchemaValue(value: unknown): value is SchemaValue {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as SchemaValue).toJSONSchema === "function"
  );
}

/**
 * Builds the callable for one tool the caller lends. `callCallerTool` is
 * `_callCallerTool` from std::connect, which becomes the callable's body
 * with the tool's name bound. Throws the one-sentence reason when the
 * caller lends no such tool, or lends one of another shape.
 *
 * `caller` is a value in the program, which can copy or change it. That
 * is harmless: the callable only asks, and the serving side sends a
 * request only for a tool the connection itself registered.
 */
export function _callerTool(
  caller: { tools?: unknown },
  name: string,
  expected: { args: unknown; returns: unknown },
  callCallerTool: AgencyFunction,
): AgencyFunction {
  const lent = Array.isArray(caller?.tools) ? caller.tools : [];
  const found = lent.find((each) => (each as { name?: unknown } | null)?.name === name);
  const parsed = callerToolSchema.safeParse(found);
  if (found === undefined || !parsed.success) {
    throw new Error(`The caller lends no tool named ${name}.`);
  }
  const { returns, ...described } = parsed.data;
  const checked = expected.args !== null || expected.returns !== null;
  if (checked && (!isSchemaValue(expected.args) || !isSchemaValue(expected.returns))) {
    throw new Error("callerTool takes both schemas or neither.");
  }
  let expectedReturns: unknown = null;
  if (isSchemaValue(expected.args) && isSchemaValue(expected.returns)) {
    expectedReturns = expected.returns.toJSONSchema();
    if (!sameSchema(expected.args.toJSONSchema("input"), described.inputSchema)) {
      throw new Error(
        `The caller's tool ${name} does not take the arguments this program expects.`,
      );
    }
    if (returns === null || !sameSchema(expectedReturns, returns)) {
      throw new Error(`The caller's tool ${name} does not return what this program expects.`);
    }
  }
  try {
    return createTool(
      fromWireTool(described),
      callCallerTool.partial({ toolName: name, returns: expectedReturns }),
    );
  } catch {
    // The caller wrote the schema, and the tool builder refuses some.
    throw new Error(`The caller described its tool ${name} in a way this version cannot read.`);
  }
}

/** What the proxy returns for the answer its `raise` was given. The
 *  answer is the caller's result when the serving side resumed the run
 *  with one. Anything else means a handler or the policy approved the
 *  raise, so the caller was never asked: the failure names the rule that
 *  sends the raise on. */
export function _callerToolResult(
  toolName: string,
  returns: unknown,
  answer: unknown,
): ResultValue {
  const parsed = callerToolResultSchema.safeParse(answer);
  if (!parsed.success) {
    return failure(
      `The caller was not asked to run ${toolName}: this agent's policy or a handler approved ` +
        `${CALLER_TOOL_EFFECT}. Add { "${CALLER_TOOL_EFFECT}": [{ "action": "propagate" }] } to the policy.`,
    );
  }
  const result = parsed.data;
  if (!result.ok) {
    return failure(result.error, null, { rejected: result.rejected });
  }
  if (returns !== null && returns !== undefined) {
    let fits: boolean;
    try {
      const schema = z.fromJSONSchema(returns as Parameters<typeof z.fromJSONSchema>[0]);
      fits = schema.safeParse(result.value).success;
    } catch {
      // A schema this version cannot read checks nothing.
      fits = false;
    }
    if (!fits) {
      return failure(`The caller's tool ${toolName} returned a value of another shape.`);
    }
  }
  return success(result.value);
}
