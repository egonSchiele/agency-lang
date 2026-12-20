import { describe, it, expect } from "vitest";
import {
  classifyLlmError,
  decideFinalReplyRetry,
  decideRetry,
  decideValidationRetry,
  DEFAULT_RETRY_POLICY,
  enrichSchemaLimitationError,
  FINAL_REPLY_RETRIES,
  resolveRetryPolicy,
  type RetryPolicy,
} from "./llmRetry.js";
import { success, failure } from "./result.js";
import { AgencyAbort, makeAbortCause } from "./errors.js";
import type { NormalizedLLMError } from "./llmClient.js";

describe("classifyLlmError", () => {
  it("our callTimeout is retryable with reason timeout", () => {
    const err = new AgencyAbort("t", makeAbortCause({ kind: "callTimeout", limitMs: 1000 }));
    const c = classifyLlmError(err, { message: "callTimeout" });
    expect(c).toMatchObject({ kind: "retryable", reason: "timeout" });
  });

  it("user / guard aborts classify as abort (never retried)", () => {
    const cancel = new AgencyAbort("c", makeAbortCause({ kind: "userInterrupt" }));
    expect(classifyLlmError(cancel, { message: "c" }).kind).toBe("abort");

    const trip = new AgencyAbort(
      "g",
      makeAbortCause({ kind: "guardTrip", dimension: "time", limit: 1, spent: 2, guardId: "g1" }),
    );
    expect(classifyLlmError(trip, { message: "g" }).kind).toBe("abort");
  });

  it("classifies HTTP errors by status", () => {
    const err = new Error("http");
    expect(
      classifyLlmError(err, { status: 429, retryAfterMs: 5000, message: "http" }),
    ).toMatchObject({
      kind: "retryable",
      reason: "rateLimit",
      retryAfterMs: 5000,
    });
    expect(classifyLlmError(err, { status: 529, message: "http" })).toMatchObject({
      kind: "retryable",
      reason: "overloaded",
    });
    expect(classifyLlmError(err, { status: 503, message: "http" })).toMatchObject({
      kind: "retryable",
      reason: "serverError",
    });
    expect(classifyLlmError(err, { status: 400, message: "http" }).kind).toBe("terminal");
    expect(classifyLlmError(err, { status: 401, message: "http" }).kind).toBe("terminal");
  });

  it("retries the SDKs' word for a request that never connected", () => {
    const err = new Error("Connection error.");
    expect(classifyLlmError(err, { message: err.message })).toEqual({
      kind: "retryable",
      reason: "connectionLost",
      detail: "Connection error.",
    });
  });

  it("typed terminal kinds classify as terminal", () => {
    expect(classifyLlmError(new Error("x"), { kind: "contentPolicy", message: "x" }).kind).toBe(
      "terminal",
    );
    expect(classifyLlmError(new Error("x"), { kind: "contextWindow", message: "x" }).kind).toBe(
      "terminal",
    );
  });

  it("a used-up allowance is terminal even though its status is 429", () => {
    const normalized: NormalizedLLMError = { kind: "quota", status: 429, message: "x" };
    expect(classifyLlmError(new Error("x"), normalized).kind).toBe("terminal");
  });

  it("the client's own requestTimeout is retryable (transport)", () => {
    expect(
      classifyLlmError(new Error("x"), { kind: "requestTimeout", message: "x" }),
    ).toMatchObject({
      kind: "retryable",
      reason: "connectionLost",
    });
  });

  it("message-matches status-less transport drops", () => {
    expect(classifyLlmError(new Error("ECONNRESET"), { message: "ECONNRESET" })).toMatchObject({
      kind: "retryable",
      reason: "connectionLost",
    });
    expect(
      classifyLlmError(new Error("terminated before response"), {
        message: "terminated before response",
      }),
    ).toMatchObject({
      kind: "retryable",
      reason: "streamInterrupted",
    });
  });
});

