import { isPlainObject } from "../utils/isPlainObject.js";
import { anyPart, type Prepared, type RequestRules } from "./requestRules.js";

/** At least this many tokens of a reply are kept for the answer
 *  (`answer_reserve` in mlxChatServer.py). */
const ANSWER_RESERVE_MIN_TOKENS = 256;
/** And at least this share of the reply: one eighth. */
const ANSWER_RESERVE_DIVISOR = 8;

/** The thinking budget for a reply of `length` tokens: `requested`, else
 *  half the reply, and never so much that the answer has less than its
 *  reserve. A copy of `limits_for` in mlxChatServer.py, which the MLX chat
 *  server uses for the same purpose. Never negative: llama-server reads -1
 *  as "no limit". */
export function thinkingBudgetWithin(length: number, requested: number | null): number {
  const share = Math.floor(length / ANSWER_RESERVE_DIVISOR);
  const reserve = Math.max(ANSWER_RESERVE_MIN_TOKENS, share);
  const most = Math.max(0, length - reserve);
  const half = Math.floor(length / 2);
  return Math.max(0, Math.min(requested ?? half, most));
}

function isWholeNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value);
}

/** The request with `thinking_budget_tokens`, llama-server's name for the
 *  budget, set from the reply's length the way the MLX chat server sets
 *  its own. The front door gives every request a length before the rules
 *  run (`capMaxTokens`), so a request here without a usable one (none,
 *  null, 0 or less) did not come through the door, and is left alone for
 *  llama-server's startup `-n` and `--reasoning-budget`. The rule set has
 *  already renamed `reasoning_budget` and `max_completion_tokens`, so only
 *  one name of each is left to read. */
export function withThinkingBudget(body: Record<string, unknown>): Prepared {
  // A null budget is no budget, as the MLX chat server reads it: Agency
  // sends null for an option a call leaves out.
  const requested = body.thinking_budget_tokens ?? null;
  if (requested !== null && !(isWholeNumber(requested) && requested >= 0)) {
    return {
      refusal: {
        status: 400,
        message:
          "The thinking budget (reasoning_budget or thinking_budget_tokens) must be a whole number, 0 or more.",
      },
    };
  }
  const length = body.max_tokens;
  if (!isWholeNumber(length) || length <= 0) {
    return { body };
  }
  const budget = thinkingBudgetWithin(length, requested);
  return { body: { ...body, thinking_budget_tokens: budget } };
}

function isSystemMessage(message: unknown): boolean {
  return isPlainObject(message) && message.role === "system";
}

/** A message's text: its content as it is, or its text parts joined. */
function textOf(content: unknown): string {
  if (!Array.isArray(content)) {
    return content === null || content === undefined ? "" : String(content);
  }
  const parts = content.filter(isPlainObject);
  return parts.map((part) => (typeof part.text === "string" ? part.text : "")).join("");
}

/** The request with every system message folded into one at the front. A
 *  chat template takes one system message and wants it first; the Qwen
 *  3.8 and Ternary Bonsai templates refuse the request otherwise. An
 *  Agency program sends several when an agent's persona or memory's
 *  recalled context joins a conversation already under way. Their texts
 *  are joined with blank lines, in order, and the rest of the conversation
 *  keeps its order. The merged message has only `role` and `content`.
 *
 *  A copy of `one_system_message` in mlxChatServer.py. Change both. */
export function withOneSystemMessage(body: Record<string, unknown>): Prepared {
  const messages = body.messages;
  if (!Array.isArray(messages)) {
    return { body };
  }
  const system = messages.filter(isSystemMessage);
  const alreadyOne = system.length === 0 || (system.length === 1 && messages[0] === system[0]);
  if (alreadyOne) {
    return { body };
  }
  const texts = system.map((message) => textOf(message.content)).filter((text) => text !== "");
  const rest = messages.filter((message) => !isSystemMessage(message));
  const merged = { role: "system", content: texts.join("\n\n") };
  return { body: { ...body, messages: [merged, ...rest] } };
}

/** The request without its `response_format` while the model may call a
 *  tool: a tool call is not JSON, and llama-server holds the whole reply
 *  to the schema, so no tool call could get through. A request with no
 *  tools, or with `tool_choice` "none", keeps its schema; that second
 *  shape is how smoltalk asks for a typed reply after a tool round.
 *
 *  A copy of `schema_can_be_enforced` in mlxChatServer.py. Change both. */
export function withoutSchemaWhenToolsAllowed(body: Record<string, unknown>): Prepared {
  const toolsAllowed =
    Array.isArray(body.tools) && body.tools.length > 0 && body.tool_choice !== "none";
  if (!toolsAllowed || !Object.hasOwn(body, "response_format")) {
    return { body };
  }
  const { response_format: _unenforceable, ...rest } = body;
  return { body: rest };
}

/** The tools a request offers, or none when it has no list of them. */
function toolsOf(body: Record<string, unknown>): unknown[] {
  return Array.isArray(body.tools) ? body.tools : [];
}

/** The name of a tool definition or of a tool call: both keep it at
 *  `function.name`. */
function functionName(entry: unknown): string | null {
  if (!isPlainObject(entry) || !isPlainObject(entry.function)) {
    return null;
  }
  return typeof entry.function.name === "string" ? entry.function.name : null;
}

/** The names of the tools the conversation's replies called, each once, in
 *  the order they were first called. */
