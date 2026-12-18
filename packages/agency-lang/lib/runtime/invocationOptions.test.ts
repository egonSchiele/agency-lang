import { describe, it, expect } from "vitest";
import { resolveInvocation } from "./invocationOptions.js";

describe("resolveInvocation — run id policy", () => {
  it("prefers an inherited subprocess run id over a supplied trace id", () => {
    const resolved = resolveInvocation({
      kind: "fresh",
      inheritedRunId: "parent-run",
      options: { traceId: "requested-run" },
    });
    expect(resolved.runId).toBe("parent-run");
  });

  it("uses a supplied trace id when there is no inherited id", () => {
    const resolved = resolveInvocation({
      kind: "fresh",
      options: { traceId: "requested-run" },
    });
    expect(resolved.runId).toBe("requested-run");
  });

  it("falls back to the environment's trace id below a supplied one, and ignores an empty one", () => {
    expect(resolveInvocation({ kind: "fresh", environmentTraceId: "harness-run" }).runId).toBe(
      "harness-run",
    );
    expect(
      resolveInvocation({
        kind: "fresh",
        options: { traceId: "requested-run" },
        environmentTraceId: "harness-run",
      }).runId,
    ).toBe("requested-run");
    expect(
      resolveInvocation({ kind: "fresh", environmentTraceId: "" }).runId.length,
    ).toBeGreaterThan(0);
  });

  it("uses the checkpoint's trace id below the environment's, so a CLI resume joins the paused run's trace", () => {
    expect(resolveInvocation({ kind: "fresh", checkpointTraceId: "paused-run" }).runId).toBe(
      "paused-run",
    );
    expect(
      resolveInvocation({
        kind: "fresh",
        environmentTraceId: "harness-run",
        checkpointTraceId: "paused-run",
      }).runId,
    ).toBe("harness-run");
    expect(
      resolveInvocation({ kind: "fresh", checkpointTraceId: "" }).runId.length,
    ).toBeGreaterThan(0);
  });

  it("ignores a checkpoint trace id that could not have been minted, since it names a file", () => {
    for (const bad of ["../../elsewhere", "a/b", "with space", "x".repeat(65)]) {
      const resolved = resolveInvocation({ kind: "fresh", checkpointTraceId: bad });
      expect(resolved.runId, bad).not.toBe(bad);
      expect(resolved.runId, bad).toMatch(/^[A-Za-z0-9_-]+$/);
    }
  });

  it("generates a non-empty id when nothing is supplied", () => {
    const resolved = resolveInvocation({ kind: "fresh" });
    expect(resolved.runId.length).toBeGreaterThan(0);
  });

  it("rejects a supplied empty trace id on a fresh run", () => {
    expect(() => resolveInvocation({ kind: "fresh", options: { traceId: "" } })).toThrow(
      "traceId must not be empty",
    );
  });

  it("always keeps interrupt.runId on a resume, ignoring a supplied trace id", () => {
    const resolved = resolveInvocation({
      kind: "resume",
      runId: "original-run",
      options: { traceId: "ignored-run" },
    });
    expect(resolved.runId).toBe("original-run");
  });

  it("ignores an empty supplied trace id on a resume (no throw)", () => {
    const resolved = resolveInvocation({
      kind: "resume",
      runId: "original-run",
      options: { traceId: "" },
    });
    expect(resolved.runId).toBe("original-run");
  });
});

