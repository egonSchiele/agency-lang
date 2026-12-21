import { describe, it, expect } from "vitest";
import { memoryHost } from "@/host/memoryHost.js";
import type { HostFunctions } from "@/host/host.js";
import type { Run } from "./asyncContext.js";
import {
  MissingHostFunctionError,
  hostCall,
  hostEntry,
  hostMissing,
  missingHostFunctions,
  requireHostFunctions,
  type HostCallArgs,
} from "./hostFunctions.js";

/** The part of a run `hostCall` reads: the host, and the run's signal. */
function runOn(functions: HostFunctions, signal: AbortSignal = new AbortController().signal): Run {
  const ctx = { host: memoryHost({ functions }), getAbortSignal: () => signal };
  return { ctx, stack: undefined } as unknown as Run;
}

function callOf(overrides: Partial<HostCallArgs>): HostCallArgs {
  return {
    name: "displayImage",
    args: { path: "/tmp/chart.png" },
    effects: [],
    wrapsResult: false,
    entry: { effect: null, message: null },
    ...overrides,
  };
}

const openInterrupt = { effect: "app::open", message: "Open this page?" };

describe("hostEntry", () => {
  it("is null when the host does not provide the function", () => {
    expect(hostEntry(runOn({}).ctx, "displayImage")).toBeNull();
  });

  it("has nulls for a function with no interrupt", () => {
    const run = runOn({ displayImage: { run: () => null } });
    expect(hostEntry(run.ctx, "displayImage")).toEqual({ effect: null, message: null });
  });

  it("carries the interrupt", () => {
    const run = runOn({ openUrl: { interrupt: openInterrupt, run: () => null } });
    expect(hostEntry(run.ctx, "openUrl")).toEqual(openInterrupt);
  });

  it("does not find a name on the prototype", () => {
    expect(hostEntry(runOn({}).ctx, "toString")).toBeNull();
  });
});

describe("the check before the run", () => {
  const required = [
    { name: "displayImage", file: "tools/charts.agency" },
    { name: "openUrl", file: "tools/docs.agency" },
  ];

  it("lists the functions the host lacks", () => {
    const run = runOn({ displayImage: { run: () => null } });
    expect(missingHostFunctions(run.ctx, required)).toEqual([required[1]]);
  });

  it("passes when the host provides every one", () => {
    const run = runOn({ displayImage: { run: () => null }, openUrl: { run: () => null } });
    expect(() => requireHostFunctions(run.ctx, required)).not.toThrow();
  });

  it("names the function, the host, and the file", () => {
    const run = runOn({ displayImage: { run: () => null } });
    expect(() => requireHostFunctions(run.ctx, required)).toThrow(MissingHostFunctionError);
    expect(() => requireHostFunctions(run.ctx, required)).toThrow(
      "This program needs the host function openUrl, which the memory host does not provide. openUrl is declared in tools/docs.agency.",
    );
  });
});

describe("hostCall", () => {
  it("passes the arguments by name and returns the value", async () => {
    const seen: Record<string, unknown>[] = [];
    const run = runOn({
      displayImage: {
        run: (args) => {
          seen.push(args);
          return "shown";
        },
      },
    });
    expect(await hostCall(run, callOf({}))).toBe("shown");
    expect(seen).toEqual([{ path: "/tmp/chart.png" }]);
  });

  it("wraps the value in a success when the declaration returns a Result", async () => {
    const run = runOn({ displayImage: { run: () => null } });
    expect(await hostCall(run, callOf({ wrapsResult: true }))).toMatchObject({
      success: true,
      value: null,
    });
  });

  it("gives null for a function that returns nothing", async () => {
    const run = runOn({ displayImage: { run: () => undefined } });
    expect(await hostCall(run, callOf({}))).toBeNull();
  });

  it("lets a thrown error through", async () => {
    const run = runOn({
      displayImage: {
        run: () => {
          throw new Error("no window is open");
        },
      },
    });
    await expect(hostCall(run, callOf({}))).rejects.toThrow("no window is open");
  });

  it("hands the function a copy of the arguments, as JSON reads them", async () => {
    const original = { path: "/tmp/chart.png", when: new Date(0) };
    let received: Record<string, unknown> = {};
    const run = runOn({
      displayImage: {
        run: (args) => {
          received = args;
          return null;
        },
      },
    });
    await hostCall(run, callOf({ args: original }));
    expect(received).not.toBe(original);
    expect(received.when).toBe("1970-01-01T00:00:00.000Z");
  });

  it("refuses arguments that cannot be written as JSON", async () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const run = runOn({ displayImage: { run: () => null } });
    await expect(hostCall(run, callOf({ args: circular }))).rejects.toThrow(
      "The arguments of displayImage cannot be written as JSON",
    );
  });

  it("hands the function the run's signal", async () => {
    const controller = new AbortController();
    let received: AbortSignal | null = null;
    const run = runOn(
      {
        displayImage: {
          run: (_args, call) => {
            received = call.signal;
            return null;
          },
        },
      },
      controller.signal,
    );
    expect(await hostCall(run, callOf({}))).toBeNull();
    expect(received).toBe(controller.signal);
  });

  it("makes a call with an interrupt whose effect the declaration lists", async () => {
    const run = runOn({ openUrl: { interrupt: openInterrupt, run: () => "opened" } });
    const call = callOf({ name: "openUrl", effects: ["app::open"], entry: openInterrupt });
    expect(await hostCall(run, call)).toBe("opened");
  });

  it("refuses an interrupt whose effect the declaration does not list", async () => {
    let ran = false;
    const run = runOn({
      openUrl: {
        interrupt: openInterrupt,
        run: () => {
          ran = true;
          return null;
        },
      },
    });
    const call = callOf({ name: "openUrl", effects: [], entry: openInterrupt });
    await expect(hostCall(run, call)).rejects.toThrow("Add it: `raises <app::open>`.");
    expect(ran).toBe(false);
  });

  it("refuses a call whose interrupt changed while it was paused", async () => {
    let ran = false;
    const run = runOn({
      openUrl: {
        interrupt: openInterrupt,
        run: () => {
          ran = true;
          return null;
        },
      },
    });
    const pausedWithout = callOf({ name: "openUrl", effects: ["app::open"] });
    await expect(hostCall(run, pausedWithout)).rejects.toThrow("while this call was paused");
    expect(ran).toBe(false);
  });

  it("fails, naming the function, on a host that no longer provides it", async () => {
    await expect(hostCall(runOn({}), callOf({}))).rejects.toThrow(
      "This program needs the host function displayImage, which the memory host does not provide.",
    );
  });
});

describe("hostMissing", () => {
  it("names the function and the host", () => {
    expect(() => hostMissing(runOn({}).ctx, "displayImage")).toThrow(
      "This program needs the host function displayImage, which the memory host does not provide.",
    );
  });
});