const policy = {
  retries: 2,
  timeout: 0,
  backoff: { initial: 100, factor: 2, max: 1000 },
  validationRetries: 0,
};

describe("decideRetry", () => {
  it("retries a typed overloaded error even when its status is 400", () => {
    // Anthropic's bare "Invalid request data" 400 arrives typed as overloaded
    // (status kept). The typed kind is checked before the status, so this is
    // a retry, not the terminal path every other 400 takes.
    const normalized: NormalizedLLMError = { message: "400", kind: "overloaded", status: 400 };
    expect(decideRetry(new Error("400"), normalized, 0, policy)).toMatchObject({
      kind: "retry",
      reason: "overloaded",
    });
    expect(decideRetry(new Error("400"), { message: "400", status: 400 }, 0, policy).kind).toBe(
      "terminal",
    );
  });

  it("propagates user aborts", () => {
    const err = new AgencyAbort("c", makeAbortCause({ kind: "userInterrupt" }));
    expect(decideRetry(err, { message: "c" }, 0, policy).kind).toBe("propagate");
  });

  it("retries a transient error with exponential backoff", () => {
    const err = new Error("503");
    const normalized: NormalizedLLMError = { status: 503, message: "503" };
    expect(decideRetry(err, normalized, 0, policy)).toMatchObject({
      kind: "retry",
      reason: "serverError",
      delayMs: 100,
    });
    expect(decideRetry(err, normalized, 1, policy)).toMatchObject({ kind: "retry", delayMs: 200 });
  });

  it("honors retry-after over computed backoff (capped at max)", () => {
    const err = new Error("429");
    const normalized: NormalizedLLMError = { status: 429, retryAfterMs: 5000, message: "429" };
    expect(decideRetry(err, normalized, 0, policy)).toMatchObject({
      kind: "retry",
      reason: "rateLimit",
      delayMs: 1000,
    });
  });

  it("surfaces an llmFailure once attempts are exhausted", () => {
    const err = new Error("503");
    expect(decideRetry(err, { status: 503, message: "503" }, 2, policy)).toMatchObject({
      kind: "surfaceFailure",
      reason: "serverError",
    });
  });

  it("terminal errors surface as-is", () => {
    expect(decideRetry(new Error("400"), { status: 400, message: "400" }, 0, policy).kind).toBe(
      "terminal",
    );
  });
});

describe("resolveRetryPolicy", () => {
  it("built-in defaults when nothing is set", () => {
    expect(resolveRetryPolicy({}, {})).toEqual({
      retries: 2,
      timeout: 600000,
      backoff: { initial: 500, factor: 2, max: 10000 },
      validationRetries: 0,
    });
  });

  it("per-call overrides branch defaults overrides built-in", () => {
    const resolved = resolveRetryPolicy({ retries: 1 }, { retries: 5, timeout: 1000 });
    expect(resolved).toMatchObject({ retries: 1, timeout: 1000 });
  });

  it("retries:0 and timeout:0 disable", () => {
    const resolved = resolveRetryPolicy({ retries: 0, timeout: 0 }, {});
    expect(resolved.retries).toBe(0);
    expect(resolved.timeout).toBe(0);
  });
});

describe("enrichSchemaLimitationError (#487)", () => {
  it("enriches the Anthropic circular-reference 400 with actionable guidance", () => {
    // Exact message shape from a live probe (2026-07-09):
    const err = new Error(
      "invalid_request_error: output_format.schema: Circular reference detected in schema definitions: __schema0 -> __schema0. Self-referencing or mutually-referencing definitions are not supported.",
    );
    (err as Error & { status?: number }).status = 400;
    const enriched = enrichSchemaLimitationError(err);
    expect(enriched).not.toBeNull();
    expect(enriched!.message).toMatch(/recursive type/i);
    expect(enriched!.message).toMatch(/parseJSON/);
    // Original provider text preserved for debugging.
    expect(enriched!.message).toContain("Circular reference detected");
    // The ORIGINAL instance is preserved (metadata + stack survive), not a
    // fresh wrapper Error.
    expect(enriched).toBe(err);
    expect((enriched as Error & { status?: number }).status).toBe(400);
  });

  it("returns null for unrelated errors", () => {
    expect(enrichSchemaLimitationError(new Error("rate limited"))).toBeNull();
    expect(enrichSchemaLimitationError("not an error")).toBeNull();
  });
});

