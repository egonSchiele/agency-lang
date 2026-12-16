# The provider of a model call, on `onUsage` and `onLLMCallStart`: plan

**Goal:** A program that watches a run knows which provider each model call asked for, when the call starts and when it is paid for. `onLLMCallEnd` and `onLLMError` already say.

**Status:** approved on 2026-12-15, over the option with no Agency change, below.

Paths are under `packages/agency-lang`.

## Why

A program that counts money from `onUsage` has to guess the provider from the model's name. The guess fails when two providers have a model of the same name, or when the program doesn't know the model.

Perry is the one user today. A call on a ChatGPT plan has no price, and nothing is missing from the chat's cost. A hosted call with no price means the cost isn't known. Only the provider tells the two apart.

## The option with no Agency change

Perry finds a call's provider by looking its model up in the chat's slots (`callOn`). Nothing in Perry breaks that lookup today. The first calls that would are in PR 2 of Perry's Luna plan: Luna is kept out of the router slot on purpose.

That plan also has one function, `routerFor`, which answers the model and provider of a chat's router. If the lookup includes its answer, Luna's calls are found, at their start and at their charge. That is a few lines in Perry's PR 2, with no Agency release.

**What it doesn't do:** it fixes Perry only. Perry still guesses by name, and every later call outside the slots needs the same care. Anyone else who uses `onUsage` still can't see the provider.

## What changes for a caller

```ts
onUsage: ({ entry, priced, provider }) => { ... }
onLLMCallStart: ({ model, provider, ... }) => { ... }
```

`provider` is the provider a text or decision call asked for, or undefined when it named none. That is its meaning in `onLLMCallEnd`. On `onUsage` it is also undefined for every other kind of charge.

Both are added optional fields, so code that uses these callbacks today keeps working.

## Decisions

1. **On the event, not on `entry`.** `entry` has the type of a run's `usage.entries`, which hold one total for each kind and model, and checkpoints save them. A provider there would change how totals are grouped and what a checkpoint holds.
2. **Text and decision calls only.** Nobody needs the provider of an image, an embedding or speech, and adding it means changes at five more places. The field's meaning doesn't change if they are added later.
3. **A child's charge keeps its provider.** A child process and a connected agent send each charge up in an `invocationUsage` message, and the provider goes with it. Without this, a child's charge would lose its provider and nothing would say so.
4. **An older child sends none, and that is not an error.** Anything but a non-empty string reads as none. It does not set `attributionLost`, which would mark the run's usage incomplete.

## The change

| File                              | Change                                                                                                                                                      |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `lib/runtime/hooks.ts`            | `UsageEvent` and `onLLMCallStart`'s data gain `provider`                                                                                                    |
| `lib/runtime/invocationUsage.ts`  | The provider observation and `NormalizedDelta` gain `provider`. `normalizeObservation` copies it, and `normalizeIpcUsageDelta` keeps a non-empty string      |
| `lib/runtime/costTelemetry.ts`    | The message's type names the field. The sender already sends the whole delta                                                                                |
| `lib/runtime/recordPaidUsage.ts`  | `usageEventOf` passes it on. `recordCompletionUsage` takes `Pick<SmolConfig, "model" \| "provider">` in place of `configuredModel`, so it gains no argument |
| `lib/runtime/promptRequest.ts`    | Passes `clientConfig` to `recordCompletionUsage`, and names the provider in `onLLMCallStart`                                                                |
| `lib/runtime/memory/manager.ts`   | Memory's text call names its provider, since its kind is `completion` too                                                                                   |

`invocationUsageLineSchema` doesn't change: it already lets unknown fields through, and a test covers that.

**Tests,** in three that exist:

- `recordPaidUsage.test.ts`: a completion tells its provider. One that named none, one that named `""`, and an `addCost` tell none.
- `invocationUsage.test.ts`: a message's provider is kept. A missing, empty or non-string one is dropped and leaves `attributionLost` false.
- `tests/agency-js/hooks/lifecycle`: for one `llm()` call, `onLLMCallStart`, `onUsage` and `onLLMCallEnd` name the same provider.

**Docs:** one line for each callback in `docs/site/guide/callbacks.md`, and the field's name where `invocation-usage-accounting.md` and `subprocess-ipc.md` list the message's fields. No new section.

**Then:** format, lint, run those tests, push, and open the PR. CI runs the rest.

## Added in review

The owner asked for these in the same PR.

- **`onLLMRetry` and `onLLMTimeout` name the call's model and provider.** One place calls `onLLMTimeout` and three call `onLLMRetry`: a failed request, a structured reply that didn't validate, and a final reply that was cut off. They, `onLLMCallStart` and `onLLMError` all use `callTarget` in `lib/runtime/modelIdentity.ts`.
- **`onToolCallStart` and `onToolCallEnd` give `toolCallId`,** the model's id for the call, which the log already has. Arguments were the only way to match an end to its start, and two calls at once can have the same ones. An empty id is told as undefined. Gemini can send none, and giving those calls an id of Agency's own would mean saving it in checkpoints.
- **Not added:** one id shared by all of a model call's events. It would have to go through retries, charges and child processes, and `onStream` has a `callId` that means something else.

## After the release, in Perry

- Move to the new version, and read `provider` from the start and the charge in place of looking it up (`callOn` and `callCharged` in `src/engine/legCalls.ts`).
- Read it in `callRetried` too, so a plan call that times out doesn't mark a chat's cost.
- Match a tool's end to its start by its name, `toolCallId` and arguments together (`matchingCallId` in `src/agent/events.ts`). The id alone isn't enough: it is unique only within one model reply, and a subagent's calls run while the call that started the subagent is still open.
