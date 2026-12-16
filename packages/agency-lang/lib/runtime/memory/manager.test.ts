import { describe, it as baseIt, expect, vi, beforeEach, afterEach } from "vitest";
import { userMessage, assistantMessage, systemMessage, toolMessage } from "smoltalk";
import { MemoryManager } from "./manager.js";
import { FileMemoryStore } from "./store.js";
import { nodeHost } from "../../host/node/nodeHost.js";
import { memoryHost } from "../../host/memoryHost.js";

const files = nodeHost().files;
import { StatelogClient } from "../../statelogClient.js";
import { agency } from "../agency.js";
import { RuntimeContext } from "../state/context.js";
import { StateStack } from "../state/stateStack.js";
import { ThreadStore } from "../state/threadStore.js";
import { runInTestContext, type Run } from "../asyncContext.js";
import { asRootRun, testRun } from "../__tests__/testHelpers.js";
import { CostGuard, isGuardExceededError } from "../guard.js";
import { safeDeleteDirectoryWithin } from "../../utils.js";
import { _resolveLocalEmbeddingModel } from "../../stdlib/localModels.js";

vi.mock("../../stdlib/localModels.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../stdlib/localModels.js")>();
  return {
    ...actual,
    _resolveLocalEmbeddingModel: vi.fn(async (provider: string, value: string) =>
      provider === "llama-cpp" && !value.endsWith(".gguf") ? `/models/${value}.Q4_K_M.gguf` : value,
    ),
  };
});
import type { GraphState } from "../types.js";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

// Builds a minimal LLMClient mock. `text` is a vi.fn() so tests can
// override the next return value with `mockResolvedValueOnce`. The
// underlying value MUST match the smoltalk PromptResult shape — we
// wrap it in `{ success: true, value: { output, ... } }` so the
// MemoryManager's _text() helper unwraps cleanly. `embed` returns a
// stable 3-d vector. `textStream` is a no-op generator (memory never
// uses streaming).
function mockLlmClient() {
  const textFn = vi.fn();
  // Default: empty extraction result — most tests override this anyway.
  textFn.mockResolvedValue(
    wrapTextResult(JSON.stringify({ entities: [], relations: [], expirations: [] })),
  );
  return {
    text: textFn,
    textStream: async function* () {},
    embed: vi.fn().mockResolvedValue({
      success: true,
      value: { embeddings: [[0.1, 0.2, 0.3]], model: "mock-embed" },
    }),
  };
}

function makeEmbedCtx() {
  return new RuntimeContext<GraphState>({
    statelogConfig: { host: "", apiKey: "", projectId: "", debugMode: false, observability: false },
    smoltalkDefaults: {},
    dirname: "/project",
  });
}

// Every manager method takes the run it charges, so each test body runs in
// a frame and passes `testRun()`. The frame has a real context, because the
// charge goes into its usage meter.
const it = (name: string, fn: () => unknown, timeout?: number) =>
  baseIt(
    name,
    () => {
      const ctx = makeEmbedCtx();
      return runInTestContext(ctx, ctx.stateStack, new ThreadStore(), asRootRun(fn));
    },
    timeout,
  );

function wrapTextResult(output: string) {
  return {
    success: true,
    value: {
      output,
      toolCalls: [],
      model: "mock",
      usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, totalTokens: 0 },
      cost: { inputCost: 0, outputCost: 0, totalCost: 0, currency: "USD" },
    },
  };
}

