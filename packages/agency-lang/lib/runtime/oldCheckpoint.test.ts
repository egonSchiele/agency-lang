import { describe, expect, it } from "vitest";
import { _checkpointFitsThisCode } from "../stdlib/agentReplSession.js";
import { AgencyFunction } from "./agencyFunction.js";
import { makeCheckpoint } from "./checkpointTestHelpers.js";
import { assertCanRestore, canRestore } from "./oldCheckpoint.js";
import { Checkpoint } from "./state/checkpointStore.js";

const rawCopy = { __agencyFunction: true, name: "search", module: "agent.agency", params: [] };

/** The fixture sets no format, as an older version saved none. */
const older = (locals: Record<string, unknown>): Checkpoint => makeCheckpoint(locals);

describe("a checkpoint from an older version", () => {
  it("is refused when it holds a function's fields without the function", () => {
    const checkpoint = older({ tools: [{ inner: rawCopy }] });
    expect(canRestore(checkpoint)).toBe(false);
    expect(() => assertCanRestore(checkpoint)).toThrow(
      "This run was saved by an older version of Agency and holds a function that cannot be " +
        "restored. Start a new run, or resume this one with the version of Agency that saved it.",
    );
  });

  it("is refused when the copy is in a global", () => {
    const checkpoint = older({});
    checkpoint.globals.store = { mod: { search: rawCopy } };
    expect(canRestore(checkpoint)).toBe(false);
  });

  // `map(names) as name { ... }` passes the block to `map` as `func`.
  it("is refused when it paused inside a block, which is a function in an argument", () => {
    const checkpoint = older({ names: ["a", "b"] });
    checkpoint.stack.stack[0].args = { arr: ["a", "b"], func: { ...rawCopy, name: "__block_0" } };
    expect(canRestore(checkpoint)).toBe(false);
  });

  it("can be restored when its functions are references or still live", () => {
    const reference = { __nativeType: "FunctionRef", name: "search", module: "agent.agency" };
    expect(canRestore(older({ reference, note: "text", nothing: null }))).toBe(true);
    const live = older({});
    live.stack.stack[0].locals.search = new AgencyFunction({
      name: "search",
      module: "agent.agency",
      fn: () => null,
      params: [],
      toolDefinition: null,
    });
    expect(canRestore(live)).toBe(true);
  });

  it("makes a saved agent session unusable, so the agent says so and starts fresh", () => {
    expect(_checkpointFitsThisCode(older({ search: rawCopy }).toJSON())).toBe(false);
    expect(_checkpointFitsThisCode(older({ note: "text" }).toJSON())).toBe(true);
  });
});

it("a new checkpoint may hold such a record, which is a program's own data", () => {
  const json = { ...older({ record: rawCopy }).toJSON(), format: 1 };
  const checkpoint = Checkpoint.fromJSON(JSON.parse(JSON.stringify(json)))!;
  expect(checkpoint.format).toBe(1);
  expect(canRestore(checkpoint)).toBe(true);
});
