import * as fs from "fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { queryDeps, queryDir, writeLog } from "@/logsQuery/queryFixture.js";
import type { OtlpRequest } from "@/otel/otlpTypes.js";
import type { OtlpDestination, SendOutcome } from "@/otel/send.js";
import { twoTurnEvents } from "@/otel/testFixtures.js";
import { Command } from "@/vendor/commander/index.js";

import { headersFrom } from "./logsExport.js";
import { addLogsQueryCommands } from "./logsQuery/register.js";

type Sent = { destination: OtlpDestination; request: OtlpRequest };

describe("agency logs export", () => {
  let dir: string;
  let printed: string[];
  let sent: Sent[];
  let answer: SendOutcome;
  let env: Record<string, string | undefined>;
  let program: Command;

  beforeEach(() => {
    dir = queryDir();
    writeLog(dir, "log.jsonl", [
      { traceId: "old-run", minutesAgo: 30, events: twoTurnEvents() },
      { traceId: "new-run", minutesAgo: 5, events: twoTurnEvents() },
    ]);
    printed = [];
    sent = [];
    answer = { kind: "sent", rejectedSpans: 0 };
    env = {};
    program = new Command("agency").exitOverride();
    addLogsQueryCommands(program.command("logs"), () => ({
      ...queryDeps(dir),
      writeStdout: (text) => {
        printed.push(text);
      },
      send: async (args) => {
        sent.push(args);
        return answer;
      },
      wait: async () => {},
      env,
    }));
    process.exitCode = undefined;
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    process.exitCode = undefined;
  });

  const exportLog = (...args: string[]) =>
    program.parseAsync(["node", "agency", "logs", "export", ...args, "--log", "log.jsonl"]);

  it("sends each turn of each picked trace, and prints a line per trace", async () => {
    await exportLog("--all", "--endpoint", "https://example.com/v1/traces", "--header", "a=1");
    expect(sent).toHaveLength(4);
    expect(sent[0].destination).toEqual({
      endpoint: "https://example.com/v1/traces",
      headers: { a: "1" },
    });
    const text = printed.join("");
    expect(text).toContain("old-run: 2 turns sent");
    expect(text).toContain("new-run: 2 turns sent");
    expect(process.exitCode).toBeUndefined();
  });

  it("leaves out prompts and replies with --no-content", async () => {
    await exportLog("--endpoint", "https://example.com/v1/traces", "--no-content");
    expect(sent.length).toBeGreaterThan(0);
    expect(JSON.stringify(sent.map((item) => item.request))).not.toContain("gen_ai.input.messages");
  });

  it("exits 1 and names the status when the backend refuses", async () => {
    answer = { kind: "refused", status: 403, reason: "HTTP 403: forbidden" };
    await exportLog("--endpoint", "https://example.com/v1/traces");
    expect(printed.join("")).toContain("HTTP 403");
    expect(process.exitCode).toBe(1);
  });

  it("prints the requests with --dry-run, and sends nothing", async () => {
    await exportLog("--dry-run");
    expect(sent).toHaveLength(0);
    const printedJson = JSON.parse(printed.join(""));
    expect(printedJson[0].resourceSpans[0].scopeSpans[0].spans.length).toBeGreaterThan(0);
  });

  it("reads a header's value from the environment, and refuses a missing one", async () => {
    env.MY_KEY = "secret";
    await exportLog("--endpoint", "https://example.com/v1/traces", "--header-env", "x-key=MY_KEY");
    expect(sent[0].destination.headers).toEqual({ "x-key": "secret" });
    sent = [];
    await exportLog("--endpoint", "https://example.com/v1/traces", "--header-env", "x-key=NOPE");
    expect(printed.at(-1)).toContain("NOPE");
    expect(sent).toHaveLength(0);
    expect(process.exitCode).toBe(1);
  });

  it("needs an endpoint unless it is a dry run", async () => {
    await exportLog();
    expect(printed.at(-1)).toContain("--endpoint");
    expect(process.exitCode).toBe(1);
  });

  it("refuses an endpoint with no http or https scheme before reading anything", async () => {
    await exportLog("--endpoint", "localhost:4318/v1/traces");
    expect(printed.at(-1)).toContain("localhost:4318/v1/traces");
    expect(sent).toHaveLength(0);
    expect(process.exitCode).toBe(1);
  });
});

describe("headersFrom", () => {
  it("splits name=value at the first =", () => {
    expect(headersFrom({ header: ["Authorization=Bearer a=b"], headerEnv: [], env: {} })).toEqual({
      value: { Authorization: "Bearer a=b" },
    });
  });

  it("refuses a header with no =", () => {
    expect(headersFrom({ header: ["oops"], headerEnv: [], env: {} })).toEqual({
      error: '--header needs name=value, not "oops"',
    });
  });
});
