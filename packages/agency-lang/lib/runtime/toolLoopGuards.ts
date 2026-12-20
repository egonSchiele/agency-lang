/**
 * The refusal gate in runPrompt's tool loop: the checks that can refuse
 * a tool call before it runs, and the text each refusal sends the model.
 * See docs/dev/agents/tool-loop-guards.md.
 */
import { DEFAULT_TOOL_RESULT_CHARS } from "./toolInvocation.js";
import { sha256Text } from "../utils/hash.js";
import type * as smoltalk from "smoltalk";
import type { StatelogErrorType } from "../statelog/wireTypes.js";
import type { AgencyFunction, FuncParam } from "./agencyFunction.js";
import { tooManyHandoffsMessage } from "./handoff.js";
import { FINAL_REPLY_RETRIES } from "./llmRetry.js";

/** A call is refused once the same tool, with the same arguments, has
 *  returned the same result this many times in a row, with no other call in
 *  between. That is the loop signature: nothing changed, yet the model asks
 *  again (a writer once made 45 identical, successful typecheck calls). The
 *  refusal also restarts the count, so the call is interrupted every N
 *  repeats rather than banned: a status poll that really is waiting on the
 *  world gets to run again after the model says so. `0` disables. */
export const DEFAULT_MAX_REPEATED_TOOL_CALLS = 3;

/** The name of an optional string argument whose value is the model's own
 *  tool-call markup, or null. Claude sometimes emits the closing tag of its
 *  call syntax where an optional string it meant to leave empty belongs,
 *  and the next parameter's text leaks in:
 *  `stdin: "</antml name=\"stdin\">\n<parameter name=\"allowedExecutables\">[]"`.
 *  Running that call wastes a round at best (`grep` rejects the regex
 *  flags) and at worst executes with garbage. Deliberately narrow: only a
 *  parameter with a default, and only a value that IS the closing tag
 *  (named for this argument, or followed by leaked parameter markup). A
 *  required parameter, or a string that merely contains such text, is data
 *  a transcript or XML tool may legitimately be given. */
export function markupArgument(
  args: Record<string, unknown>,
  params: readonly FuncParam[],
): string | null {
  for (const param of params) {
    if (!param.hasDefault) continue;
    const value = args[param.name];
    if (typeof value !== "string") continue;
    const tag = /^<\/antml[^>]*>/.exec(value);
    if (tag === null) continue;
    const rest = value.slice(tag[0].length);
    if (tag[0].includes(param.name) || rest.trimStart().startsWith("<parameter")) {
      return param.name;
    }
  }
  return null;
}

export function markupArgumentMessage(toolName: string, argument: string): string {
  return (
    `Error: the \`${argument}\` argument contains tool-call markup (\`</antml...\`), which ` +
    `means it was meant to be empty. This call was not run. Call ${toolName} again and ` +
    `leave \`${argument}\` out.`
  );
}

/** Why a call's arguments cannot be trusted:
 *  - `cutOff`: the output limit cut the reply off while it wrote them.
 *  - `unreadable`: the text was not a JSON object, for any other reason. */
export type ArgumentFault = "cutOff" | "unreadable";

/** The reply a tool call came in. */
export type CallingReply = {
  stopReason: string | null;
  toolCalls: smoltalk.ToolCallJSON[];
};

/** What is wrong with a call's arguments, or null when they all arrived.
 *
 *  smoltalk sets `invalidArguments` when a provider sent text that is not a
 *  JSON object. Anthropic, without streaming, sends an object instead, and
 *  leaves out the parameter it was writing. So the last call of a reply the
 *  output limit cut off is also at fault when it leaves out a parameter.
 *  Being last is not enough: Gemini drops the unfinished call and keeps the
 *  whole ones before it. */
