// What a look at a log costs when most turns are skipped: a host asks for
// segments every 30 seconds with every turn it sent as `skipKeys`, so a
// skipped or old turn must not have each of its lines hashed.
import { afterEach, describe, expect, it, vi } from "vitest";

import * as ids from "./ids.js";
import { otlpSegments } from "./segments.js";
import { traceOf, twoTurnEvents } from "./testFixtures.js";

vi.mock("./ids.js", async (original) => {
  const actual = await original<typeof ids>();
  return { ...actual, rowIdOf: vi.fn(actual.rowIdOf) };
});

const options = { content: "none" as const, serviceName: "test" };

describe("otlpSegments' cost", () => {
  afterEach(() => {
    vi.mocked(ids.rowIdOf).mockClear();
  });

  it("hashes only the first line of a turn it leaves out", async () => {
    const events = twoTurnEvents();
    const trace = await traceOf(events);
    const [first, second] = otlpSegments(trace, options);
    const firstTurnLines = events.length - countSecondTurnLines(events);
    expect(firstTurnLines).toBeGreaterThan(1);
    vi.mocked(ids.rowIdOf).mockClear();
    const rest = otlpSegments(trace, { ...options, skipKeys: [first.key] });
    expect(rest.map((segment) => segment.key)).toEqual([second.key]);
    expect(vi.mocked(ids.rowIdOf)).toHaveBeenCalledTimes(1 + countSecondTurnLines(events));
  });

  it("hashes only the first line of a turn older than `since`", async () => {
    const events = twoTurnEvents();
    const trace = await traceOf(events);
    const [first] = otlpSegments(trace, options);
    vi.mocked(ids.rowIdOf).mockClear();
    otlpSegments(trace, { ...options, since: first.lastEventAt + 1 });
    expect(vi.mocked(ids.rowIdOf)).toHaveBeenCalledTimes(1 + countSecondTurnLines(events));
  });
});

/** The second turn starts at the second `agentStart` (its resume). */
function countSecondTurnLines(events: ReturnType<typeof twoTurnEvents>): number {
  const starts = events.flatMap((event, index) =>
    event.data.type === "agentStart" ? [index] : [],
  );
  return events.length - starts[1];
}
