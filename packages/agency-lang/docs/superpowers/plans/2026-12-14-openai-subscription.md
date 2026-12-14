# ChatGPT subscriptions in Agency

December 14, 2026 · Approved by the owner on December 14 as part of Perry's ChatGPT plan design

## Goal

smoltalk 0.23.0 adds `openai-subscription`, OpenAI's Responses API paid from a user's ChatGPT
plan with the user's OAuth access token in place of an API key. Agency code must keep calling
`llm()` unchanged whatever the provider, so Agency's part is small: get the token to smoltalk,
and stop retrying an allowance that is used up.

## Changes

1. **The token.** `PROVIDER_TOKEN_VARIABLES` in `lib/runtime/llmClient.ts` maps the
   `openAiSubscription` slot to `OPENAI_SUBSCRIPTION_TOKEN`. `apiKeysFromSettings` reads it from
   the run's host on every call, with the keys. It stays out of `PROVIDER_KEY_VARIABLES`, so the
   compiler never bakes it (a baked value would win over the host's fresh one, and the token
   lasts an hour) and `std::apiKeys` never stores it as an API key.
2. **A used-up allowance.** `normalizeError` maps smoltalk's new `SmolQuotaError` to a new
   kind, `quota`, which the retry classifier treats as terminal. It covers OpenAI's
   `insufficient_quota` and a plan's `subscription_sharing_usage_limit_exceeded`, both `429`s
   that waiting does not fix.
3. **The error's code.** `normalizeError` copies the provider's `code` and `param`. A call that
   gives up (a terminal error, or retries run out) throws an `LLMCallError` whose `data` is
   `attempts`, `status`, `kind`, `code` and `param`, and the catch ladder puts that on the
   Failure's `data`, so Agency code can branch on `r.data.kind`. A new callback, `onLLMError`,
   reports the same fields for an app that watches every call; its events can't be matched to
   failures when calls run at once.
4. **Docs.** `docs/site/guide/callbacks.md` (`onLLMError`), `llm-part-2.md` (what is not
   retried), `custom-providers.md` (the provider), `docs/dev/llm/smoltalk.md`.
5. **smoltalk 0.23.0.** Pinned in `package.json`.

Nothing else in Agency names the provider. The agent's own provider list is unchanged: it cannot
sign a user in, and without a token the provider refuses before sending anything.

## Tests

- `llmClient.test.ts`: the token's slot, the token kept out of the key table, the agreement
  check against smoltalk's `resolveApiKey` over both tables, `quota`, and `code`/`param`.
- `llmRetry.test.ts`: `quota` with a `429` is terminal.
- `prompt.test.ts`: a terminal error is thrown as an `LLMCallError` with its data, and
  `onLLMError` fires before it, and once when retries run out.
- `result.test.ts`: `__tryCall` and `runtimeFailure` copy an `LLMCallError`'s data onto the
  Failure, and leave it empty for another error with a `.data` field.
