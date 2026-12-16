import type { SmolConfig } from "smoltalk";

/** What a model call asked for, as every callback about one tells it.
 *  `model` is undefined when the call named none, and `provider` when it
 *  named none and the client picked one from the model's name. */
export type LLMCallTarget = { model?: string; provider?: string };

/** The target of a call sent with `config`. An empty provider means "pick
 *  one from the model's name", as no provider does. */
export function callTarget(config: Partial<Pick<SmolConfig, "model" | "provider">>): LLMCallTarget {
  return { model: config.model, provider: config.provider || undefined };
}

// The billing aggregation key for a completion.
//
// Extracted from the prompt completion site so the precedence is one testable
// rule rather than an inline expression: the provider-reported model wins, then
// the requested/configured model, then a literal fallback. The string is used
// verbatim as the per-model breakdown key (no provider-name normalization), so a
// real model that happens to be named "unknown model" is an ordinary model.

export function resolveCompletionModel(
  completionModel: string | null | undefined,
  configuredModel: string | null | undefined,
): string {
  return completionModel || configuredModel || "unknown model";
}