describe("resolveRetryPolicy — validationRetries", () => {
  it("defaults validationRetries to 0 (opt-in)", () => {
    const p = resolveRetryPolicy({}, {});
    expect(p.validationRetries).toBe(0);
  });

  it("per-call value beats branch default", () => {
    const p = resolveRetryPolicy({ validationRetries: 3 }, { validationRetries: 5 });
    expect(p.validationRetries).toBe(3);
  });

  it("per-call 0 beats a truthy branch default (falsy override respected)", () => {
    const p = resolveRetryPolicy({ validationRetries: 0 }, { validationRetries: 3 });
    expect(p.validationRetries).toBe(0);
  });

  it("branch default beats the built-in", () => {
    const p = resolveRetryPolicy({}, { validationRetries: 2 });
    expect(p.validationRetries).toBe(2);
  });

  it("clamps negative values to 0", () => {
    const p = resolveRetryPolicy({ validationRetries: -2 }, {});
    expect(p.validationRetries).toBe(0);
  });
});

const POLICY_2: RetryPolicy = { ...DEFAULT_RETRY_POLICY, validationRetries: 2 };

describe("decideValidationRetry", () => {
  it("accepts a successful extraction regardless of attempt", () => {
    const d = decideValidationRetry(success({ name: "Ada" }), "raw", 99, POLICY_2);
    expect(d).toEqual({ kind: "accept", value: { name: "Ada" } });
  });

  it("retries below the cap, with feedback naming the error", () => {
    const d = decideValidationRetry(failure("expected object"), "prose", 0, POLICY_2);
    expect(d.kind).toBe("retry");
    if (d.kind === "retry") {
      expect(d.reason).toBe("invalidStructuredOutput");
      expect(d.feedback).toContain("expected object");
      expect(d.feedback).toContain("did not match the required output format");
    }
  });

  it("surfaces a failure at the cap (attempt == validationRetries)", () => {
    const d = decideValidationRetry(failure("expected object"), "prose text here", 2, POLICY_2);
    expect(d.kind).toBe("surfaceFailure");
    if (d.kind === "surfaceFailure") {
      expect(d.message).toContain("expected object");
      expect(d.message).toContain("prose text here");
    }
  });

  it("surfaces a refusal at once, with the model's words", () => {
    const refusal = "I'm sorry, I can't help with that.";
    const failed = failure("expected object");
    expect(decideValidationRetry(failed, refusal, 0, POLICY_2, "content_filter")).toEqual({
      kind: "surfaceFailure",
      errorType: "contentFilter",
      message: `The model declined to answer: "${refusal}"`,
    });
  });

  it("says so when a content filter left no text", () => {
    for (const nothing of [null, undefined, "", "  "]) {
      const failed = failure("expected object");
      expect(decideValidationRetry(failed, nothing, 0, POLICY_2, "content_filter")).toMatchObject({
        errorType: "contentFilter",
        message: "The provider's content filter stopped the reply before it held any text.",
      });
    }
  });

  it("accepts a reply that fits the schema, whatever stopped it", () => {
    const decision = decideValidationRetry(success({ n: 1 }), "", 0, POLICY_2, "content_filter");
    expect(decision).toEqual({ kind: "accept", value: { n: 1 } });
  });

  it("blames the token limit when the model stopped on length", () => {
    const d = decideValidationRetry(failure("expected object"), "", 2, POLICY_2, "length");
    expect(d.kind).toBe("surfaceFailure");
    if (d.kind === "surfaceFailure") {
      expect(d.message).toContain("hit the token limit");
      expect(d.message).toContain("Raise maxTokens");
    }
  });

  it("does not blame the token limit when the model stopped normally", () => {
    const d = decideValidationRetry(failure("expected object"), "prose", 2, POLICY_2, "stop");
    expect(d.kind).toBe("surfaceFailure");
    if (d.kind === "surfaceFailure") {
      expect(d.message).not.toContain("token limit");
    }
  });

  it("validationRetries 0 surfaces immediately", () => {
    const p = { ...DEFAULT_RETRY_POLICY, validationRetries: 0 };
    const d = decideValidationRetry(failure("bad"), "raw", 0, p);
    expect(d.kind).toBe("surfaceFailure");
  });

  it("truncates a huge validation error in the feedback", () => {
    const d = decideValidationRetry(failure("x".repeat(10000)), "raw", 0, POLICY_2);
    if (d.kind === "retry") {
      expect(d.feedback.length).toBeLessThan(3000);
    } else {
      throw new Error("expected retry");
    }
  });
});

