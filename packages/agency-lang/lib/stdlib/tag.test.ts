import { describe, it, expect } from "vitest";
import { runInTestContext, type Run } from "../runtime/asyncContext.js";
import { RuntimeContext } from "../runtime/state/context.js";
import { ThreadStore } from "../runtime/state/threadStore.js";
import { setTagsAt, shadow, tagsAt } from "../runtime/state/shadowMetadata.js";
import { _tag, _setTags, _getTags, _redact, _removeTag, _removeAllTags } from "./tag.js";

function makeCtx() {
  return new RuntimeContext({
    statelogConfig: {
      host: "https://example.com",
      apiKey: "test-api-key",
      projectId: "test-project",
      debugMode: false,
      observability: true,
    },
    smoltalkDefaults: {},
    dirname: process.cwd(),
  });
}

// The functions read the current run, which is only current until the first
// await. So `body` is a plain function, and every call in it is made before
// anything is awaited.
async function inRun(body: (run: Run) => void): Promise<void> {
  const execCtx = await makeCtx().createExecutionContext({ runId: "r1" });
  runInTestContext(execCtx, execCtx.stateStack, new ThreadStore(), body);
}

/**
 * The frame of a `std::tag` function called with `value`, as `tag(value, …)`
 * in Agency code makes it. The helpers change the tags of its `value`
 * parameter. Returns the frame's arguments, where those tags are kept.
 */
function enterTagFunction(run: Run, value: unknown): Record<string, unknown> {
  const frame = run.stack.getNewState();
  frame.args.value = value;
  return frame.args;
}

describe("loading std::tag", () => {
  it("turns tag following on, before any tag is set", () => {
    expect(shadow.on).toBe(true);
  });
});

describe("the redact tag", () => {
  it("tag(x, 'redact', true) hides the value in the logs, as redact(x) does", async () => {
    await inRun((run) => {
      const args = enterTagFunction(run, "sk-1");
      _tag("sk-1", "redact", true);
      expect(tagsAt(args, "value")).toEqual({ redact: true });
      expect(run.globals.isRedacted("sk-1")).toBe(true);
    });
  });

  it("a string value of the tag is the label the logs show", async () => {
    await inRun((run) => {
      enterTagFunction(run, "sk-1");
      _tag("sk-1", "redact", "[KEY]");
      expect(run.globals.redactContainedStrings("sk-1")).toBe("[KEY]");
    });
  });

  it("setTags() with a redact tag hides the value too", async () => {
    await inRun((run) => {
      enterTagFunction(run, "sk-2");
      _setTags("sk-2", { source: "env", redact: true });
      expect(run.globals.isRedacted("sk-2")).toBe(true);
    });
  });

  it("another tag hides nothing", async () => {
    await inRun((run) => {
      enterTagFunction(run, "plain");
      _tag("plain", "source", "env");
      expect(run.globals.isRedacted("plain")).toBe(false);
    });
  });
});

describe("std::tag TS helpers change the parameter of the function that called them", () => {
  it("tag sets one tag, and getTags reads the parameter's tags", async () => {
    await inRun((run) => {
      const args = enterTagFunction(run, "Rome");
      _tag("Rome", "kind", "capital");
      expect(tagsAt(args, "value")).toEqual({ kind: "capital" });
      expect(_getTags("Rome")).toEqual({ kind: "capital" });
    });
  });

  it("the tags an argument arrived with are kept", async () => {
    await inRun((run) => {
      const args = enterTagFunction(run, "Rome");
      setTagsAt(args, "value", { source: "guide" });
      _tag("Rome", "kind", "capital");
      expect(_getTags("Rome")).toEqual({ source: "guide", kind: "capital" });
    });
  });

  it("setTags merges with the tags already there", async () => {
    await inRun((run) => {
      const args = enterTagFunction(run, "Rome");
      setTagsAt(args, "value", { a: 1 });
      _setTags("Rome", { b: 2 });
      expect(tagsAt(args, "value")).toEqual({ a: 1, b: 2 });
    });
  });

  it("removeTag removes one tag and leaves the rest", async () => {
    await inRun((run) => {
      const args = enterTagFunction(run, "Rome");
      setTagsAt(args, "value", { a: 1, b: 2 });
      _removeTag("Rome", "a");
      expect(tagsAt(args, "value")).toEqual({ b: 2 });
    });
  });

  it("removeAllTags leaves the parameter with none", async () => {
    await inRun((run) => {
      const args = enterTagFunction(run, "Rome");
      setTagsAt(args, "value", { a: 1, b: 2 });
      _removeAllTags("Rome");
      expect(_getTags("Rome")).toEqual({});
    });
  });

  it("redact() sets the redact tag and adds the value to the scrub list", async () => {
    await inRun((run) => {
      const args = enterTagFunction(run, "sk-3");
      _redact("sk-3");
      expect(tagsAt(args, "value")).toEqual({ redact: true });
      expect(run.globals.isRedacted("sk-3")).toBe(true);
    });
  });

  it("redact() with a label keeps the label in both places", async () => {
    await inRun((run) => {
      const args = enterTagFunction(run, "sk-4");
      _redact("sk-4", "[KEY]");
      expect(tagsAt(args, "value")).toEqual({ redact: "[KEY]" });
      expect(run.globals.redactContainedStrings("sk-4")).toBe("[KEY]");
    });
  });

  it("two calls with equal values do not share tags", async () => {
    await inRun((run) => {
      enterTagFunction(run, "same");
      _tag("same", "first", true);
      enterTagFunction(run, "same");
      expect(_getTags("same")).toEqual({});
    });
  });

  it("getTags returns a copy, not the stored record", async () => {
    await inRun((run) => {
      const args = enterTagFunction(run, "Rome");
      _tag("Rome", "kind", "capital");
      _getTags("Rome").kind = "changed";
      expect(tagsAt(args, "value")).toEqual({ kind: "capital" });
    });
  });
});

describe("std::tag TS helpers, outside a run", () => {
  it("throw, because there is no run to read the parameter from", () => {
    expect(() => _tag("x", "kind", "text")).toThrow();
  });
});
