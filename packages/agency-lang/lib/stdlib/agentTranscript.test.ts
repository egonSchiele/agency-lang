import { describe, expect, it } from "vitest";
import { Checkpoint } from "../runtime/state/checkpointStore.js";
import { GlobalStore } from "../runtime/state/globalStore.js";
import { StateStack } from "../runtime/state/stateStack.js";
import { newObjectIds } from "../runtime/revivers/objectIds.js";
import { transcriptIn, withEntry } from "./agentTranscript.js";

const user = (content: string) => ({ role: "user" as const, content });
const assistant = (content: string) => ({ role: "assistant" as const, content });

describe("withEntry", () => {
  it("adds an entry to an existing list", () => {
    expect(withEntry([user("a")], assistant("b"))).toEqual([user("a"), assistant("b")]);
  });

  it("starts a list when the run has none", () => {
    expect(withEntry(null, user("new"))).toEqual([user("new")]);
  });

  it("adds nothing for an empty entry", () => {
    expect(withEntry([user("a")], assistant(""))).toEqual([user("a")]);
  });
});

describe("transcriptIn", () => {
  it("reads the list from a checkpoint written with object IDs", () => {
    const ids = newObjectIds();
    const globals = new GlobalStore();
    globals.set("__agentTranscript", "messages", [user("typed"), assistant("answered")]);
    const checkpoint = new Checkpoint({
      id: 0,
      nodeId: "main",
      moduleId: "agent.agency",
      scopeName: "main",
      stepPath: "0",
      label: null,
      pinned: false,
      stack: new StateStack().toJSON(ids),
      globals: globals.toTaggedJSON(ids),
    });
    expect(transcriptIn(checkpoint)).toEqual([user("typed"), assistant("answered")]);
  });
});
