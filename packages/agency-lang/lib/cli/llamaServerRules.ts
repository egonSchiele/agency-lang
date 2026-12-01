import { anyPart, type RequestRules } from "./requestRules.js";

/** What the front door does to a request before it reaches llama-server.
 *
 *  Apps reach a served GGUF model through the `mlx` provider, so
 *  `withLocalDefaults` shapes their requests for mlx_lm. llama-server reads
 *  the sampling (`temperature`, `top_p`, `top_k`), `chat_template_kwargs`
 *  and `reasoning_effort` as they are. The loop limits (`hedge_limit`,
 *  `repeat_limit`, `limit_answers`) are mlx_lm's own and are dropped, not
 *  refused: an app whose settings serve MLX and GGUF models alike must not
 *  fail on the GGUF one, and in-process GGUF drops `replyLimits` too.
 *  `reasoning_budget` is dropped until llama-server is shown to read it per
 *  request (the live check); it is a startup flag there. Text only: a GGUF
 *  model here has no image projector. */
export const LLAMA_SERVER_RULES: RequestRules = {
  routes: [{ method: "POST", path: "/v1/chat/completions" }],
  parts: { text: anyPart },
  moved: [],
  refused: [],
  dropped: ["hedge_limit", "repeat_limit", "limit_answers", "reasoning_budget"],
};
