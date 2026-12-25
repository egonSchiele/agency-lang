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

/** The longest call id or request id this side takes. The other agent
 *  picks the ids, and each one is kept in the call's checkpoints and sent
 *  back in the answers. A real one is a nanoid, 21 characters. */
export const CALLER_TOOL_ID_MAX_CHARS = 128;

/** What is wrong with the round a reply asks for, or null. `call` is the
 *  call's id from its first asking reply, and `seen` the ids of the
 *  requests earlier rounds asked for. */
export function callerToolRoundProblem(round: {
  call: string;
  seen: string[];
  step: Pick<CallerToolStep, "call" | "requests">;
}): string | null {
  const { call, seen, step } = round;
  // The call's id goes in the checkpoints and in every answer too, so it
  // has the same limit. `call` is the first reply's, so on the first
  // round it is this one.
  if (call.length > CALLER_TOOL_ID_MAX_CHARS || step.call.length > CALLER_TOOL_ID_MAX_CHARS) {
    return `named the call with an id longer than ${CALLER_TOOL_ID_MAX_CHARS} characters`;
  }
  if (step.call !== call) {
    return "named one call with two ids";
  }
  const ids = step.requests.map((request) => request.id);
  if (ids.some((id) => id.length > CALLER_TOOL_ID_MAX_CHARS)) {
    return `asked for a caller tool under an id longer than ${CALLER_TOOL_ID_MAX_CHARS} characters`;
  }
  if (ids.some((id) => seen.includes(id))) {
    return "asked again under a request id it already used";
  }
  if (seen.length + ids.length > CALLER_TOOL_CALL_MAX) {
    return `asked for more than ${CALLER_TOOL_CALL_MAX} caller tools in one call`;
  }
  return null;
}

/** Checks the round a reply asks for before any of it runs, and returns
 *  the ids of every request the call has asked for, this round's
 *  included. Throws the reason when the round cannot run: then none of
 *  it does, and the other agent's paused run is left to be displaced.
 *
 *  The ids are the other agent's, and a lent function must run once for
 *  each request. So an id one call has used is never taken again, and
 *  neither is a second id for the call. The list is kept by the Agency
 *  loop and not on the held connection, because two calls can run at
 *  once and each has its own ids. */
export function _checkCallerToolRound(
  connectionId: string,
  call: string,
  seen: string[],
  step: CallerToolStep,
): string[] {
  const problem = callerToolRoundProblem({ call, seen, step });
  if (problem !== null) {
    const { address } = heldOrThrow(currentRun(), connectionId);
    throw new Error(`The agent at \`${address}\` ${problem}.`);
  }
  return [...seen, ...step.requests.map((request) => request.id)];
}

type CallerToolAnswer = { id: string; result: CallerToolResult };

const TOO_LARGE = "The tool returned a value that is too large to send.";
const FAILURE_TOO_LARGE = "The tool failed with a message that is too large to send.";

/** The bytes `value` takes in a request: its JSON, as UTF-8. */
const sizeOf = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;

/** The shorter answer that takes the place of one too large to send. A
 *  rejection's message is already one fixed sentence. */
function shortened(answer: CallerToolAnswer): CallerToolAnswer {
  const { id, result } = answer;
  if (result.ok) {
    return _callerToolRefused(id, TOO_LARGE);
  }
  return result.rejected ? answer : _callerToolRefused(id, FAILURE_TOO_LARGE);
}

type AnswersBody = { call: string; answers: CallerToolAnswer[] };

/**
 * One round's answers as the body to post, small enough to send, or the
 * reason it cannot be. All of a round's answers go in one request, and
 * the other agent's listener closes the connection on a request that is
 * too large, which reads here as an agent that cannot be reached.
 *
 * The size counted is the whole body's: the wrapper, the ids, and every
 * answer, failures included, as UTF-8. While it is over the limit, the
 * answer whose shorter form saves the most bytes is replaced with a
 * failure the other agent's code can read. Every id and `rejected` flag
 * is kept. A body that fits is sent as it is.
 */