describe("decideFinalReplyRetry", () => {
  it("accepts any reply that did not stop on the length limit", () => {
    expect(
      decideFinalReplyRetry({ stopReason: "stop", content: "", attempt: 0, offeredTools: true }),
    ).toEqual({
      kind: "accept",
    });
  });
  it("retries a cut-off reply with no text", () => {
    expect(
      decideFinalReplyRetry({
        stopReason: "length",
        content: "  \n",
        attempt: 0,
        offeredTools: true,
      }),
    ).toEqual({
      kind: "retry",
      reason: "cutOff",
    });
    expect(
      decideFinalReplyRetry({
        stopReason: "length",
        content: null,
        attempt: 1,
        offeredTools: true,
      }),
    ).toEqual({
      kind: "retry",
      reason: "cutOff",
    });
  });
  it("fails after FINAL_REPLY_RETRIES retries", () => {
    const decision = decideFinalReplyRetry({
      stopReason: "length",
      content: null,
      attempt: FINAL_REPLY_RETRIES,
      offeredTools: true,
    });
    expect(decision.kind).toBe("surfaceFailure");
    expect((decision as any).message).toContain("output limit");
    expect((decision as any).message).toContain("the retries ran out");
  });
  it("warns about a cut-off reply with text", () => {
    const decision = decideFinalReplyRetry({
      stopReason: "length",
      content: "Partial ans",
      attempt: 0,
      offeredTools: true,
    });
    expect(decision.kind).toBe("warn");
  });
  it("retries a reply that stopped to call a tool, with or without text", () => {
    expect(
      decideFinalReplyRetry({
        stopReason: "tool_use",
        content: null,
        attempt: 0,
        offeredTools: true,
      }),
    ).toEqual({
      kind: "retry",
      reason: "droppedToolCall",
    });
    expect(
      decideFinalReplyRetry({
        stopReason: "tool_use",
        content: "Let me look at the file.",
        attempt: 1,
        offeredTools: true,
      }),
    ).toEqual({ kind: "retry", reason: "droppedToolCall" });
  });
  it("fails after FINAL_REPLY_RETRIES retries of a lost tool call", () => {
    const decision = decideFinalReplyRetry({
      stopReason: "tool_use",
      content: null,
      attempt: FINAL_REPLY_RETRIES,
      offeredTools: true,
    });
    expect(decision).toEqual(
      expect.objectContaining({ kind: "surfaceFailure", reason: "droppedToolCall" }),
    );
    expect((decision as any).message).toContain("no tool call arrived");
    expect((decision as any).message).toContain("the retries ran out");
  });
  it("accepts a reply that stopped to call a tool when the request offered no tools", () => {
    expect(
      decideFinalReplyRetry({
        stopReason: "tool_use",
        content: "Here is the answer.",
        attempt: 0,
        offeredTools: false,
      }),
    ).toEqual({ kind: "accept" });
  });
});
