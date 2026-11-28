import { describe, it, expect } from "vitest";
import { parseAgency } from "../../parser.js";
import { generateTypeScript } from "../typescriptGenerator.js";

// Compile a node whose parameters are literally named `config` and `traceId`,
// proving the hidden invocation options never collide with user parameters.
function compile(source: string): string {
  const parseResult = parseAgency(source, {}, false);
  if (!parseResult.success) {
    throw new Error(`parse failed: ${parseResult.message}`);
  }
  return generateTypeScript(parseResult.result, {}, undefined, "test-module.agency");
}

describe("node wrapper per-invocation options", () => {
  const ts = compile(`node main(config: string, traceId: string) {
  return config + traceId
}`);

  it("destructures the options into hidden aliases", () => {
    expect(ts).toContain(
      "{ messages: __invocationMessages, callbacks: __invocationCallbacks, config: __invocationConfig, traceId: __invocationTraceId, policy: __invocationPolicy, host: __invocationHost, invocationInput: __invocationInput, abortSignal: __invocationAbortSignal, pauseSignal: __invocationPauseSignal, inputOverride: __invocationInputOverride, logFile: __invocationLogFile, hostConfig: __invocationHostConfig, onJobStarted: __invocationOnJobStarted }",
    );
  });

  it("forwards the host config as part of the runNode invocation", () => {
    expect(ts).toMatch(/invocation: \{[^}]*hostConfig: __invocationHostConfig/);
  });

  it("types the cancel and pause signals on the options object", () => {
    expect(ts).toContain("abortSignal?: AbortSignal; pauseSignal?: AbortSignal }");
  });

  // Anchored to the runNode call, since the destructuring at the top of
  // the wrapper contains the same names.
  it("forwards the cancel and pause signals to runNode", () => {
    expect(ts).toMatch(/runNode\(\{[\s\S]*abortSignal: __invocationAbortSignal,/);
    expect(ts).toMatch(/runNode\(\{[\s\S]*pauseSignal: __invocationPauseSignal,/);
  });

  it("forwards the input override as part of the runNode invocation", () => {
    expect(ts).toMatch(/invocation: \{[^}]*inputOverride: __invocationInputOverride/);
  });

  it("forwards the log file as part of the runNode invocation", () => {
    expect(ts).toMatch(/invocation: \{[^}]*logFile: __invocationLogFile/);
  });

  it("forwards the job-start listener as part of the runNode invocation", () => {
    expect(ts).toMatch(/invocation: \{[^}]*onJobStarted: __invocationOnJobStarted/);
  });

  it("types the options object with InvocationOptions", () => {
    expect(ts).toContain("& InvocationOptions");
  });

  it("forwards the aliases as the runNode invocation", () => {
    expect(ts).toContain("config: __invocationConfig");
    expect(ts).toContain("traceId: __invocationTraceId");
    expect(ts).toContain("input: __invocationInput");
  });

  it("does not name the carrier `input`, which nodes commonly use as a parameter", () => {
    const withInput = compile(`node main(input: string) {
  return input
}`);
    expect(withInput).toContain("main(input: string, {");
    expect(withInput).not.toMatch(/traceId: __invocationTraceId, input: __invocationInput/);
  });
});
