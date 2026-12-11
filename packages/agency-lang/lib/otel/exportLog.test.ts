import { describe, expect, it } from "vitest";

import { openedOf } from "@/logsRead/read.js";

import { exportTraces, type ExportDeps } from "./exportLog.js";
import type { SendOutcome } from "./send.js";
import { traceOf, twoTurnEvents } from "./testFixtures.js";

const destination = { endpoint: "https://example.com/v1/traces", headers: {} };
const options = { content: "full" as const, serviceName: "test" };

function deps(outcomes: SendOutcome[]): ExportDeps & { waits: number[]; sends: number } {
  const state = { waits: [] as number[], sends: 0 };
  return {
    get waits() {
      return state.waits;
    },
    get sends() {
      return state.sends;
    },
    send: async () => {
      state.sends++;
      return outcomes.shift() ?? { kind: "sent", rejectedSpans: 0 };
    },
    wait: async (ms) => {
      state.waits.push(ms);
    },
  };
}

async function traces() {
  return [openedOf(await traceOf(twoTurnEvents())).source];
}

describe("exportTraces", () => {
  it("sends every turn of every trace", async () => {
    const fake = deps([]);
    const outcomes = await exportTraces({
      traces: await traces(),
      destination,
      options,
      deps: fake,
    });
    expect(outcomes).toEqual([{ traceId: "T", turns: 2 }]);
    expect(fake.sends).toBe(2);
  });

  it("waits and tries again, at most a minute at a time", async () => {
    const fake = deps([
      { kind: "retry", afterMs: 5000, reason: "busy" },
      { kind: "retry", afterMs: 600_000, reason: "busy" },
    ]);
    const outcomes = await exportTraces({
      traces: await traces(),
      destination,
      options,
      deps: fake,
    });
    expect(outcomes).toEqual([{ traceId: "T", turns: 2 }]);
    expect(fake.waits).toEqual([5000, 60_000]);
  });

  it("gives up on a turn after three retries", async () => {
    const busy: SendOutcome = { kind: "retry", afterMs: 1, reason: "HTTP 503: down" };
    const fake = deps([busy, busy, busy, busy]);
    const outcomes = await exportTraces({
      traces: await traces(),
      destination,
      options,
      deps: fake,
    });
    expect(outcomes[0].problem).toContain("HTTP 503: down");
    expect(fake.waits).toHaveLength(3);
  });

  it("stops the export when the backend stays busy, so the next trace doesn't wait too", async () => {
    const busy: SendOutcome = { kind: "retry", afterMs: 1, reason: "HTTP 503: down" };
    const fake = deps([busy, busy, busy, busy]);
    const outcomes = await exportTraces({
      traces: [...(await traces()), ...(await traces())],
      destination,
      options,
      deps: fake,
    });
    expect(fake.sends).toBe(4);
    expect(outcomes[1].problem).toContain("not sent");
  });

  it("stops at a refusal and sends nothing after it", async () => {
    const fake = deps([{ kind: "refused", status: 401, reason: "HTTP 401: no" }]);
    const outcomes = await exportTraces({
      traces: [...(await traces()), ...(await traces())],
      destination,
      options,
      deps: fake,
    });
    expect(outcomes[0]).toMatchObject({ turns: 0, problem: "refused: HTTP 401: no" });
    expect(outcomes[1].problem).toContain("not sent");
    expect(fake.sends).toBe(1);
  });

  it("goes on past a turn the backend can't take, and says which", async () => {
    const fake = deps([{ kind: "rejected", status: 413, reason: "HTTP 413: too big" }]);
    const outcomes = await exportTraces({
      traces: await traces(),
      destination,
      options,
      deps: fake,
    });
    expect(outcomes).toEqual([{ traceId: "T", turns: 1, problem: "not taken: HTTP 413: too big" }]);
    expect(fake.sends).toBe(2);
    expect(fake.waits).toEqual([]);
  });
});