function namesCalled(messages: unknown): string[] {
  if (!Array.isArray(messages)) {
    return [];
  }
  const calls = messages
    .filter(isPlainObject)
    .flatMap((message) => (Array.isArray(message.tool_calls) ? message.tool_calls : []));
  const names = calls.map(functionName).filter((name) => name !== null);
  return names.filter((name, index) => names.indexOf(name) === index);
}

export const MISSING_TOOL_DESCRIPTION = "Not available right now. Do not call it.";

/** The request with a tool added for each name the conversation called
 *  earlier that the request no longer offers. llama-server lets a model
 *  write only the names in the request's tool list. A model that reaches
 *  for a tool it used earlier is made to write another tool's name, with
 *  arguments meant for the first. The caller runs that call and never
 *  learns what the model wanted. With the name in the list the call
 *  arrives as the model wrote it, and the caller refuses it by name.
 *
 *  The added tool takes no arguments, and its description says it is not
 *  available. A request with no tools is left alone, because llama-server
 *  does not limit the names there, and a tool added to it would let the
 *  model call tools in a reply that was to be text. */
export function withNamesOfMissingTools(body: Record<string, unknown>): Prepared {
  const tools = toolsOf(body);
  if (tools.length === 0) {
    return { body };
  }
  const offered = tools.map(functionName);
  const missing = namesCalled(body.messages).filter((name) => !offered.includes(name));
  if (missing.length === 0) {
    return { body };
  }
  const added = missing.map((name) => ({
    type: "function",
    function: {
      name,
      description: MISSING_TOOL_DESCRIPTION,
      parameters: { type: "object", properties: {}, additionalProperties: false },
    },
  }));
  return { body: { ...body, tools: [...tools, ...added] } };
}

/** `tool` with `additionalProperties: false` where it had `true`, when it
 *  names at least one argument. A tool with no named arguments is left
 *  alone: its `true` may be how it takes an object of any shape. */
function withClosedArgumentList(tool: unknown): unknown {
  if (!isPlainObject(tool) || !isPlainObject(tool.function)) {
    return tool;
  }
  const parameters = tool.function.parameters;
  if (!isPlainObject(parameters) || parameters.additionalProperties !== true) {
    return tool;
  }
  const named = isPlainObject(parameters.properties) ? Object.keys(parameters.properties) : [];
  if (named.length === 0) {
    return tool;
  }
  const closed = { ...parameters, additionalProperties: false };
  return { ...tool, function: { ...tool.function, parameters: closed } };
}

/** The request with each tool's arguments limited to the ones it names.
 *  llama-server takes a tool's arguments only in the order the tool lists
 *  them. smoltalk sends every tool with `additionalProperties: true`, which
 *  llama-server reads as: any other name may follow, except a listed one.
 *  A model that writes a listed argument late can start its name and never
 *  finish it, so the name runs on into the rest of the reply:
 *
 *    grep {"pattern": "x", "filesOnly": true, "maxResults\": 20}[TOOL_CALLS]bash...
 *
 *  With `false`, only an argument listed after the last one written may
 *  follow. When there is none, the call ends there and loses the late
 *  argument. When there is one, the model may write it in place of the
 *  argument it wanted. Both are calls the caller can read.
 *
 *  The cost: a model can no longer write a name the tool does not list.
 *  That stops a parameter alias, which the tool loop would have corrected,
 *  and a misspelled name, which the tool loop would have answered with the
 *  valid names. See "The request rule" in docs/dev/llm/mlx-local-models.md. */
export function withClosedArgumentLists(body: Record<string, unknown>): Prepared {
  const tools = toolsOf(body);
  if (tools.length === 0) {
    return { body };
  }
  return { body: { ...body, tools: tools.map(withClosedArgumentList) } };
}

/** What the front door does to a request before it reaches llama-server.
 *
 *  Apps reach a served GGUF model through the `mlx` provider, so
 *  `withLocalDefaults` shapes their requests for mlx_lm. llama-server reads
 *  the sampling (`temperature`, `top_p`, `top_k`), `chat_template_kwargs`
 *  and `reasoning_effort` as they are. The loop limits (`hedge_limit`,
 *  `repeat_limit`, `limit_answers`) are mlx_lm's own and are dropped, not
 *  refused: an app whose settings serve MLX and GGUF models alike must not
 *  fail on the GGUF one, and in-process GGUF drops `replyLimits` too.
 *
 *  The reply length is renamed to `max_tokens`, so the budget and
 *  llama-server read the same field. `reasoning_budget` becomes
 *  llama-server's `thinking_budget_tokens`. The steps then copy what the
 *  MLX chat server does to a request: a thinking budget, one system
 *  message, and no schema while a tool may be called. The last two steps
 *  are for llama-server alone, which limits the names and the argument
 *  order a tool call may have. Text only: a GGUF model here has no image
 *  projector. */
export const LLAMA_SERVER_RULES: RequestRules = {
  routes: [{ method: "POST", path: "/v1/chat/completions" }],
  parts: { text: anyPart },
  moved: [
    { from: "max_completion_tokens", to: "max_tokens" },
    { from: "reasoning_budget", to: "thinking_budget_tokens" },
  ],
  refused: [],
  dropped: ["hedge_limit", "repeat_limit", "limit_answers"],
  reshape: [
    withThinkingBudget,
    withOneSystemMessage,
    withoutSchemaWhenToolsAllowed,
    withNamesOfMissingTools,
    withClosedArgumentLists,
  ],
};