describe("MemoryManager", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "memory-mgr-test-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("defaults to 'default' memoryId", () => {
    const store = new FileMemoryStore(files, tmpDir);
    const manager = new MemoryManager({
      store,
      config: { dir: tmpDir, embeddings: { model: "text-embedding-3-small" } },
      llmClient: mockLlmClient(),
    });
    expect(manager.getMemoryId(testRun())).toBe("default");
  });

  // The run's host holds the API keys, the same as for an llm() call: a
  // page's keys arrive on the host it passes to the node, after the
  // defaults were baked. A key in the defaults wins over the host's.
  it("sends the run's host's keys with its text and embed calls", async () => {
    const client = mockLlmClient();
    const manager = new MemoryManager({
      store: new FileMemoryStore(files, tmpDir),
      config: { dir: tmpDir, embeddings: { model: "text-embedding-3-small" } },
      llmClient: client,
      smoltalkDefaults: { apiKey: { openAi: "o-baked", google: "" } },
    });
    const ctx = new RuntimeContext<GraphState>({
      statelogConfig: {
        host: "",
        apiKey: "",
        projectId: "",
        debugMode: false,
        observability: false,
      },
      smoltalkDefaults: {},
      dirname: "/project",
      host: memoryHost({ variables: { GEMINI_API_KEY: "g-host", OPENAI_API_KEY: "o-host" } }),
    });
    await runInTestContext(ctx, ctx.stateStack, new ThreadStore(), async (run) => {
      await (manager as any)._embed(run, "hello");
      await (manager as any)._text(run, "hello");
    });
    const expected = { openAi: "o-baked", google: "g-host" };
    expect((client.embed as any).mock.calls[0][1].apiKey).toEqual(expected);
    expect((client.text as any).mock.calls[0][0].apiKey).toEqual(expected);
  });

  it("refuses a text or embed call on a host without the llm capability", async () => {
    const client = mockLlmClient();
    const manager = new MemoryManager({
      store: new FileMemoryStore(files, tmpDir),
      config: { dir: tmpDir, embeddings: { model: "text-embedding-3-small" } },
      llmClient: client,
    });
    const ctx = new RuntimeContext<GraphState>({
      statelogConfig: {
        host: "",
        apiKey: "",
        projectId: "",
        debugMode: false,
        observability: false,
      },
      smoltalkDefaults: {},
      dirname: "/project",
      host: memoryHost({ capabilities: ["fileRead", "fileWrite", "network", "env", "terminal"] }),
    });
    const message = "memory needs the llm capability, which the memory host does not have.";
    await expect(
      runInTestContext(ctx, ctx.stateStack, new ThreadStore(), (run) =>
        (manager as any)._embed(run, "hello"),
      ),
    ).rejects.toThrow(message);
    await expect(
      runInTestContext(ctx, ctx.stateStack, new ThreadStore(), (run) =>
        (manager as any)._text(run, "hello"),
      ),
    ).rejects.toThrow(message);
    expect(client.embed).not.toHaveBeenCalled();
    expect(client.text).not.toHaveBeenCalled();
  });

  it("accounts a priced embedding that returns no vectors, then throws the no-vector error", async () => {
    const pricedEmpty = {
      success: true,
      value: {
        embeddings: [],
        model: "mock-embed",
        costEstimate: {
          inputCost: 0,
          outputCost: 0.5,
          cachedInputCost: 0,
          cacheCreationInputCost: 0,
          hostedToolsCost: 0,
          totalCost: 0.5,
          currency: "USD",
        },
        tokenUsage: {
          inputTokens: 4,
          outputTokens: 0,
          cachedInputTokens: 0,
          cacheCreationInputTokens: 0,
          totalTokens: 4,
        },
      },
    };
    const client = mockLlmClient();
    (client.embed as any).mockResolvedValue(pricedEmpty);
    const manager = new MemoryManager({
      store: new FileMemoryStore(files, tmpDir),
      config: { dir: tmpDir, embeddings: { model: "text-embedding-3-small" } },
      llmClient: client,
    });
    const ctx = makeEmbedCtx();
    // The provider charged us even though it returned no vectors: usage is
    // accounted (guards + meter), then the structural no-vector error is thrown.
    await expect(
      runInTestContext(ctx, ctx.stateStack, new ThreadStore(), async (run) =>
        (manager as any)._embed(run, "hello"),
      ),
    ).rejects.toThrow(/no vectors/);
    expect(ctx.stateStack.localCost).toBeCloseTo(0.5);
    const usage = ctx.invocationUsage.snapshot();
    expect(usage.cost.totalCost).toBeCloseTo(0.5);
    expect(usage.entries.some((entry) => entry.kind === "embedding")).toBe(true);
  });

  it("lets a guard trip win over the no-vector error for a priced empty embedding", async () => {
    const pricedEmpty = {
      success: true,
      value: {
        embeddings: [],
        model: "mock-embed",
        costEstimate: {
          inputCost: 0,
          outputCost: 0.5,
          cachedInputCost: 0,
          cacheCreationInputCost: 0,
          hostedToolsCost: 0,
          totalCost: 0.5,
          currency: "USD",
        },
        tokenUsage: {
          inputTokens: 4,
          outputTokens: 0,
          cachedInputTokens: 0,
          cacheCreationInputTokens: 0,
          totalTokens: 4,
        },
      },
    };
    const client = mockLlmClient();
    (client.embed as any).mockResolvedValue(pricedEmpty);
    const manager = new MemoryManager({
      store: new FileMemoryStore(files, tmpDir),
      config: { dir: tmpDir, embeddings: { model: "text-embedding-3-small" } },
      llmClient: client,
    });
    const ctx = makeEmbedCtx();
    ctx.stateStack.guards.push(new CostGuard(0.1));
    let caught: unknown;
    await runInTestContext(ctx, ctx.stateStack, new ThreadStore(), async (run) => {
      try {
        await (manager as any)._embed(run, "hello");
      } catch (err) {
        caught = err;
      }
    });
    expect(isGuardExceededError(caught)).toBe(true);
  });

  it("sets memoryId", () => {
    const store = new FileMemoryStore(files, tmpDir);
    const manager = new MemoryManager({
      store,
      config: { dir: tmpDir, embeddings: { model: "text-embedding-3-small" } },
      llmClient: mockLlmClient(),
    });
    manager.setMemoryId(testRun(), "user-123");
    expect(manager.getMemoryId(testRun())).toBe("user-123");
  });

  it("lazily initializes on first operation", async () => {
    const store = new FileMemoryStore(files, tmpDir);
    const manager = new MemoryManager({
      store,
      config: { dir: tmpDir, embeddings: { model: "text-embedding-3-small" } },
      llmClient: mockLlmClient(),
    });
    expect(manager.isInitialized(testRun())).toBe(false);
    await manager.remember(testRun(), "Mom likes pottery");
    expect(manager.isInitialized(testRun())).toBe(true);
  });

  it("persists graph on save", async () => {
    const store = new FileMemoryStore(files, tmpDir);
    const client = mockLlmClient();
    client.text.mockResolvedValue(
      wrapTextResult(
        JSON.stringify({
          entities: [{ name: "Mom", type: "person", observations: ["Likes pottery"] }],
          relations: [],
          expirations: [],
        }),
      ),
    );
    const manager = new MemoryManager({
      store,
      config: { dir: tmpDir, embeddings: { model: "text-embedding-3-small" } },
      llmClient: client,
    });
    await manager.remember(testRun(), "Mom likes pottery");
    await manager.save();

    const manager2 = new MemoryManager({
      store,
      config: { dir: tmpDir, embeddings: { model: "text-embedding-3-small" } },
      llmClient: mockLlmClient(),
    });
    await manager2.init(testRun());
    const entities = manager2.getGraph(testRun()).getEntities();
    expect(entities).toHaveLength(1);
    expect(entities[0].name).toBe("Mom");
  });

  it("caches per memoryId — switching id keeps both in memory", async () => {
    const store = new FileMemoryStore(files, tmpDir);
    const client = mockLlmClient();
    client.text.mockImplementation(async (config: any) => {
      const prompt = config?.messages?.[0]?.content ?? "";
      if (prompt.includes("Alice")) {
        return wrapTextResult(
          JSON.stringify({
            entities: [{ name: "Alice", type: "person", observations: ["a fact"] }],
            relations: [],
            expirations: [],
          }),
        );
      }
      if (prompt.includes("Bob")) {
        return wrapTextResult(
          JSON.stringify({
            entities: [{ name: "Bob", type: "person", observations: ["b fact"] }],
            relations: [],
            expirations: [],
          }),
        );
      }
      return wrapTextResult(JSON.stringify({ entities: [], relations: [], expirations: [] }));
    });
    const manager = new MemoryManager({
      store,
      config: { dir: tmpDir, embeddings: { model: "text-embedding-3-small" } },
      llmClient: client,
    });
    manager.setMemoryId(testRun(), "user-a");
    await manager.remember(testRun(), "Alice info");
    manager.setMemoryId(testRun(), "user-b");
    await manager.remember(testRun(), "Bob info");
    // Switch back
    manager.setMemoryId(testRun(), "user-a");
    expect(manager.getGraph(testRun()).getEntities()[0].name).toBe("Alice");
    manager.setMemoryId(testRun(), "user-b");
    expect(manager.getGraph(testRun()).getEntities()[0].name).toBe("Bob");
  });

  it("persists on every write (remember auto-saves)", async () => {
    const store = new FileMemoryStore(files, tmpDir);
    const client = mockLlmClient();
    client.text.mockResolvedValue(
      wrapTextResult(
        JSON.stringify({
          entities: [{ name: "Mom", type: "person", observations: ["Likes pottery"] }],
          relations: [],
          expirations: [],
        }),
      ),
    );
    const manager = new MemoryManager({
      store,
      config: { dir: tmpDir, embeddings: { model: "text-embedding-3-small" } },
      llmClient: client,
    });
    await manager.remember(testRun(), "Mom likes pottery");
    // Without explicit save, a fresh manager should still see the data.
    const fresh = new MemoryManager({
      store,
      config: { dir: tmpDir, embeddings: { model: "text-embedding-3-small" } },
      llmClient: mockLlmClient(),
    });
    await fresh.init(testRun());
    expect(fresh.getGraph(testRun()).getEntities()).toHaveLength(1);
  });

  it("recall pipes cheap-tier candidates through the LLM filter and returns matches", async () => {
    const store = new FileMemoryStore(files, tmpDir);
    const client = mockLlmClient();
    // First text call: extraction populates Mom + observation.
    client.text.mockResolvedValueOnce(
      wrapTextResult(
        JSON.stringify({
          entities: [{ name: "Mom", type: "person", observations: ["Likes pottery"] }],
          relations: [],
          expirations: [],
        }),
      ),
    );
    const manager = new MemoryManager({
      store,
      config: { dir: tmpDir, embeddings: { model: "text-embedding-3-small" } },
      llmClient: client,
    });
    await manager.remember(testRun(), "Mom likes pottery");
    const mom = manager.getGraph(testRun()).findEntityByName("Mom")!;
    // Tier 3 (filter) returns Mom's id from the candidate set Tier 1
    // surfaced. We assert end-to-end that the formatted recall text
    // includes the entity and its observation.
    client.text.mockResolvedValue(wrapTextResult(JSON.stringify({ ids: [mom.id] })));
    const text = await manager.recall(testRun(), "mom");
    expect(text).toContain("Mom");
    expect(text).toContain("Likes pottery");
  });

  it("recall drops Tier-3 hallucinated ids that were never offered", async () => {
    const store = new FileMemoryStore(files, tmpDir);
    const client = mockLlmClient();
    client.text.mockResolvedValueOnce(
      wrapTextResult(
        JSON.stringify({
          entities: [{ name: "Mom", type: "person", observations: ["Likes pottery"] }],
          relations: [],
          expirations: [],
        }),
      ),
    );
    const manager = new MemoryManager({
      store,
      config: { dir: tmpDir, embeddings: { model: "text-embedding-3-small" } },
      llmClient: client,
    });
    await manager.remember(testRun(), "Mom likes pottery");
    // LLM hallucinates an id outside the candidate set. With the
    // hallucination guard this collapses to an empty filter result,
    // and recall should return "" rather than a corrupted entity ref.
    client.text.mockResolvedValue(wrapTextResult(JSON.stringify({ ids: ["entity-totally-fake"] })));
    const text = await manager.recall(testRun(), "mom");
    expect(text).toBe("");
  });

  it("recall feeds embed text contextualized as '{name} ({type}): {content}'", async () => {
    const store = new FileMemoryStore(files, tmpDir);
    const client = mockLlmClient();
    client.text.mockResolvedValueOnce(
      wrapTextResult(
        JSON.stringify({
          entities: [{ name: "Maggie", type: "person", observations: ["loves to weave"] }],
          relations: [],
          expirations: [],
        }),
      ),
    );
    const manager = new MemoryManager({
      store,
      config: { dir: tmpDir, embeddings: { model: "text-embedding-3-small" } },
      llmClient: client,
    });
    await manager.remember(testRun(), "Maggie loves to weave");
    // The embed call we care about is the one made during the
    // remember above (when Tier 2 vectors are written). Inspect the
    // first arg passed to embed.
    const embedCalls = (client.embed as any).mock.calls;
    expect(embedCalls.length).toBeGreaterThan(0);
    const firstEmbedInput = embedCalls[0][0];
    expect(firstEmbedInput).toBe("Maggie (person): loves to weave");
  });

  it("forget uses substring matching (soft-delete via validTo)", async () => {
    const store = new FileMemoryStore(files, tmpDir);
    const client = mockLlmClient();
    client.text.mockResolvedValueOnce(
      wrapTextResult(
        JSON.stringify({
          entities: [
            {
              name: "Mom",
              type: "person",
              observations: ["Favorite color is blue"],
            },
          ],
          relations: [],
          expirations: [],
        }),
      ),
    );
    const manager = new MemoryManager({
      store,
      config: { dir: tmpDir, embeddings: { model: "text-embedding-3-small" } },
      llmClient: client,
    });
    await manager.remember(testRun(), "Mom's favorite color is blue");
    // forget asks the LLM what to expire — return a substring that should match.
    client.text.mockResolvedValueOnce(
      wrapTextResult(
        JSON.stringify({
          observations: [{ entityName: "Mom", observationContent: "favorite color" }],
          relations: [],
        }),
      ),
    );
    await manager.forget(testRun(), "forget mom's favorite color");
    const mom = manager.getGraph(testRun()).findEntityByName("Mom")!;
    const current = manager.getGraph(testRun()).getCurrentObservations(mom.id);
    expect(current).toHaveLength(0);
    // Original observation still present, just expired
    expect(mom.observations[0].validTo).toBeTruthy();
  });

  /**
   * These tests drive the manager with a real `StatelogClient`
   * pointed at a temp file sink and assert the resulting event
   * stream. The shape of the stream is the contract the trace
   * viewer relies on, so regressions here would silently break
   * the tarsec viewer.
   *
   * We build the events file with `observability: true` and a
   * stable `traceId` so the run-id continuity check at the end is
   * deterministic.
   */
  describe("statelog observability", () => {
    function makeStatelogClient(file: string): StatelogClient {
      return new StatelogClient({
        host: "",
        apiKey: "",
        projectId: "test",
        traceId: "test-trace-id",
        debugMode: false,
        observability: true,
        logFile: file,
      });
    }

    function readEvents(file: string): any[] {
      if (!fs.existsSync(file)) return [];
      const raw = fs.readFileSync(file, "utf-8").trim();
      if (!raw) return [];
      return raw.split("\n").map((line) => JSON.parse(line));
    }

    /**
     * Tap startSpan to record the sequence of span types opened during
     * the test. startSpan/endSpan don't emit events themselves —
     * they just maintain a stack that nested events attach to via
     * `span_id` / `parent_span_id`. To assert that the umbrella spans
     * exist we spy on the call directly.
     */
    /** The test's run with `log` as its logger. Memory logs through the
     *  logger of the run each call is given. */
    function runLoggingTo(log: StatelogClient): Run {
      return { ...testRun(), log };
    }

    function spyOnSpans(statelogClient: StatelogClient): string[] {
      const opened: string[] = [];
      const realStart = statelogClient.startSpan.bind(statelogClient);
      vi.spyOn(statelogClient, "startSpan").mockImplementation((type) => {
        opened.push(type);
        return realStart(type);
      });
      return opened;
    }

    it("remember opens a memoryRemember span and emits prompt/embed events", async () => {
      const eventsFile = path.join(tmpDir, "events.jsonl");
      const statelogClient = makeStatelogClient(eventsFile);
      const openedSpans = spyOnSpans(statelogClient);
      const client = mockLlmClient();
      client.text.mockResolvedValue(
        wrapTextResult(
          JSON.stringify({
            entities: [{ name: "Mom", type: "person", observations: ["likes pottery"] }],
            relations: [],
            expirations: [],
          }),
        ),
      );
      const manager = new MemoryManager({
        store: new FileMemoryStore(files, tmpDir),
        config: { dir: tmpDir, embeddings: { model: "text-embedding-3-small" } },
        llmClient: client,
      });

      await manager.remember(runLoggingTo(statelogClient), "Mom likes pottery");

      // The umbrella + inner spans were all opened in the right
      // shape — memoryRemember wraps an llmCall (extraction) and an
      // embedding span (per new observation).
      expect(openedSpans).toContain("memoryRemember");
      expect(openedSpans).toContain("llmCall");
      expect(openedSpans).toContain("embedding");

      const events = readEvents(eventsFile);
      const types = events.map((e) => e.data.type);
      expect(types).toContain("promptCompletion");
      expect(types).toContain("embedCompletion");
      const completion = events.find((e) => e.data.type === "promptCompletion");
      expect(completion?.data.usageReported).toBe(true);
    });

    it("logs a completion with no usage report as unreported", async () => {
      const eventsFile = path.join(tmpDir, "events.jsonl");
      const statelogClient = makeStatelogClient(eventsFile);
      const client = mockLlmClient();
      const answer = JSON.stringify({ entities: [], relations: [], expirations: [] });
      const wrapped = wrapTextResult(answer);
      client.text.mockResolvedValue({
        ...wrapped,
        value: { ...wrapped.value, usage: undefined },
      });
      const manager = new MemoryManager({
        store: new FileMemoryStore(files, tmpDir),
        config: { dir: tmpDir, embeddings: { model: "text-embedding-3-small" } },
        llmClient: client,
      });

      await manager.remember(runLoggingTo(statelogClient), "nothing to keep");

      const completion = readEvents(eventsFile).find((e) => e.data.type === "promptCompletion");
      expect(completion?.data.usageReported).toBe(false);
      expect(completion?.data.usage).toMatchObject({ inputTokens: 0, outputTokens: 0 });
    });

    it("recall opens memoryRecall and parents inner spans correctly", async () => {
      const eventsFile = path.join(tmpDir, "events.jsonl");
      const statelogClient = makeStatelogClient(eventsFile);
      const client = mockLlmClient();
      // Seed an entity via remember.
      client.text.mockResolvedValueOnce(
        wrapTextResult(
          JSON.stringify({
            entities: [{ name: "Mom", type: "person", observations: ["likes pottery"] }],
            relations: [],
            expirations: [],
          }),
        ),
      );
      const manager = new MemoryManager({
        store: new FileMemoryStore(files, tmpDir),
        config: { dir: tmpDir, embeddings: { model: "text-embedding-3-small" } },
        llmClient: client,
      });
      await manager.remember(runLoggingTo(statelogClient), "Mom likes pottery");

      // Tier-3 LLM returns the seeded entity id.
      const mom = manager.getGraph(runLoggingTo(statelogClient)).findEntityByName("Mom")!;
      client.text.mockResolvedValueOnce(wrapTextResult(JSON.stringify({ ids: [mom.id] })));

      // Spy on spans + reset the events file so we only see recall.
      const openedSpans = spyOnSpans(statelogClient);
      fs.writeFileSync(eventsFile, "");
      await manager.recall(runLoggingTo(statelogClient), "mom");

      expect(openedSpans).toContain("memoryRecall");
      // Tier 2 fires an embedding span; tier 3 fires an llmCall.
      expect(openedSpans).toContain("embedding");
      expect(openedSpans).toContain("llmCall");

      // Every event emitted inside recall has a parent_span_id —
      // they all live under the memoryRecall umbrella (or under one
      // of its child spans, which themselves chain back to recall).
      // The root-level case is when parent_span_id is null.
      const events = readEvents(eventsFile);
      const childishEvents = events.filter(
        (e) => e.data.type === "promptCompletion" || e.data.type === "embedCompletion",
      );
      expect(childishEvents.length).toBeGreaterThan(0);
      for (const evt of childishEvents) {
        expect(evt.parent_span_id).not.toBeNull();
      }
    });

    it("forget opens a memoryForget span", async () => {
      const eventsFile = path.join(tmpDir, "events.jsonl");
      const statelogClient = makeStatelogClient(eventsFile);
      const client = mockLlmClient();
      client.text.mockResolvedValueOnce(
        wrapTextResult(
          JSON.stringify({
            entities: [{ name: "Mom", type: "person", observations: ["likes pottery"] }],
            relations: [],
            expirations: [],
          }),
        ),
      );
      const manager = new MemoryManager({
        store: new FileMemoryStore(files, tmpDir),
        config: { dir: tmpDir, embeddings: { model: "text-embedding-3-small" } },
        llmClient: client,
      });
      await manager.remember(runLoggingTo(statelogClient), "Mom likes pottery");
      client.text.mockResolvedValueOnce(
        wrapTextResult(
          JSON.stringify({
            observations: [{ entityName: "Mom", observationContent: "pottery" }],
            relations: [],
          }),
        ),
      );
      const openedSpans = spyOnSpans(statelogClient);
      fs.writeFileSync(eventsFile, "");
      await manager.forget(runLoggingTo(statelogClient), "forget mom pottery");
      expect(openedSpans).toContain("memoryForget");
    });

    /**
     * Locks the run-id continuity invariant in §5 of the plan:
     * every memory-emitted event must carry the same `trace_id` as
     * the StatelogClient instance, which (in production) is set to
     * the run id by `RuntimeContext.createExecutionContext`. If
     * something accidentally bypasses the shared client and emits
     * via a new one, the trace splits and the viewer can't stitch.
     */
    it("all memory events inherit the StatelogClient's trace_id", async () => {
      const eventsFile = path.join(tmpDir, "events.jsonl");
      const statelogClient = makeStatelogClient(eventsFile);
      const client = mockLlmClient();
      client.text.mockResolvedValue(
        wrapTextResult(
          JSON.stringify({
            entities: [{ name: "Mom", type: "person", observations: ["likes pottery"] }],
            relations: [],
            expirations: [],
          }),
        ),
      );
      const manager = new MemoryManager({
        store: new FileMemoryStore(files, tmpDir),
        config: { dir: tmpDir, embeddings: { model: "text-embedding-3-small" } },
        llmClient: client,
      });
      await manager.remember(runLoggingTo(statelogClient), "Mom likes pottery");
      const events = readEvents(eventsFile);
      expect(events.length).toBeGreaterThan(0);
      for (const evt of events) {
        // Every line shares the configured trace_id — no shadow
        // StatelogClient created somewhere in the manager.
        expect(evt.trace_id).toBe("test-trace-id");
      }
    });
  });

  // Memory's `_text` and `_embed` charge the surrounding branch's
  // `withCostGuard` budget via `agency.addCost(...)`. Production
  // paths always reach the manager from inside an Agency execution
  // frame (post-completion hook in prompt.ts, or stdlib agency code
  // calling remember/recall/forget); these tests install a frame by
  // hand to exercise the same charge path without spinning up a
  // full Runner.
  describe("cost attribution", () => {
    function makeFrame() {
      const ctx = new RuntimeContext({
        statelogConfig: {
          host: "",
          apiKey: "",
          projectId: "",
          debugMode: false,
          observability: false,
        },
        smoltalkDefaults: {},
        dirname: process.cwd(),
      });
      return { ctx, stack: new StateStack(), threads: new ThreadStore() };
    }

    function mockLlmClientWithCost(textCost: number, embedCost: number) {
      const client = mockLlmClient();
      client.text.mockResolvedValue({
        success: true,
        value: {
          output: JSON.stringify({ entities: [], relations: [], expirations: [] }),
          toolCalls: [],
          model: "mock",
          usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, totalTokens: 0 },
          cost: {
            inputCost: 0,
            outputCost: textCost,
            totalCost: textCost,
            currency: "USD",
          },
        },
      });
      client.embed.mockResolvedValue({
        success: true,
        value: {
          embeddings: [[0.1, 0.2, 0.3]],
          model: "mock-embed",
          costEstimate: {
            inputCost: embedCost,
            outputCost: 0,
            totalCost: embedCost,
            currency: "USD",
          },
        },
      });
      return client;
    }

    it("charges _text spend to the active branch's localCost", async () => {
      const env = makeFrame();
      const client = mockLlmClientWithCost(0.05, 0);
      const manager = new MemoryManager({
        store: new FileMemoryStore(files, tmpDir),
        config: { dir: tmpDir, embeddings: { model: "text-embedding-3-small" } },
        llmClient: client,
      });
      const before = env.stack.localCost;
      await agency.withTestContext(env, async (run) => {
        // `remember` calls `_text` once for the extraction prompt and
        // returns early when the parse yields no entities — no embed
        // call follows, so this isolates the text-cost charge.
        await manager.remember(run, "nothing notable");
      });
      expect(env.stack.localCost).toBeCloseTo(before + 0.05, 10);
    });

    it("names the provider of a _text call to onUsage", async () => {
      const env = makeFrame();
      const told: (string | undefined)[] = [];
      env.ctx.callbacks.onUsage = ({ provider }) => {
        told.push(provider);
      };
      const manager = new MemoryManager({
        store: new FileMemoryStore(files, tmpDir),
        config: { dir: tmpDir, embeddings: { model: "text-embedding-3-small" } },
        llmClient: mockLlmClientWithCost(0.05, 0),
        smoltalkDefaults: { provider: "openai" },
      });
      await agency.withTestContext(env, async (run) => {
        await manager.remember(run, "nothing notable");
      });
      expect(told).toEqual(["openai"]);
    });

    it("charges _embed spend in addition to _text spend", async () => {
      const env = makeFrame();
      const client = mockLlmClientWithCost(0.05, 0.01);
      // Extraction yields one entity with one observation → one
      // _text call ($0.05) + one _embed call ($0.01).
      client.text.mockResolvedValueOnce(
        wrapTextResultWithCost(
          JSON.stringify({
            entities: [{ name: "Maggie", type: "person", observations: ["weaves baskets"] }],
            relations: [],
            expirations: [],
          }),
          0.05,
        ),
      );
      const manager = new MemoryManager({
        store: new FileMemoryStore(files, tmpDir),
        config: { dir: tmpDir, embeddings: { model: "text-embedding-3-small" } },
        llmClient: client,
      });
      const before = env.stack.localCost;
      await agency.withTestContext(env, async (run) => {
        await manager.remember(run, "Maggie weaves baskets");
      });
      expect(env.stack.localCost).toBeCloseTo(before + 0.05 + 0.01, 10);
    });

    it("charges the run it is handed, not the frame the call happens in", async () => {
      // One manager serves every fork branch, so the branch to charge is
      // named on each call. Here the call is made inside one frame and
      // handed the run of another: the spend must land on the run handed in.
      const charged = makeFrame();
      const other = makeFrame();
      const client = mockLlmClientWithCost(0.05, 0);
      const manager = new MemoryManager({
        store: new FileMemoryStore(files, tmpDir),
        config: { dir: tmpDir, embeddings: { model: "text-embedding-3-small" } },
        llmClient: client,
      });
      const run = agency.withTestContext(charged, (chargedRun) => chargedRun);
      await agency.withTestContext(other, async () => {
        await expect(manager.remember(run, "anything")).resolves.toBeUndefined();
      });
      expect(charged.stack.localCost).toBeCloseTo(0.05, 10);
      expect(other.stack.localCost).toBe(0);
      expect(charged.ctx.invocationUsage.snapshot().cost.totalCost).toBeCloseTo(0.05, 10);
    });

    it("trips a withCostGuard when memory's spend exceeds the budget", async () => {
      const env = makeFrame();
      const client = mockLlmClientWithCost(1.0, 0);
      const manager = new MemoryManager({
        store: new FileMemoryStore(files, tmpDir),
        config: { dir: tmpDir, embeddings: { model: "text-embedding-3-small" } },
        llmClient: client,
      });
      await agency.withTestContext(env, async (run) => {
        // $0.50 budget, memory's _text call charges $1.00 →
        // `enforceGuards()` inside `agency.addCost` throws.
        await expect(
          agency.withCostGuard(0.5, async () => {
            await manager.remember(run, "anything");
          }),
        ).rejects.toThrow(/cost/i);
      });
    });

    it("propagates a GuardExceededError from inside generateEmbeddings's swallow site", async () => {
      // Regression for the original Proposal A PR review: memory has
      // several "best effort" catches around _text / _embed (per-obs
      // embed in generateEmbeddings, tier-2 query embed, tier-3 LLM
      // filter). If those catches absorbed a GuardExceededError, the
      // surrounding withCostGuard would silently fail to trip. This
      // test pins the propagation by making the embed-side cost
      // (not the text cost) blow the budget — the throw happens
      // inside the catch block of `generateEmbeddings`.
      const env = makeFrame();
      const client = mockLlmClientWithCost(0, 1.0);
      // Extraction returns one entity with one observation so
      // generateEmbeddings runs at all.
      client.text.mockResolvedValueOnce(
        wrapTextResultWithCost(
          JSON.stringify({
            entities: [{ name: "Maggie", type: "person", observations: ["weaves baskets"] }],
            relations: [],
            expirations: [],
          }),
          0,
        ),
      );
      const manager = new MemoryManager({
        store: new FileMemoryStore(files, tmpDir),
        config: { dir: tmpDir, embeddings: { model: "text-embedding-3-small" } },
        llmClient: client,
      });
      await agency.withTestContext(env, async (run) => {
        await expect(
          agency.withCostGuard(0.5, async () => {
            await manager.remember(run, "Maggie weaves baskets");
          }),
        ).rejects.toThrow(/cost/i);
      });
    });
  });
});

