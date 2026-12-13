import { describe, it, expect } from "vitest";
import * as smoltalk from "smoltalk";
import { MessageThread } from "./state/messageThread.js";
import { labelOf } from "./state/messageMetadata.js";
import {
  declaredHiddenTools,
  recordToolChange,
  shownToolNames,
  syncShownTools,
} from "./hiddenTools.js";
import type { Tool } from "./promptRequest.js";

const on = (...names: string[]) => ({ added: names, removed: [] });
const off = (...names: string[]) => ({ added: [], removed: names });

function changeAt(thread: MessageThread, index: number): smoltalk.ToolChange | undefined {
  return (thread.getMessages()[index] as any).toolChange;
}

describe("shownToolNames", () => {
  it("is empty for a thread with no changes", () => {
    expect(shownToolNames(new MessageThread([smoltalk.userMessage("hi")]))).toEqual([]);
  });

  it("follows the changes in order", () => {
    const thread = new MessageThread([
      smoltalk.userMessage("a", { toolChange: on("runOn", "startMachine") }),
      smoltalk.assistantMessage("ok"),
      smoltalk.userMessage("b", { toolChange: off("runOn") }),
    ]);
    expect(shownToolNames(thread)).toEqual(["startMachine"]);
  });

  it("is empty after a switch on and a switch off", () => {
    const thread = new MessageThread([
      smoltalk.userMessage("a", { toolChange: on("runOn") }),
      smoltalk.toolMessage("r", { tool_call_id: "c1", name: "x", toolChange: off("runOn") }),
    ]);
    expect(shownToolNames(thread)).toEqual([]);
  });
});

describe("declaredHiddenTools", () => {
  const catalog: Tool[] = ["runOn", "startMachine"].map((name) => ({ name, schema: {} }));
  const declaredNames = (thread: MessageThread, offeredNames: string[]) =>
    declaredHiddenTools(thread, offeredNames, catalog).map((tool) => tool.name);

  it("keeps a catalog tool that was never switched on", () => {
    const thread = new MessageThread([smoltalk.userMessage("go")]);
    expect(declaredNames(thread, ["note"])).toEqual(["runOn", "startMachine"]);
  });

  it("keeps a tool that is on and offered", () => {
    const thread = new MessageThread([smoltalk.userMessage("go", { toolChange: on("runOn") })]);
    expect(declaredNames(thread, ["note", "runOn"])).toEqual(["runOn", "startMachine"]);
  });

  it("leaves out a tool that is on and not offered", () => {
    const thread = new MessageThread([smoltalk.userMessage("go", { toolChange: on("runOn") })]);
    expect(declaredNames(thread, ["note"])).toEqual(["startMachine"]);
  });

  it("keeps a tool that an older thread switched on and then off", () => {
    const thread = new MessageThread([
      smoltalk.userMessage("a", { toolChange: on("runOn") }),
      smoltalk.assistantMessage("ok"),
      smoltalk.userMessage("b", { toolChange: off("runOn") }),
    ]);
    expect(declaredNames(thread, ["note"])).toEqual(["runOn", "startMachine"]);
  });
});

describe("recordToolChange", () => {
  it("puts the change on the last tool result after a round", () => {
    const thread = new MessageThread([
      smoltalk.userMessage("go"),
      smoltalk.assistantMessage("", { toolCalls: [] }),
      smoltalk.toolMessage("r", { tool_call_id: "c1", name: "x" }),
    ]);
    expect(recordToolChange(thread, on("runOn"))).toBe(true);
    expect(changeAt(thread, 2)).toEqual(on("runOn"));
    expect(changeAt(thread, 0)).toBeUndefined();
  });

  it("passes over a message that expires", () => {
    const thread = new MessageThread([smoltalk.userMessage("go")]);
    thread.push(smoltalk.userMessage("retry note"), null, { at: "request", key: "k" });
    recordToolChange(thread, on("runOn"));
    expect(changeAt(thread, 0)).toEqual(on("runOn"));
    expect(changeAt(thread, 1)).toBeUndefined();
  });

  it("combines with a change the message already carries, and keeps its label", () => {
    const thread = new MessageThread();
    thread.push(smoltalk.userMessage("go", { toolChange: on("runOn") }), "the prompt");
    recordToolChange(thread, { added: ["listIssues"], removed: ["runOn"] });
    expect(changeAt(thread, 0)).toEqual(on("listIssues"));
    expect(labelOf(thread.getMessages()[0])).toBe("the prompt");
  });

  it("replaces the message instead of changing it in place", () => {
    const prompt = smoltalk.userMessage("go");
    const thread = new MessageThread([prompt]);
    recordToolChange(thread, on("runOn"));
    expect(prompt.toolChange).toBeUndefined();
  });
});

describe("syncShownTools", () => {
  it("switches on the offered tools that are in the catalog, once", () => {
    const thread = new MessageThread([smoltalk.userMessage("go")]);
    expect(syncShownTools(thread, ["note", "runOn"], ["runOn", "startMachine"])).toBe(true);
    expect(changeAt(thread, 0)).toEqual(on("runOn"));
    // A request step that runs again finds the names already on.
    expect(syncShownTools(thread, ["note", "runOn"], ["runOn", "startMachine"])).toBe(false);
    expect(changeAt(thread, 0)).toEqual(on("runOn"));
  });

  it("records no change when a tool that is on leaves the offered list", () => {
    const thread = new MessageThread([
      smoltalk.userMessage("go", { toolChange: on("runOn") }),
      smoltalk.assistantMessage("ok"),
      smoltalk.userMessage("again"),
    ]);
    expect(syncShownTools(thread, ["note"], ["runOn", "startMachine"])).toBe(false);
    expect(changeAt(thread, 2)).toBeUndefined();
    expect(shownToolNames(thread)).toEqual(["runOn"]);
  });
});