export function argumentFault(
  toolCall: smoltalk.ToolCallJSON,
  handler: AgencyFunction | null,
  reply: CallingReply,
): ArgumentFault | null {
  const replyCutOff = reply.stopReason === "length";
  if (toolCall.invalidArguments !== undefined) {
    return replyCutOff ? "cutOff" : "unreadable";
  }
  const isLastCall = reply.toolCalls.at(-1) === toolCall;
  if (replyCutOff && isLastCall && leavesOutParameter(toolCall, handler)) {
    return "cutOff";
  }
  return null;
}

/** Whether a call leaves out a parameter the tool's schema offers. The
 *  schema has no bound parameters. A parameter the model set to `null`
 *  counts as written. */
function leavesOutParameter(
  toolCall: smoltalk.ToolCallJSON,
  handler: AgencyFunction | null,
): boolean {
  const schema = handler?.toolDefinition?.schema as { shape?: Record<string, unknown> } | undefined;
  if (!handler || !schema?.shape) {
    return false;
  }
  const { args } = handler.canonicalizeNamedArgs(toolCall.arguments ?? {});
  return Object.keys(schema.shape).some((name) => !(name in args));
}

/** What the model reads for each fault. */
const FAULT_MESSAGES: Record<ArgumentFault, (toolName: string) => string> = {
  cutOff: (toolName) =>
    `Error: the reply reached the output limit while writing the arguments for ${toolName}, so ` +
    `they are incomplete. This call was not run. Call ${toolName} again with shorter arguments, ` +
    `or split the work into smaller calls.`,
  unreadable: (toolName) =>
    `Error: the arguments for ${toolName} were not a JSON object, so they could not be read. ` +
    `This call was not run. Call ${toolName} again with complete arguments.`,
};

/** JSON with object keys sorted at every level, so two calls that pass the
 *  same arguments in a different order get the same key. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/** Arguments and results are kept as digests, never as text: a tool may
 *  take a whole source file or return megabytes, and the streak lives on
 *  the serialized frame. Hashing is linear in the size, which the loop
 *  already pays to stringify the result for the model. */
function digest(text: string): string {
  return sha256Text(text);
}

/** The key is stored on the checkpoint, and checkpoints are kept as JSON
 *  in places that reject U+0000 (Postgres jsonb, for one), so the two parts
 *  are joined with a colon. A namespaced tool name has colons of its own,
 *  but the digest is always 64 hex characters, so two different calls can
 *  never produce the same key. */
export function repeatKey(toolName: string, args: Record<string, unknown>): string {
  return `${toolName}:${digest(canonicalJson(args))}`;
}

/** The current run of identical calls: one record, because only calls in a
 *  row count. Any other call, a different result, or a refusal resets it. */
export type RepeatStreak = { key: string; result: string; count: number };

export function freshRepeatStreak(): RepeatStreak {
  return { key: "", result: "", count: 0 };
}

/** Record one completed call (`result` is the stringified tool result) and
 *  return how many times in a row this exact call has now produced it. */
export function noteRepeat(streak: RepeatStreak, key: string, result: string): number {
  const resultDigest = digest(result);
  if (streak.key === key && streak.result === resultDigest) {
    streak.count += 1;
  } else {
    streak.key = key;
    streak.result = resultDigest;
    streak.count = 1;
  }
  return streak.count;
}

/** How many identical runs in a row precede a call with this key. */
export function repeatsBefore(streak: RepeatStreak, key: string): number {
  return streak.key === key ? streak.count : 0;
}

/** Whether the next call with this key is one repeat too many. */
export function isRepeatedTooOften(
  state: Pick<GateState, "repeatStreak" | "maxRepeatedToolCalls">,
  key: string,
): boolean {
  return (
    state.maxRepeatedToolCalls > 0 &&
    repeatsBefore(state.repeatStreak, key) >= state.maxRepeatedToolCalls
  );
}

export function resetRepeat(streak: RepeatStreak): void {
  Object.assign(streak, freshRepeatStreak());
}

export function repeatedCallMessage(toolName: string, count: number): string {
  return (
    `Error: this is call ${count + 1} to ${toolName} with exactly these arguments, and ` +
    `the previous ${count} all returned the same result. It was not run. Say what you ` +
    `expected to change, then either call it with different arguments or continue without it.`
  );
}

