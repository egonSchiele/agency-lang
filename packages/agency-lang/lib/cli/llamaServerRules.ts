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
 *  message, and no schema while a tool may be called. Text only: a GGUF
 *  model here has no image projector. */
export const LLAMA_SERVER_RULES: RequestRules = {
  routes: [{ method: "POST", path: "/v1/chat/completions" }],
  parts: { text: anyPart },
  moved: [
    { from: "max_completion_tokens", to: "max_tokens" },
    { from: "reasoning_budget", to: "thinking_budget_tokens" },
  ],
  refused: [],
  dropped: ["hedge_limit", "repeat_limit", "limit_answers"],
  reshape: [withThinkingBudget, withOneSystemMessage, withoutSchemaWhenToolsAllowed],
};