export function answersThatFit(
  call: string,
  answers: CallerToolAnswer[],
  maxBytes: number,
): { body: AnswersBody } | { problem: string } {
  const fitted = [...answers];
  const sizes = fitted.map((answer) => sizeOf(answer));
  // The wrapper, and a comma between two answers.
  const outer = sizeOf({ call, answers: [] }) + Math.max(fitted.length - 1, 0);
  let total = outer + sizes.reduce((sum, size) => sum + size, 0);
  while (total > maxBytes) {
    const savings = fitted.map((answer, index) => sizes[index] - sizeOf(shortened(answer)));
    const best = savings.indexOf(Math.max(...savings));
    if (best === -1 || savings[best] <= 0) {
      break;
    }
    fitted[best] = shortened(fitted[best]);
    total -= savings[best];
    sizes[best] -= savings[best];
  }
  const body = { call, answers: fitted };
  if (sizeOf(body) > maxBytes) {
    return { problem: "even with every answer cut to one sentence" };
  }
  return { body };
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
  const fitted = answersThatFit(call, answers, CALLER_TOOL_ANSWERS_MAX_BYTES);
  if ("problem" in fitted) {
    // The functions have run, so this says the answers were lost, and
    // not that the call can be made again.
    throw new Error(
      `The caller tools ran, but their answers to the agent at \`${held.address}\` are ` +
        `too large to send, ${fitted.problem}.`,
    );
  }
  return stepFrom(await answerCallerTools(depsOf(run), held, fitted.body));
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
    // The name is the other agent's text, sent back in the answer.
    const named =
      request.tool.length > CALLER_TOOL_ID_MAX_CHARS ? "by that name" : `named ${request.tool}`;
    throw new Error(`This program lends no tool ${named}.`);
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

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A copy of `value` with its keys in order, each kept key's value
 *  passed through `each`. Built with `Object.fromEntries`, so a key named
 *  `__proto__` is a property of the copy like any other: assigned to
 *  `{}`, it would set the copy's prototype and be lost. */
function sortedCopy(
  value: Record<string, unknown>,
  each: (key: string, child: unknown) => unknown,
  keep: (key: string, child: unknown) => boolean = () => true,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .filter((key) => keep(key, value[key]))
      .map((key) => [key, each(key, value[key])]),
  );
}

/** Data inside a schema, such as a `const` or an `enum`, with the keys of
 *  every object in one order. Nothing is dropped, and lists keep their
 *  order. */
function sortedData(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortedData);
  }
  if (!isRecord(value)) {
    return value;
  }
  return sortedCopy(value, (_key, child) => sortedData(child));
}

/** The keywords whose values hold schemas, by how they hold them. Any
 *  other keyword's value is data. A keyword missing here keeps its
 *  descriptions, which can only make two equal shapes differ. */
const SCHEMA_DICTIONARIES = [
  "properties",
  "patternProperties",
  "$defs",
  "definitions",
  "dependentSchemas",
];
const SCHEMA_LISTS = ["anyOf", "oneOf", "allOf", "prefixItems"];
const SCHEMA_SINGLES = [
  "items",
  "additionalProperties",
  "additionalItems",
  "not",
  "if",
  "then",
  "else",
  "contains",
  "propertyNames",
  "unevaluatedProperties",
  "unevaluatedItems",
];

/** What a schema keeps of one keyword's value. */
function comparableKeyword(key: string, value: unknown): unknown {
  if (key === "required" && Array.isArray(value)) {
    return [...value].sort();
  }
  if (SCHEMA_DICTIONARIES.includes(key) && isRecord(value)) {
    // The keys are the names of properties, which are kept whatever
    // they are, even `title` or `description`.
    return sortedCopy(value, (_name, child) => comparable(child));
  }
  if ((SCHEMA_LISTS.includes(key) || key === "items") && Array.isArray(value)) {
    return value.map(comparable);
  }
  if (SCHEMA_SINGLES.includes(key)) {
    return comparable(value);
  }
  return sortedData(value);
}

/** A JSON Schema with what does not change its meaning here taken out:
 *  the words written for a reader, the dialect line, and the order of
 *  keys and of `required`. Two schemas that describe one shape then print
 *  as one text. Only a schema's own keywords are taken out: a property
 *  named `title` and the data in a `const` are kept.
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
  if (!isRecord(schema)) {
    // `true` and `false` are schemas too.
    return sortedData(schema);
  }
  return sortedCopy(schema, comparableKeyword, keptKeyword);
}

/** Whether a schema keyword changes the shape it describes. */
function keptKeyword(key: string, value: unknown): boolean {
  if (key === "$schema" || key === "description" || key === "title" || key === "default") {
    return false;
  }
  return !(key === "additionalProperties" && typeof value === "boolean");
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