/** The refusal-gate verdict for one tool invocation. Computed exactly
 *  once, inside its own step, and persisted in runnerState: most gates
 *  read frame state that mutates as sibling branches complete, so a
 *  verdict recomputed on resume could differ from the one the call
 *  originally acted on. */
export type GateVerdict =
  | "removed"
  | "unhandled"
  | "tooManyRounds"
  | "tooManyHandoffs"
  | "badArguments"
  | "markup"
  | "priorRejected"
  | "repeated"
  | "proceed";

/** The state of one llm() call that the gate reads. The arrays and the
 *  streak are the live records on the runPrompt frame, which change as
 *  sibling calls finish. */
export type GateState = {
  removedTools: string[];
  rejectedCalls: string[];
  repeatStreak: RepeatStreak;
  toolCallRound: number;
  maxToolCallRounds: number;
  maxRepeatedToolCalls: number;
};

/** One call as the gate sees it. */
export type GateInput = {
  toolCall: smoltalk.ToolCallJSON;
  handler: AgencyFunction | null;
  markupArg: string | null;
  fault: ArgumentFault | null;
  callKey: string;
};

export type GateCall = GateInput & {
  /** The handoff calls of this round that pass every other check, from
   *  `runnableHandoffs`. */
  runnableHandoffs: string[];
};

/** The names of the handoff calls in a round that pass every check
 *  except the one-handoff-per-round rule. Only these count toward that
 *  rule: a handoff that is refused for another reason would not run
 *  anyway, so it must not stop the one that would. Reads mutable state,
 *  so callers compute it once per round, inside a step. */
export function runnableHandoffs(state: GateState, inputs: GateInput[]): string[] {
  return inputs
    .filter((input) => input.handler?.markers?.handoff && checkCall(state, input) === "proceed")
    .map((input) => input.toolCall.name);
}

/** The refusal-gate decision for one call, in refusal-priority order.
 *  Reads mutable state, so callers must run it exactly once, inside the
 *  call's `.gate` step, and persist the verdict in runnerState. */
export function computeGateVerdict(state: GateState, call: GateCall): GateVerdict {
  const verdict = checkCall(state, call);
  // A handoff continues this conversation and runs after the other
  // calls in its round. Two handoff bodies would both write to the
  // conversation, so a round with two runnable handoffs refuses both.
  if (verdict === "proceed" && call.handler?.markers?.handoff && call.runnableHandoffs.length > 1) {
    return "tooManyHandoffs";
  }
  return verdict;
}

/** Every check except the one-handoff-per-round rule. */
function checkCall(state: GateState, input: GateInput): GateVerdict {
  const { toolCall, handler, markupArg, fault, callKey } = input;
  if (state.removedTools.includes(toolCall.name)) {
    return "removed";
  }
  if (handler === null) {
    return "unhandled";
  }
  if (state.toolCallRound >= state.maxToolCallRounds) {
    return "tooManyRounds";
  }
  if (fault !== null) {
    return "badArguments";
  }
  if (markupArg !== null) {
    return "markup";
  }
  if (state.rejectedCalls.includes(callKey)) {
    // A call identical to one already rejected in this llm() call: no
    // invoke, no re-raised interrupt, no counter movement. Checked
    // before the repeat guard so the model hears "rejected", not
    // "repeated".
    return "priorRejected";
  }
  if (isRepeatedTooOften(state, callKey)) {
    return "repeated";
  }
  return "proceed";
}

