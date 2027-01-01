import { describe, it, expect } from "vitest";
import { runInTestContext, type Run } from "../runtime/asyncContext.js";
import { RuntimeContext } from "../runtime/state/context.js";
import { ThreadStore } from "../runtime/state/threadStore.js";
import { secretMarkOf, secretTags, setTagsAt, tagsAt } from "../runtime/state/shadowMetadata.js";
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

/** Point the next calls at the variable `name` held in `locals`, the way
 *  the compiler does for `tag(name, ...)`. */
function aim(run: Run, locals: object, name: string): void {
  run.tagPass = { subject: [locals, name] };
}

describe("the redact tag", () => {
  it("tag(x, 'redact', true) hides the value in the logs, as redact(x) does", async () => {
    await inRun((run) => {
      const locals = { key: "sk-1" };
      aim(run, locals, "key");
      expect(_tag("sk-1", "redact", true)).toEqual({ redact: true });
      expect(run.globals.isRedacted("sk-1")).toBe(true);
    });
  });

  it("a string value of the tag is the label the logs show", async () => {
    await inRun((run) => {
      const locals = { key: "sk-1" };
      aim(run, locals, "key");
      _tag("sk-1", "redact", "[KEY]");
      expect(run.globals.redactContainedStrings("sk-1")).toBe("[KEY]");
    });
  });

  it("setTags() with a redact tag hides the value too", async () => {
    await inRun((run) => {
      const locals = { key: "sk-2" };
      aim(run, locals, "key");
      _setTags("sk-2", { source: "env", redact: true });
      expect(run.globals.isRedacted("sk-2")).toBe(true);
    });
  });

  it("another tag hides nothing", async () => {
    await inRun((run) => {
      const locals = { key: "sk-3" };
      aim(run, locals, "key");
      _tag("sk-3", "source", "env");
      expect(run.globals.isRedacted("sk-3")).toBe(false);
    });
  });
});

describe("std::tag TS helpers, with no variable to change", () => {
  it("a call that changes tags is an error, and names the function", async () => {
    await inRun(() => {
      expect(() => _tag("secret", "color", "blue")).toThrow("tag() needs a variable");
      expect(() => _setTags("secret", { a: 1 })).toThrow("setTags() needs a variable");
      expect(() => _removeTag("secret", "a")).toThrow("removeTag() needs a variable");
      expect(() => _removeAllTags("secret")).toThrow("removeAllTags() needs a variable");
    });
  });

  it("getTags() reads an empty location", async () => {
    await inRun(() => {
      expect(_getTags("secret")).toEqual({});
    });
  });

  it("redact() still adds the value to the run's scrub list", async () => {
    await inRun((run) => {
      expect(_redact("sk-1")).toEqual({ redact: true });
      expect(run.globals.isRedacted("sk-1")).toBe(true);
    });
  });
});

