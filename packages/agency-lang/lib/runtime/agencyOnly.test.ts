import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { _compile, _typecheck } from "../stdlib/agency.js";
import { isAgencyOnly, turnOnAgencyOnly } from "./agencyOnly.js";
import { buildForkOptions } from "./childStart.js";
import type { RunLimits } from "./ipc.js";
import { processSlot } from "./processSlot.js";

const NODE_FLAGS = [
  "--disallow-code-generation-from-strings",
  "--frozen-intrinsics",
  "--disable-warning=ExperimentalWarning",
];
const NAMES_PROCESS = "node main() {\n  return process.pid\n}\n";
const limits: RunLimits = {
  wallClock: 1000,
  memory: 512 * 1024 * 1024,
  ipcPayload: 1024,
  stdout: 1024,
};

// Nothing in the runtime turns the setting off, and the slot outlives this
// file in a test worker, so the tests put it back themselves.
function turnOff(): void {
  processSlot<boolean>("agency.agencyOnly", () => false).set(false);
}

describe("a program under --agency-only", () => {
  beforeEach(turnOnAgencyOnly);
  afterEach(() => {
    turnOff();
    vi.unstubAllEnvs();
  });

  it("passes the setting and the Node flag to a child, whatever setEnv did", () => {
    vi.stubEnv("AGENCY_ONLY", "cleared");
    const options = buildForkOptions({ limits });
    expect(options.env).toMatchObject({ AGENCY_ONLY: "1" });
    expect(options.execArgv).toEqual(["--max-old-space-size=512", ...NODE_FLAGS]);
  });

  it("gets the name checks from compile and typecheck without asking", () => {
    expect(() => _compile(NAMES_PROCESS)).toThrow("process");
    expect(_typecheck(NAMES_PROCESS).errors).not.toEqual([]);
  });
});

describe("any other program", () => {
  it("starts a child with neither, and names what it likes", () => {
    expect(isAgencyOnly()).toBe(false);
    const options = buildForkOptions({ limits });
    expect(options.env).not.toHaveProperty("AGENCY_ONLY");
    expect(options.execArgv).toEqual(["--max-old-space-size=512"]);
    expect(_compile(NAMES_PROCESS).code).toContain("process.pid");
    expect(_typecheck(NAMES_PROCESS).errors).toEqual([]);
  });
});