// Build a PromptResult with a specific `totalCost` for the test-cost
// suite. Same shape as `wrapTextResult` but lets the caller pin the
// cost so assertions can mix calls with different prices.
function wrapTextResultWithCost(output: string, totalCost: number) {
  return {
    success: true,
    value: {
      output,
      toolCalls: [],
      model: "mock",
      usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, totalTokens: 0 },
      cost: { inputCost: 0, outputCost: totalCost, totalCost, currency: "USD" },
    },
  };
}

describe("MemoryManager.resolveEmbedding (provider-aware embeddings)", () => {
  function mgr(opts: {
    embeddings?: { model?: string; provider?: string };
    smoltalkDefaults?: Record<string, unknown>;
  }) {
    return new MemoryManager({
      store: new FileMemoryStore(files, os.tmpdir()),
      config: { dir: os.tmpdir(), embeddings: opts.embeddings },
      llmClient: mockLlmClient(),
      smoltalkDefaults: opts.smoltalkDefaults as any,
    });
  }

  it("explicit embeddings.model wins over derivation", () => {
    expect(
      mgr({ embeddings: { model: "my-embed", provider: "x" } }).resolveEmbedding(testRun()),
    ).toEqual({
      model: "my-embed",
      provider: "x",
    });
  });

  it("derives text-embedding-3-small for an openai provider", () => {
    expect(mgr({ smoltalkDefaults: { provider: "openai" } }).resolveEmbedding(testRun())).toEqual({
      model: "text-embedding-3-small",
      provider: "openai",
    });
  });

  it("derives the google embedding model for a google provider", () => {
    expect(mgr({ smoltalkDefaults: { provider: "google" } }).resolveEmbedding(testRun())).toEqual({
      model: "gemini-embedding-001",
      provider: "google",
    });
  });

  it("derives the ollama embedding model for an ollama provider", () => {
    expect(mgr({ smoltalkDefaults: { provider: "ollama" } }).resolveEmbedding(testRun())).toEqual({
      model: "nomic-embed-text",
      provider: "ollama",
    });
  });

  it("derives the provider from the model name when no provider is set", () => {
    expect(mgr({ smoltalkDefaults: { model: "gpt-4o-mini" } }).resolveEmbedding(testRun())).toEqual(
      {
        model: "text-embedding-3-small",
        provider: "openai",
      },
    );
  });

  it("disables Tier-2 for a provider with no embedding endpoint (anthropic)", () => {
    expect(
      mgr({ smoltalkDefaults: { provider: "anthropic" } }).resolveEmbedding(testRun()),
    ).toBeNull();
  });

  it("disables Tier-2 for the local llama-cpp provider", () => {
    expect(
      mgr({ smoltalkDefaults: { provider: "llama-cpp" } }).resolveEmbedding(testRun()),
    ).toBeNull();
  });

  it("disables Tier-2 when no provider or model can be determined", () => {
    expect(mgr({ smoltalkDefaults: {} }).resolveEmbedding(testRun())).toBeNull();
  });
});

