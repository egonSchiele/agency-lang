import { describe, it, expect } from "vitest";
import { applyRequestRules } from "./requestRules.js";
import { LLAMA_SERVER_RULES } from "./llamaServerRules.js";

/** A chat request with `fields` added, through the llama-server rule. */
function prepare(fields: Record<string, unknown>, path = "/v1/chat/completions") {
  return applyRequestRules(LLAMA_SERVER_RULES, {
    method: "POST",
    path,
    body: { model: "m", messages: [{ role: "user", content: "hi" }], ...fields },
  });
}

describe("LLAMA_SERVER_RULES", () => {
  it("drops the loop limits, which only mlx_lm reads", () => {
    const prepared = prepare({ hedge_limit: 12, repeat_limit: 3, limit_answers: true });
    expect("body" in prepared && prepared.body).toEqual({
      model: "m",
      messages: [{ role: "user", content: "hi" }],
    });
  });

  it("drops reasoning_budget until llama-server is shown to read it per request", () => {
    const prepared = prepare({ reasoning_budget: 500 });
    expect("body" in prepared && prepared.body).not.toHaveProperty("reasoning_budget");
  });

  it("passes the sampling, the template switches and the effort through", () => {
    const fields = {
      temperature: 0.6,
      top_p: 0.95,
      top_k: 20,
      chat_template_kwargs: { enable_thinking: false },
      reasoning_effort: "low",
    };
    const prepared = prepare(fields);
    expect("body" in prepared && prepared.body).toMatchObject(fields);
  });

  it("answers the chat route only", () => {
    const prepared = prepare({}, "/v1/embeddings");
    expect("refusal" in prepared && prepared.refusal.status).toBe(404);
  });
});
