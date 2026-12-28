import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LOGGED_VALUE_MAX_BYTES } from "@/eval/valueCap.js";
import type { EvalRecord } from "@/eval/types.js";
import { evalRecordFor } from "@/runDirectory/evalRecord.js";
import { readTraces } from "@/runDirectory/traces.js";
import type { RunLimits } from "@/runtime/ipc.js";

import { runCommandWithoutStatelog } from "./harnessStatelog.js";

const LIMITS: RunLimits = {
  wallClock: 10_000,
  memory: 256 * 1024 * 1024,
  ipcPayload: 1024,
  stdout: 1024 * 1024,
};

let cwd: string;
let statelogPath: string;

beforeEach(() => {
  cwd = fs.mkdtempSync(path.join(os.tmpdir(), "harness-statelog-"));
  statelogPath = path.join(cwd, "statelog.jsonl");
});

afterEach(() => {
  vi.unstubAllEnvs();
  // Raw rmSync: mkdtemp paths sit outside any project root, which safeDelete
  // refuses by design.
  fs.rmSync(cwd, { recursive: true, force: true });
});

function run(argv: string[], limits: RunLimits = LIMITS) {
  return runCommandWithoutStatelog({
    argv,
    input: "the task",
    cwd,
    statelogPath,
    traceId: "trace-1",
    pipeOutput: false,
    limits,
  });
}

/** What a grader is given for the run. */
function recordOf(): EvalRecord {
  const { traces } = readTraces(statelogPath);
  expect(traces.map((trace) => trace.traceId)).toEqual(["trace-1"]);
  return evalRecordFor(traces[0], statelogPath);
}

describe("runCommandWithoutStatelog", () => {
  it("records stdout as the output, without its trailing newline", async () => {
    expect(await run(["sh", "-c", "echo hello; echo noise >&2"])).toEqual({ ok: true });
    expect(recordOf().evalOutputs.map((entry) => entry.value)).toEqual(["hello"]);
  });

  it("records no output, rather than an empty one, for a command that prints nothing", async () => {
    await run(["sh", "-c", "exit 0"]);
    expect(recordOf().evalOutputs).toEqual([]);
  });

  it("keeps the end of output that is too long for the record", async () => {
    // Quotes and newlines take more room in JSON than on screen.
    const script = `console.log('"a line of progress"\\n'.repeat(20000) + "FINAL ANSWER: 42")`;
    await run(["node", "-e", script]);

    const [output] = recordOf().evalOutputs;
    expect(output.truncated).toBeUndefined();
    expect(String(output.value)).toMatch(/^\[\d+ bytes of earlier output dropped\]…/);
    expect(String(output.value).endsWith("FINAL ANSWER: 42")).toBe(true);
    expect(String(output.value).length).toBeGreaterThan(LOGGED_VALUE_MAX_BYTES / 2);
  });

  it("keeps a character whole when it arrives in two chunks", async () => {
    const script = `
      const bytes = Buffer.from("é");
      process.stdout.write(bytes.subarray(0, 1));
      setTimeout(() => process.stdout.write(bytes.subarray(1)), 200);
    `;
    await run(["node", "-e", script]);
    expect(recordOf().evalOutputs[0].value).toBe("é");
  });

  it("gives the command the caller's environment without the caller's run", async () => {
    vi.stubEnv("AGENCY_CONFIG_OVERRIDES", "{}");
    vi.stubEnv("AGENCY_TRACE_ID", "outer");
    vi.stubEnv("NODE_OPTIONS", "--no-warnings");
    vi.stubEnv("SOME_API_KEY", "kept");
    const names = ["AGENCY_CONFIG_OVERRIDES", "AGENCY_TRACE_ID", "NODE_OPTIONS", "SOME_API_KEY"];
    const script = `console.log(JSON.stringify(${JSON.stringify(names)}.map((name) => process.env[name] ?? null)))`;

    await run(["node", "-e", script]);

    expect(JSON.parse(String(recordOf().evalOutputs[0].value))).toEqual([
      null,
      null,
      "--no-warnings",
      "kept",
    ]);
  });

  it("records the output and the error of a command that failed", async () => {
    const result = await run(["sh", "-c", "echo partial; echo boom >&2; exit 3"]);

    expect(result.ok).toBe(false);
    const record = recordOf();
    expect(record.evalOutputs[0].value).toBe("partial");
    expect(record.errors).toHaveLength(1);
    expect(record.errors[0].errorType).toBe("runtimeError");
    expect(record.errors[0].message).toMatch(/exited with code 3[^]*boom/);
  });

  it("leaves no statelog for a command that never started", async () => {
    const missing = await run(["definitely-not-a-real-binary-xyz"]);
    expect(missing).toEqual({
      ok: false,
      errorMessage: 'command not found: "definitely-not-a-real-binary-xyz"',
    });
    const refusedByNode = await run(["node", "-e", "a null byte: \0"]);
    expect(refusedByNode.ok).toBe(false);
    expect(fs.existsSync(statelogPath) && fs.statSync(statelogPath).size > 0).toBe(false);
  });
});