describe("MemoryManager compaction and auto-extraction on agentic threads", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "memory-compact-test-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const tool = (content: string) => toolMessage(content, { tool_call_id: "t1", name: "shell" });

  // The shape an agentic run produces: one user request up front, then
  // assistant/tool traffic for the rest of the thread.
  function toolLoopThread() {
    return [
      systemMessage("You are an agent."),
      userMessage("do the task"),
      assistantMessage("running step one", { toolCalls: [] }),
      tool("step one output"),
      assistantMessage("running step two", { toolCalls: [] }),
      tool("step two output"),
      assistantMessage("all done"),
    ];
  }

  function makeManager(client: ReturnType<typeof mockLlmClient>) {
    return new MemoryManager({
      store: new FileMemoryStore(files, tmpDir),
      config: {
        dir: tmpDir,
        embeddings: { model: "text-embedding-3-small" },
        autoExtract: { interval: 1 },
        compaction: { trigger: "messages", threshold: 5 },
      },
      llmClient: client,
    });
  }

  // The prompt string sent on the nth (0-based) llmClient.text call.
  function promptOfCall(client: ReturnType<typeof mockLlmClient>, n: number) {
    return client.text.mock.calls[n][0].messages[0].content as string;
  }

  it("compacts a tool loop with no user messages past the midpoint", async () => {
    const client = mockLlmClient();
    const manager = makeManager(client);
    const messages = toolLoopThread();

    const plan = await manager.compactIfNeeded(testRun(), messages);

    expect(plan).not.toBeNull();
    // Head keeps the real system message.
    expect(plan!.systemPrefixIndices).toEqual([0]);
    // The kept tail must never begin with a tool reply — that would
    // orphan it from its assistant tool_calls message.
    expect(messages[plan!.tailIndices[0]].role).toBe("assistant");
    expect(plan!.summaryMessageContent).toContain("Previous conversation summary:");
  });

  it("keeps an expiring message in the thread and out of the summary", async () => {
    const client = mockLlmClient();
    const manager = makeManager(client);
    const [system, user, ...rest] = toolLoopThread();
    const warning = userMessage("WARNING: three tool rounds remain", {
      metadata: { expires: { at: "llmCall", key: "k1" } },
    });
    const messages = [system, user, warning, ...rest];

    const plan = await manager.compactIfNeeded(testRun(), messages);

    expect(plan).not.toBeNull();
    expect(plan!.keptIndices).toEqual([2]);
    expect(plan!.tailIndices).not.toContain(2);
    const prompts = client.text.mock.calls.map((call) => JSON.stringify(call[0].messages));
    expect(prompts.join("\n")).not.toContain("three tool rounds remain");
  });

  it("does not compact when every message before the split expires", async () => {
    const client = mockLlmClient();
    const manager = makeManager(client);
    const expiring = (text: string) =>
      userMessage(text, { metadata: { expires: { at: "llmCall", key: "k1" } } });
    // The split lands on the first assistant message, so only the two
    // expiring messages are before it.
    const messages = [
      systemMessage("You are an agent."),
      expiring("WARNING one"),
      expiring("WARNING two"),
      assistantMessage("step one"),
      assistantMessage("step two"),
      assistantMessage("all done"),
    ];

    const plan = await manager.compactIfNeeded(testRun(), messages);

    expect(plan).toBeNull();
    expect(client.text).not.toHaveBeenCalled();
  });

  it("auto-extraction only sends messages added since the last pass", async () => {
    const client = mockLlmClient();
    const manager = makeManager(client);

    const first = [userMessage("alpha fact"), assistantMessage("noted")];
    await manager.onTurn(testRun(), first);
    expect(promptOfCall(client, 0)).toContain("alpha fact");

    const second = [...first, assistantMessage("gamma detail")];
    await manager.onTurn(testRun(), second);
    expect(client.text.mock.calls.length).toBe(2);
    expect(promptOfCall(client, 1)).toContain("gamma detail");
    expect(promptOfCall(client, 1)).not.toContain("alpha fact");
  });

  it("keeps extracting new messages after compaction reshapes the thread", async () => {
    const client = mockLlmClient();
    const manager = makeManager(client);
    const messages = toolLoopThread();

    // Turn 1 extracts the whole thread (interval=1, nothing seen yet).
    await manager.onTurn(testRun(), messages);
    const callsBeforeCompaction = client.text.mock.calls.length;

    // Compact, then rebuild the thread exactly the way prompt.ts does.
    const plan = await manager.compactIfNeeded(testRun(), messages);
    expect(plan).not.toBeNull();
    const head = plan!.systemPrefixIndices.map((i) => messages[i]);
    const tail = plan!.tailIndices.map((i) => messages[i]);
    const kept = plan!.keptIndices.map((i) => messages[i]);
    const reshaped = [...head, systemMessage(plan!.summaryMessageContent), ...kept, ...tail];

    // Next turn adds one genuinely new message.
    const next = [...reshaped, assistantMessage("BRAND NEW FACT")];
    await manager.onTurn(testRun(), next);

    const lastCall = client.text.mock.calls.length - 1;
    expect(lastCall).toBeGreaterThanOrEqual(callsBeforeCompaction);
    // The new message is extracted; the kept tail is not re-sent.
    expect(promptOfCall(client, lastCall)).toContain("BRAND NEW FACT");
    expect(promptOfCall(client, lastCall)).not.toContain("step two output");
  });
});