describe("resolveInvocation — config projection", () => {
  it("copies only the v1 allow-listed fields into the context override", () => {
    const resolved = resolveInvocation({
      kind: "fresh",
      options: {
        traceId: "run",
        config: {
          observability: true,
          log: {
            host: "https://logs.example",
            apiKey: "secret",
            projectId: "project",
            requestTimeoutMs: 500,
            maxValueChars: 2000,
            metadata: { environment: "test" },
            logFile: "/tmp/should-be-dropped.log",
            debugMode: true,
          },
          budget: { maxCost: 1, maxTime: "30s" },
          maxCallDepth: 12,
          failurePropagation: "off",
          traceFile: "/tmp/evil.trace",
          traceDir: "/tmp/evil",
          client: {
            defaultModel: "gpt-x",
            providerModules: ["/tmp/evil.js"],
          },
          outDir: "dist",
        },
      },
    });

    expect(resolved.contextOverride).toEqual({
      observability: true,
      log: {
        host: "https://logs.example",
        apiKey: "secret",
        projectId: "project",
        requestTimeoutMs: 500,
        maxValueChars: 2000,
        metadata: { environment: "test" },
      },
      budget: { maxCost: 1, maxTime: "30s" },
      maxCallDepth: 12,
      failurePropagation: "off",
    });
  });

  // A served request's `config` must never turn the sandbox setting off:
  // that would let a caller reopen, for its own run, what the host closed
  // with `hostConfig`. Only this allow-list stops it.
  it("drops a request's sandbox settings", () => {
    const resolved = resolveInvocation({
      kind: "fresh",
      options: {
        traceId: "run",
        config: { maxCallDepth: 12, sandbox: { unansweredChildInterrupts: "pass" } },
        hostConfig: { sandbox: { unansweredChildInterrupts: "propagate" } },
      },
    });
    expect(resolved.contextOverride).toEqual({ maxCallDepth: 12 });
    expect(resolved.hostConfig?.sandbox?.unansweredChildInterrupts).toBe("propagate");
  });

  it("returns no context override when no supported field is supplied", () => {
    const resolved = resolveInvocation({
      kind: "fresh",
      options: {
        traceId: "run",
        config: { traceFile: "/tmp/x", client: { defaultModel: "m" } },
      },
    });
    expect(resolved.contextOverride).toBeUndefined();
  });

  it("returns no context override when there is no config at all", () => {
    const resolved = resolveInvocation({ kind: "fresh", options: { traceId: "run" } });
    expect(resolved.contextOverride).toBeUndefined();
  });
});

describe("resolveInvocation — log file", () => {
  it("carries the file the program named, on a fresh run and on a resume", () => {
    const options = { logFile: "/home/me/.app/log.jsonl" };
    expect(resolveInvocation({ kind: "fresh", options }).logFile).toBe(options.logFile);
    expect(resolveInvocation({ kind: "resume", runId: "run", options }).logFile).toBe(
      options.logFile,
    );
  });

  // `config` may be built from a request, so a path in it must never
  // become the run's log file.
  it("does not take a log file from the config override", () => {
    const resolved = resolveInvocation({
      kind: "fresh",
      options: { config: { log: { logFile: "/etc/passwd" } } },
    });
    expect(resolved.logFile).toBeUndefined();
    expect(resolved.contextOverride).toBeUndefined();
  });
});

describe("resolveInvocation — hostConfig", () => {
  // Nothing is filtered: the program that starts the run built it.
  it("carries hostConfig, unfiltered, on a fresh run and on a resume", () => {
    const hostConfig = { client: { defaultModel: "m" }, log: { logFile: "/l" } };
    expect(resolveInvocation({ kind: "fresh", options: { hostConfig } }).hostConfig).toBe(
      hostConfig,
    );
    expect(
      resolveInvocation({ kind: "resume", runId: "r", options: { hostConfig } }).hostConfig,
    ).toBe(hostConfig);
  });
});

describe("resolveInvocation — policy", () => {
  const policy = { "std::env": [{ match: { name: "A" }, action: "approve" as const }] };

  it("puts a valid policy on the resolved invocation for a fresh run", () => {
    const resolved = resolveInvocation({ kind: "fresh", options: { policy } });
    expect(resolved.policy).toBe(policy);
  });

  it("puts a valid policy on the resolved invocation for a resume", () => {
    const resolved = resolveInvocation({ kind: "resume", runId: "run", options: { policy } });
    expect(resolved.policy).toBe(policy);
  });

  it("resolves to no policy when none was supplied", () => {
    expect(resolveInvocation({ kind: "fresh" }).policy).toBeUndefined();
    expect(resolveInvocation({ kind: "resume", runId: "run" }).policy).toBeUndefined();
  });

  it("throws a prefixed error naming the schema problem on an invalid policy", () => {
    const invalid = { "std::env": [{ action: "allow" }] } as never;
    for (const request of [
      { kind: "fresh" as const, options: { policy: invalid } },
      { kind: "resume" as const, runId: "run", options: { policy: invalid } },
    ]) {
      expect(() => resolveInvocation(request)).toThrow(/^invalid invocation policy: /);
      // The message names the schema problem, so a host log is actionable.
      expect(() => resolveInvocation(request)).toThrow(/action/);
    }
  });
});