describe("std::tag TS helpers, changing the caller's variable", () => {
  it("tag then getTags read the same variable", async () => {
    await inRun((run) => {
      const locals = { first: "Paris" };
      aim(run, locals, "first");
      expect(_tag(locals.first, "source", "guide")).toEqual({ source: "guide" });
      expect(_getTags(locals.first)).toEqual({ source: "guide" });
      expect(tagsAt(locals, "first")).toEqual({ source: "guide" });
    });
  });

  it("setTags merges with the tags already there", async () => {
    await inRun((run) => {
      const locals = { first: "Paris" };
      aim(run, locals, "first");
      _tag(locals.first, "source", "guide");
      expect(_setTags(locals.first, { a: 1, b: 2 })).toEqual({ source: "guide", a: 1, b: 2 });
      expect(_setTags(locals.first, { a: 5 })).toEqual({ source: "guide", a: 5, b: 2 });
    });
  });

  it("removeTag removes one tag and returns the rest", async () => {
    await inRun((run) => {
      const locals = { first: "Paris" };
      aim(run, locals, "first");
      _setTags(locals.first, { a: 1, b: 2 });
      expect(_removeTag(locals.first, "a")).toEqual({ b: 2 });
      expect(_removeTag(locals.first, "missing")).toEqual({ b: 2 });
      expect(_getTags(locals.first)).toEqual({ b: 2 });
      expect(_removeTag(locals.first, "b")).toEqual({});
      expect(tagsAt(locals, "first")).toBeUndefined();
    });
  });

  it("removeAllTags leaves the variable with none", async () => {
    await inRun((run) => {
      const locals = { first: "Paris" };
      aim(run, locals, "first");
      _setTags(locals.first, { a: 1, b: 2 });
      expect(_removeAllTags(locals.first)).toEqual({});
      expect(_getTags(locals.first)).toEqual({});
      expect(tagsAt(locals, "first")).toBeUndefined();
    });
  });

  it("redact() sets the redact tag and adds the value to the scrub list", async () => {
    await inRun((run) => {
      const locals = { apiKey: "sk-1" };
      aim(run, locals, "apiKey");
      expect(_redact(locals.apiKey)).toEqual({ redact: true });
      expect(_getTags(locals.apiKey)).toEqual({ redact: true });
      expect(run.globals.isRedacted("sk-1")).toBe(true);
      expect(run.globals.redactionReplacement("sk-1")).toBe("[REDACTED]");
    });
  });

  it("redact() with a label keeps the label in both places", async () => {
    await inRun((run) => {
      const locals = { apiKey: "sk-2" };
      aim(run, locals, "apiKey");
      expect(_redact(locals.apiKey, "[api key]")).toEqual({ redact: "[api key]" });
      expect(run.globals.redactionReplacement("sk-2")).toBe("[api key]");
    });
  });

  it("redact() marks an object, and tags the variable that holds it", async () => {
    await inRun((run) => {
      const locals = { creds: { pass: "hunter2" } };
      aim(run, locals, "creds");
      expect(_redact(locals.creds)).toEqual({ redact: true });
      expect(run.globals.isRedacted(locals.creds)).toBe(true);
      expect(run.globals.isRedacted({ pass: "hunter2" })).toBe(false);
    });
  });

  it("two variables that hold equal strings do not share tags", async () => {
    await inRun((run) => {
      const locals = { first: "Paris", second: "Paris" };
      aim(run, locals, "first");
      _tag(locals.first, "source", "guide");
      aim(run, locals, "second");
      expect(_getTags(locals.second)).toEqual({});
      _tag(locals.second, "source", "map");
      aim(run, locals, "first");
      expect(_getTags(locals.first)).toEqual({ source: "guide" });
    });
  });

  it("the same name in two records is two variables", async () => {
    await inRun((run) => {
      const mine = { city: "Paris" };
      const yours = { city: "Paris" };
      aim(run, mine, "city");
      _tag(mine.city, "source", "guide");
      aim(run, yours, "city");
      expect(_getTags(yours.city)).toEqual({});
    });
  });

  it("returns a copy, not the stored record", async () => {
    await inRun((run) => {
      const locals = { first: "Paris" };
      aim(run, locals, "first");
      _tag(locals.first, "a", 1);
      const tags = _getTags(locals.first);
      tags["a"] = 999;
      expect(_getTags(locals.first)).toEqual({ a: 1 });
    });
  });
});

describe("std::tag TS helpers, on a variable that holds a secret", () => {
  const MARK = { module: "m", name: "KEY" };

  function secretLocals(run: Run): { key: string } {
    const locals = { key: "sk-1" };
    setTagsAt(locals, "key", secretTags(MARK));
    aim(run, locals, "key");
    return locals;
  }

  it("getTags does not show the mark", async () => {
    await inRun((run) => {
      const locals = secretLocals(run);
      expect(_getTags(locals.key)).toEqual({});
      expect(secretMarkOf(tagsAt(locals, "key"))).toEqual(MARK);
    });
  });

  it("tag adds a tag beside the mark, and getTags shows only the tag", async () => {
    await inRun((run) => {
      const locals = secretLocals(run);
      expect(_tag(locals.key, "a", 1)).toEqual({ a: 1 });
      expect(_getTags(locals.key)).toEqual({ a: 1 });
      expect(secretMarkOf(tagsAt(locals, "key"))).toEqual(MARK);
    });
  });

  it("removeAllTags removes the tags and leaves the mark in place", async () => {
    await inRun((run) => {
      const locals = secretLocals(run);
      _tag(locals.key, "a", 1);
      expect(_removeAllTags(locals.key)).toEqual({});
      expect(_getTags(locals.key)).toEqual({});
      expect(secretMarkOf(tagsAt(locals, "key"))).toEqual(MARK);
    });
  });

  it("removeTag of an ordinary tag leaves the mark in place", async () => {
    await inRun((run) => {
      const locals = secretLocals(run);
      _tag(locals.key, "a", 1);
      expect(_removeTag(locals.key, "a")).toEqual({});
      expect(secretMarkOf(tagsAt(locals, "key"))).toEqual(MARK);
    });
  });

  it("the mark's name cannot be set or removed as a tag", async () => {
    await inRun((run) => {
      const locals = secretLocals(run);
      expect(() => _tag(locals.key, "__secret", 1)).toThrow(/reserved/);
      expect(() => _setTags(locals.key, { __secret: 1 })).toThrow(/reserved/);
      expect(() => _removeTag(locals.key, "__secret")).toThrow(/reserved/);
      expect(secretMarkOf(tagsAt(locals, "key"))).toEqual(MARK);
    });
  });
});

describe("std::tag TS helpers, outside a run", () => {
  it("throw, because there is no run to read the variable from", () => {
    expect(() => _tag("x", "a", 1)).toThrow();
    expect(() => _getTags("x")).toThrow();
  });
});