describe("MemoryManager embeddings for local providers", () => {
  let tmpDir: string;
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "memory-local-"));
  });
  afterEach(() => {
    safeDeleteDirectoryWithin(os.tmpdir(), tmpDir);
  });

  it("derives nothing for mlx and names the config to set", async () => {
    const manager = new MemoryManager({
      store: new FileMemoryStore(files, tmpDir),
      config: { dir: tmpDir },
      llmClient: mockLlmClient() as any,
      smoltalkDefaults: { provider: "mlx", model: "mlx-community/Qwen3-Coder-Next-4bit" },
    });
    expect(manager.resolveEmbedding(testRun())).toBeNull();
    const info = vi.spyOn((manager as any).logger, "info");
    await (manager as any).noteEmbeddingDisabled(testRun());
    await (manager as any).noteEmbeddingDisabled(testRun());
    expect(info).toHaveBeenCalledTimes(1);
    const msg = String(info.mock.calls[0][0]);
    expect(msg).toContain('provider "mlx"');
    expect(msg).toContain("memory.embeddings");
    expect(msg).toContain("agency local serve <embedding model>");
  });

  it("tells a llama-cpp user what to download and what to set", async () => {
    const manager = new MemoryManager({
      store: new FileMemoryStore(files, tmpDir),
      config: { dir: tmpDir },
      llmClient: mockLlmClient() as any,
      smoltalkDefaults: { provider: "llama-cpp", model: "/m/x.gguf" },
    });
    const info = vi.spyOn((manager as any).logger, "info");
    await (manager as any).noteEmbeddingDisabled(testRun());
    const msg = String(info.mock.calls[0][0]);
    expect(msg).toContain("agency local download nomic-embed-text");
    expect(msg).toContain("memory.embeddings");
  });

  it("resolves a llama-cpp catalog name to the downloaded path, once", async () => {
    vi.mocked(_resolveLocalEmbeddingModel).mockClear();
    const manager = new MemoryManager({
      store: new FileMemoryStore(files, tmpDir),
      config: { dir: tmpDir, embeddings: { model: "nomic-embed-text", provider: "llama-cpp" } },
      llmClient: mockLlmClient() as any,
      smoltalkDefaults: {},
    });
    const first = await manager.resolveEmbeddingTarget(testRun());
    const second = await manager.resolveEmbeddingTarget(testRun());
    expect(first).toEqual({ model: "/models/nomic-embed-text.Q4_K_M.gguf", provider: "llama-cpp" });
    expect(second).toEqual(first);
    expect(_resolveLocalEmbeddingModel).toHaveBeenCalledTimes(1);
  });

  it("hands a .gguf path to the resolver and does not resolve a hosted model", async () => {
    vi.mocked(_resolveLocalEmbeddingModel).mockClear();
    const local = new MemoryManager({
      store: new FileMemoryStore(files, tmpDir),
      config: { dir: tmpDir, embeddings: { model: "/x/emb.gguf", provider: "llama-cpp" } },
      llmClient: mockLlmClient() as any,
      smoltalkDefaults: {},
    });
    expect(await local.resolveEmbeddingTarget(testRun())).toEqual({
      model: "/x/emb.gguf",
      provider: "llama-cpp",
    });
    expect(_resolveLocalEmbeddingModel).toHaveBeenCalledWith("llama-cpp", "/x/emb.gguf");
    vi.mocked(_resolveLocalEmbeddingModel).mockClear();
    const hosted = new MemoryManager({
      store: new FileMemoryStore(files, tmpDir),
      config: { dir: tmpDir, embeddings: { model: "text-embedding-3-small", provider: "openai" } },
      llmClient: mockLlmClient() as any,
      smoltalkDefaults: {},
    });
    expect(await hosted.resolveEmbeddingTarget(testRun())).toEqual({
      model: "text-embedding-3-small",
      provider: "openai",
    });
    expect(_resolveLocalEmbeddingModel).not.toHaveBeenCalled();
  });

  it("turns a failed download into a skipped tier, logged once", async () => {
    vi.mocked(_resolveLocalEmbeddingModel).mockRejectedValueOnce(new Error("network down"));
    const manager = new MemoryManager({
      store: new FileMemoryStore(files, tmpDir),
      config: { dir: tmpDir, embeddings: { model: "nomic-embed-text", provider: "llama-cpp" } },
      llmClient: mockLlmClient() as any,
      smoltalkDefaults: {},
    });
    const warn = vi.spyOn((manager as any).logger, "warn");
    expect(await manager.resolveEmbeddingTarget(testRun())).toBeNull();
    expect(await manager.resolveEmbeddingTarget(testRun())).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain("network down");
  });

  it("passes the mlx base URL through to embed", async () => {
    const client = mockLlmClient();
    const manager = new MemoryManager({
      store: new FileMemoryStore(files, tmpDir),
      config: {
        dir: tmpDir,
        embeddings: { model: "mlx-community/Qwen3-Embedding-4B-4bit-DWQ", provider: "mlx" },
      },
      llmClient: client as any,
      smoltalkDefaults: { baseUrl: { mlx: "http://127.0.0.1:9000/v1" } },
    });
    expect(manager.resolveEmbedding(testRun())).toEqual({
      model: "mlx-community/Qwen3-Embedding-4B-4bit-DWQ",
      provider: "mlx",
    });
    const ctx = makeEmbedCtx();
    await runInTestContext(ctx, ctx.stateStack, new ThreadStore(), async () => {
      await (manager as any)._embed(testRun(), "hello", { model: "m", provider: "mlx" });
    });
    expect(client.embed).toHaveBeenCalledWith(
      "hello",
      expect.objectContaining({
        provider: "mlx",
        baseUrl: expect.objectContaining({ mlx: "http://127.0.0.1:9000/v1" }),
      }),
    );
  });
});