/** The model-facing text for a refusal verdict. */
export function refusalMessage(
  state: GateState,
  verdict: Exclude<GateVerdict, "proceed">,
  call: GateCall,
): string {
  const name = call.toolCall.name;
  switch (verdict) {
    case "removed":
      return `Error: Tool ${name} has been removed from this conversation after repeated failures or rejections, and will not be executed.`;
    case "unhandled":
      return `Error: No handler found for tool call ${name}`;
    case "tooManyHandoffs":
      return tooManyHandoffsMessage(name, call.runnableHandoffs);
    case "tooManyRounds":
      return `Error: This request's budget of ${state.maxToolCallRounds} tool rounds is used up, so this call was not run. Write your answer now from what you have.`;
    case "badArguments":
      // fault is non-null whenever the verdict says badArguments, as for
      // markupArg below.
      return FAULT_MESSAGES[call.fault ?? "unreadable"](name);
    case "markup":
      // markupArg is non-null whenever the verdict says markup: both
      // derive from the same replay-stable inputs.
      return markupArgumentMessage(name, call.markupArg ?? "");
    case "priorRejected":
      return `This exact call to ${name} was already rejected and will not be executed. Do not retry it.`;
    case "repeated":
      return repeatedCallMessage(name, repeatsBefore(state.repeatStreak, call.callKey));
  }
}

/** The result cap of one `llm()` call: per-call `maxToolResultChars`, else
 *  the branch default (setLlmOptions), else agency.json, else the default.
 *  `0` disables. What happens to a result over the cap is
 *  `capToolResultForLlm` in toolInvocation.ts. */
export function resultCap(
  perCall: number | undefined,
  branch: number | undefined,
  baked: { maxToolResultChars?: number },
): number {
  return perCall ?? branch ?? baked.maxToolResultChars ?? DEFAULT_TOOL_RESULT_CHARS;
}

/** The round cap of one `llm()` call. The call's own value and the branch
 *  default (setLlmOptions) are both ceilings, so when both are set the
 *  smaller wins; with neither, the baked value from agency.json. See
 *  "The round cap" in docs/dev/agents/tool-loop-guards.md for the two
 *  cases that decide this. */
export function roundCap(
  perCall: number | undefined,
  branch: number | undefined,
  baked: number,
): number {
  if (perCall !== undefined && branch !== undefined) return Math.min(perCall, branch);
  return perCall ?? branch ?? baked;
}

/** The tools a request may offer. Below the cap, all of them. At the cap,
 *  which is the request after the last allowed round, none, intrinsic
 *  tools included: with nothing to call, the model can only answer. The
 *  `tooManyRounds` refusal is the fallback for a model that calls a tool
 *  it was not offered, and `loopFailure` ends the call if it keeps
 *  doing so. */
export function toolsOffered<T>(tools: T[], atCap: boolean): T[] {
  return atCap ? [] : tools;
}

/** Where the tool loop stands at the end of a round. Both counts are on
 *  the frame, so a resumed pass decides the same way. */
export type RoundEnd = {
  round: number;
  roundLimit: number;
  /** Rounds in a row in which every call was refused as `badArguments`. */
  badArgumentRounds: number;
};

export type LoopFailure = { errorType: StatelogErrorType; message: string };

/** The failure that ends the `llm()` call after this round, or null to go
 *  on. Each rule stops a model that would otherwise be refused forever. */
export function loopFailure(end: RoundEnd): LoopFailure | null {
  // The first request past the cap had its calls refused and was told to
  // answer. This round's calls came from a second one.
  if (end.round > end.roundLimit) {
    return {
      errorType: "limitExceeded",
      message: `The model kept calling tools after its ${end.roundLimit} tool rounds were used up.`,
    };
  }
  // Each of these rounds cost a whole reply. The same limit as for a reply
  // that was cut off before it called a tool.
  if (end.badArgumentRounds > FINAL_REPLY_RETRIES) {
    return {
      errorType: "replyCutOff",
      message:
        `The model's tool calls arrived with incomplete arguments ${end.badArgumentRounds} ` +
        `rounds in a row. Raise maxTokens, or ask for smaller tool calls.`,
    };
  }
  return null;
}

/** The request config at the cap: provider-hosted tools dropped, since
 *  they travel in the config rather than the tool list and a model could
 *  otherwise keep searching inside the last request. Unchanged below it. */
export function configOffered<T extends { hostedTools?: unknown }>(config: T, atCap: boolean): T {
  if (!atCap) return config;
  const { hostedTools: _dropped, ...rest } = config;
  return rest as T;
}
