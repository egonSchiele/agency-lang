import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { StatelogClient, StatelogConfig, getStatelogClient } from "./statelogClient.js";
import { flushPendingStatelogPosts } from "./statelogSender.js";
import { GlobalStore } from "./runtime/state/globalStore.js";
import { toolsOf } from "./statelog/wireAccessors.js";
import { newLogWriter } from "./statelog/threadMessages/writers.js";

/** Make a unique temp file path for a logFile-based test. The file is NOT
 *  created — the client should create the parent dir and append on first
 *  event. */
function tmpLogFile(name: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `statelog-test-${name}-`));
  return path.join(dir, "events.jsonl");
}

/** Read every JSON line from a logFile and parse it. Returns [] if the
 *  file doesn't exist. */
function readEvents(file: string): any[] {
  if (!fs.existsSync(file)) return [];
  const raw = fs.readFileSync(file, "utf-8").trim();
  if (!raw) return [];
  return raw.split("\n").map((line) => JSON.parse(line));
}

/** Standard config helper — observability ON, file sink, deterministic
 *  traceId for assertions. */
function fileClient(file: string, overrides: Partial<StatelogConfig> = {}): StatelogClient {
  return new StatelogClient({
    host: "",
    apiKey: "",
    projectId: "test-project",
    traceId: "test-trace",
    debugMode: false,
    observability: true,
    logFile: file,
    ...overrides,
  });
}

describe("StatelogClient", () => {
  let tmpDirs: string[] = [];

  beforeEach(() => {
    tmpDirs = [];
  });

  afterEach(() => {
    for (const d of tmpDirs) {
      try {
        fs.rmSync(d, { recursive: true, force: true });
      } catch {
        // best-effort
      }
    }
    vi.restoreAllMocks();
  });

  function newLogFile(name: string): string {
    const file = tmpLogFile(name);
    tmpDirs.push(path.dirname(file));
    return file;
  }

  describe("observability gate", () => {
    it("is a complete no-op when observability is false", async () => {
      const file = newLogFile("disabled");
      const client = fileClient(file, { observability: false });

      // Every event method should be safe to call and produce no I/O.
      await client.debug("hi", {});
      await client.agentStart({ entryNode: "main" });
      await client.enterNode({ nodeId: "main", data: {} });
      client.startSpan("agentRun");
      client.endSpan();

      expect(fs.existsSync(file)).toBe(false);
    });

    it("startSpan returns undefined when disabled", () => {
      const client = fileClient(newLogFile("disabled-span"), { observability: false });
      expect(client.startSpan("agentRun")).toBeUndefined();
      expect(client.currentSpan).toBeUndefined();
    });

    it("snapshotStack and runInBranchContext short-circuit when disabled", async () => {
      // The runner calls `snapshotStack()` and wraps every branch in
      // `runInBranchContext()` unconditionally. When the client is a
      // no-op, neither call should allocate a fresh stack copy or set
      // up an AsyncLocalStorage context. We verify behavior — same
      // empty array reference, no ALS plumbing — to keep the no-op
      // mode genuinely free of per-fork overhead.
      const client = fileClient(newLogFile("disabled-fork"), { observability: false });
      const snap1 = client.snapshotStack();
      const snap2 = client.snapshotStack();
      expect(snap1).toHaveLength(0);
      // Same shared empty stack returned every call — no per-fork allocation.
      expect(snap1).toBe(snap2);

      // runInBranchContext just calls fn() directly when disabled, so
      // we observe no ALS context inside it.
      const inside = await client.runInBranchContext(snap1, async () => {
        // currentSpan stays undefined (no rootStack pushes, no ALS store).
        return client.currentSpan;
      });
      expect(inside).toBeUndefined();
    });

    it("activates the file sink when observability is true", async () => {
      const file = newLogFile("enabled");
      const client = fileClient(file);
      await client.debug("hello", { x: 1 });
      const events = readEvents(file);
      expect(events).toHaveLength(1);
      expect(events[0].data.type).toBe("debug");
      expect(events[0].data.message).toBe("hello");
      expect(events[0].trace_id).toBe("test-trace");
      expect(events[0].project_id).toBe("test-project");
    });
  });

  describe("receivers", () => {
    it("get each event's line, with no host and no log file", async () => {
      const lines: string[] = [];
      const client = fileClient("", {
        logFile: undefined,
        receivers: () => [({ line }) => lines.push(line)],
      });
      await client.debug("hello", {});
      expect(lines).toHaveLength(1);
      expect(lines[0]).not.toContain("\n");
      expect(JSON.parse(lines[0])).toMatchObject({
        trace_id: "test-trace",
        data: { message: "hello" },
      });
    });

    it("get the line the log file holds", async () => {
      const file = newLogFile("receivers");
      const lines: string[] = [];
      const client = fileClient(file, { receivers: () => [({ line }) => lines.push(line)] });
      await client.debug("hello", {});
      expect(fs.readFileSync(file, "utf-8")).toBe(`${lines[0]}\n`);
    });

    // Reading `data` is what building the line does.
    it("cost nothing when there are none and nothing else to write to", async () => {
      let read = false;
      const data = {
        get value() {
          read = true;
          return 1;
        },
      };
      await fileClient("", { logFile: undefined, receivers: () => [] }).debug("hello", data);
      expect(read).toBe(false);
    });

    it("get nothing when observability is off", async () => {
      const lines: string[] = [];
      const client = fileClient("", {
        logFile: undefined,
        observability: false,
        receivers: () => [({ line }) => lines.push(line)],
      });
      await client.debug("hello", {});
      expect(lines).toEqual([]);
    });
  });

  describe("promptCompletion audio-token hygiene", () => {
    it("strips audio-token fields from the echoed completion.usage in the serialized payload", async () => {
      const file = newLogFile("prompt-audio");
      const client = fileClient(file);
      await client.promptCompletion({
        messages: [],
        // A provider completion whose nested usage carries audio counters.
        completion: {
          output: "hi",
          model: "gpt-audio-1.5",
          usage: {
            inputTokens: 3,
            outputTokens: 2,
            inputAudioTokens: 40,
            outputAudioTokens: 4,
            totalTokens: 60,
          },
        },
        usage: { inputTokens: 3, outputTokens: 2, totalTokens: 60 },
      });
      const raw = fs.readFileSync(file, "utf-8");
      // The audio counters must not appear ANYWHERE in the serialized event —
      // neither top-level nor through the nested completion.usage.
      expect(raw).not.toContain("inputAudioTokens");
      expect(raw).not.toContain("outputAudioTokens");
      const [event] = readEvents(file);
      expect(event.data.completion.usage.totalTokens).toBe(60);
      expect(event.data.completion.usage).not.toHaveProperty("inputAudioTokens");
    });
  });

  describe("error events", () => {
    it("records an llmError with the request's tool list", async () => {
      const file = newLogFile("llm-error-tools");
      const client = fileClient(file);
      await client.error({
        errorType: "llmError",
        message: "400 tool names must be unique",
        tools: [{ name: "read" }, { name: "read" }],
      });
      const events = readEvents(file);
      expect(events).toHaveLength(1);
      expect(events[0].data.type).toBe("error");
      expect(events[0].data.errorType).toBe("llmError");
      expect(events[0].data.tools).toEqual([{ name: "read" }, { name: "read" }]);
    });
  });

  describe("sinks", () => {
    it("emits format_version: 1 on every event envelope", async () => {
      const file = newLogFile("format-version");
      const client = fileClient(file);
      await client.debug("hi", {});
      await client.agentStart({ entryNode: "main" });
      const events = readEvents(file);
      expect(events.length).toBeGreaterThan(0);
      for (const evt of events) {
        expect(evt.format_version).toBe(1);
      }
    });

    it("file sink writes one JSONL line per event", async () => {
      const file = newLogFile("jsonl");
      const client = fileClient(file);

      await client.debug("a", {});
      await client.enterNode({ nodeId: "n1", data: { x: 1 } });
      await client.exitNode({ nodeId: "n1", data: { x: 2 }, timeTaken: 1.5 });

      const events = readEvents(file);
      expect(events).toHaveLength(3);
      expect(events.map((e) => e.data.type)).toEqual(["debug", "enterNode", "exitNode"]);
    });

    it("auto-creates the logFile's parent directory", async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "statelog-mkdir-"));
      tmpDirs.push(root);
      const file = path.join(root, "deeply", "nested", "events.jsonl");
      const client = fileClient(file);
      await client.debug("hi", {});
      expect(fs.existsSync(file)).toBe(true);
    });

    it("stdout sink writes to console.log without requiring an apiKey", async () => {
      const spy = vi.spyOn(console, "log").mockImplementation(() => {});
      const client = new StatelogClient({
        host: "stdout",
        apiKey: "",
        projectId: "p",
        traceId: "t",
        debugMode: false,
        observability: true,
      });
      await client.debug("ping", {});
      expect(spy).toHaveBeenCalledTimes(1);
      const payload = JSON.parse(spy.mock.calls[0][0]);
      expect(payload.data.type).toBe("debug");
      expect(payload.trace_id).toBe("t");
    });

    it("file sink and remote host both receive events", async () => {
      const file = newLogFile("dual");
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValue(new Response("", { status: 200 }));
      const client = new StatelogClient({
        host: "https://example.invalid",
        apiKey: "secret",
        projectId: "p",
        traceId: "t",
        debugMode: false,
        observability: true,
        logFile: file,
      });
      await client.debug("hi", {});
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(readEvents(file)).toHaveLength(1);
    });
  });

  describe("apiKey requirement", () => {
    it("remote host with no projectId sends nothing", async () => {
      const fetchSpy = vi.spyOn(globalThis, "fetch");
      const client = new StatelogClient({
        host: "https://example.invalid",
        apiKey: "secret",
        projectId: "",
        traceId: "t",
        debugMode: false,
        observability: true,
      });
      await client.debug("hi", {});
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("an apiKey with no host sends nothing", async () => {
      const fetchSpy = vi.spyOn(globalThis, "fetch");
      const client = new StatelogClient({
        host: "",
        apiKey: "secret",
        projectId: "p",
        traceId: "t",
        debugMode: false,
        observability: true,
      });
      await client.debug("hi", {});
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("flushPendingStatelogPosts waits for posts from every client", async () => {
      const resolvers: ((r: Response) => void)[] = [];
      vi.spyOn(globalThis, "fetch").mockImplementation(
        () => new Promise<Response>((resolve) => resolvers.push(resolve)),
      );
      const config = {
        host: "https://example.invalid",
        apiKey: "secret",
        projectId: "p",
        traceId: "t",
        debugMode: false,
        observability: true,
        requestTimeoutMs: 60_000,
      };
      await new StatelogClient(config).debug("a", {});
      await new StatelogClient(config).debug("b", {});

      let flushed = false;
      const flushing = flushPendingStatelogPosts().then(() => {
        flushed = true;
      });
      resolvers[0](new Response("", { status: 200 }));
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(flushed).toBe(false);
      resolvers[1](new Response("", { status: 200 }));
      await flushing;
      expect(flushed).toBe(true);
    });

    it("remote host with no apiKey disables the client", async () => {
      const fetchSpy = vi.spyOn(globalThis, "fetch");
      const client = new StatelogClient({
        host: "https://example.invalid",
        apiKey: "",
        projectId: "p",
        traceId: "t",
        debugMode: false,
        observability: true,
      });
      await client.debug("hi", {});
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("aborts the remote fetch after requestTimeoutMs", async () => {
      // Mock fetch as a hang-forever-unless-aborted.
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(
        (_url, init) =>
          new Promise<Response>((_resolve, reject) => {
            const signal = (init as RequestInit | undefined)?.signal;
            signal?.addEventListener("abort", () => {
              const err = new Error("aborted");
              (err as Error & { name?: string }).name = "AbortError";
              reject(err);
            });
          }),
      );
      const client = new StatelogClient({
        host: "https://example.invalid",
        apiKey: "secret",
        projectId: "p",
        traceId: "t",
        debugMode: false,
        observability: true,
        requestTimeoutMs: 30,
      });
      const start = Date.now();
      await client.debug("hi", {});
      const elapsed = Date.now() - start;
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      // Should resolve in roughly requestTimeoutMs, not hang forever.
      expect(elapsed).toBeLessThan(500);
      const init = fetchSpy.mock.calls[0][1] as RequestInit | undefined;
      expect(init?.signal).toBeDefined();
    });

    it("agentEnd does not await the remote fetch (fire-and-forget)", async () => {
      // fetch settles only when the request times out; if agentEnd awaited
      // it, this call would take 500ms. The timeout keeps the post from
      // sitting in the process-wide pending list for the rest of the file.
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(
        (_url, init) =>
          new Promise<Response>((_resolve, reject) => {
            (init as RequestInit | undefined)?.signal?.addEventListener("abort", () =>
              reject(new Error("aborted")),
            );
          }),
      );
      const client = new StatelogClient({
        host: "https://example.invalid",
        apiKey: "secret",
        projectId: "p",
        traceId: "t",
        debugMode: false,
        observability: true,
        requestTimeoutMs: 500,
      });
      const start = Date.now();
      await client.agentEnd({ entryNode: "main", timeTaken: 1 });
      const elapsed = Date.now() - start;
      expect(elapsed).toBeLessThan(100);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    it("every event is fire-and-forget; a flush waits for the POSTs still in flight", async () => {
      // A remote POST that resolves only when we tell it to. If `debug`
      // awaited the fetch, the line after it could never run before we
      // resolve — proving non-blocking means `debug` returns first.
      let resolveFetch: (r: Response) => void = () => {};
      let settled = false;
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(
        () =>
          new Promise<Response>((resolve) => {
            resolveFetch = (r) => {
              settled = true;
              resolve(r);
            };
          }),
      );
      const client = new StatelogClient({
        host: "https://example.invalid",
        apiKey: "secret",
        projectId: "p",
        traceId: "t",
        debugMode: false,
        observability: true,
        requestTimeoutMs: 60_000,
      });

      // Regular (non-agentEnd) event returns without awaiting the fetch.
      await client.debug("hi", {});
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(settled).toBe(false); // POST still in flight after debug() resolved

      // The flush awaits the in-flight POST. Resolve it on the next tick so
      // the flush promise is what actually unblocks.
      const flushed = flushPendingStatelogPosts();
      resolveFetch(new Response("", { status: 200 }));
      await flushed;
      expect(settled).toBe(true);
    });

    it("stdout sink does not require an apiKey", async () => {
      const spy = vi.spyOn(console, "log").mockImplementation(() => {});
      const client = new StatelogClient({
        host: "stdout",
        apiKey: "",
        projectId: "p",
        traceId: "t",
        debugMode: false,
        observability: true,
      });
      await client.debug("ok", {});
      expect(spy).toHaveBeenCalled();
    });

    it("logFile-only sink does not require an apiKey", async () => {
      const file = newLogFile("nokey");
      const client = new StatelogClient({
        host: "",
        apiKey: "",
        projectId: "p",
        traceId: "t",
        debugMode: false,
        observability: true,
        logFile: file,
      });
      await client.debug("ok", {});
      expect(readEvents(file)).toHaveLength(1);
    });
  });

  describe("span management", () => {
    it("startSpan / endSpan maintains a LIFO stack", () => {
      const client = fileClient(newLogFile("span-lifo"));
      const agentId = client.startSpan("agentRun")!;
      const nodeId = client.startSpan("nodeExecution")!;
      const llmId = client.startSpan("llmCall")!;
      expect(client.currentSpan?.spanType).toBe("llmCall");
      const popped = client.endSpan(llmId);
      expect(popped?.spanType).toBe("llmCall");
      expect(client.currentSpan?.spanType).toBe("nodeExecution");
      client.endSpan(nodeId);
      expect(client.currentSpan?.spanType).toBe("agentRun");
      client.endSpan(agentId);
      expect(client.currentSpan).toBeUndefined();
    });

    it("attaches span_id and parent_span_id to emitted events", async () => {
      const file = newLogFile("span-payload");
      const client = fileClient(file);
      const outer = client.startSpan("agentRun")!;
      const inner = client.startSpan("nodeExecution")!;
      await client.enterNode({ nodeId: "n1", data: {} });
      client.endSpan(inner);
      client.endSpan(outer);
      const events = readEvents(file);
      expect(events).toHaveLength(1);
      expect(events[0].span_id).toBe(inner);
      expect(events[0].parent_span_id).toBe(outer);
    });

    it("root-level events have null parent_span_id", async () => {
      const file = newLogFile("root-span");
      const client = fileClient(file);
      const id = client.startSpan("agentRun")!;
      await client.debug("hi", {});
      client.endSpan(id);
      const events = readEvents(file);
      expect(events[0].parent_span_id).toBeNull();
      expect(events[0].span_id).toBeTruthy();
    });

    it("adoptExternalParentSpan roots every subsequent span under the external id", async () => {
      // The subprocess arrangement: the child adopts the parent process's
      // subprocessRun span id so its whole span tree nests under it.
      const file = newLogFile("adopt-external");
      const client = fileClient(file);
      client.adoptExternalParentSpan("parent-span-ext");
      const id = client.startSpan("agentRun")!;
      await client.debug("hi", {});
      client.endSpan(id);
      const events = readEvents(file);
      expect(events[0].span_id).toBe(id);
      expect(events[0].parent_span_id).toBe("parent-span-ext");
    });
  });

  describe("reopenSpan", () => {
    const key = "__span_llmCall";
    const name = "llmCall";

    it("opens a new span and saves its id in the slot", async () => {
      const file = newLogFile("reopen-new");
      const client = fileClient(file);
      const locals: Record<string, unknown> = {};
      const id = client.reopenSpan("llmCall", locals, name)!;
      expect(id).toHaveLength(12);
      expect(locals[key]).toEqual({ traceId: expect.any(String), spanId: id });
      await client.debug("hi", {});
      client.endSpan(id);
      expect(readEvents(file)[0].span_id).toBe(id);
    });

    it("reuses a saved id from the same trace", async () => {
      const file = newLogFile("reopen-reuse");
      const client = fileClient(file);
      const locals: Record<string, unknown> = {};
      const first = client.reopenSpan("llmCall", locals, name)!;
      client.endSpan(first);
      // The same slot, as a resumed run would see it after a restore.
      const second = client.reopenSpan("llmCall", locals, name)!;
      expect(second).toBe(first);
      await client.debug("hi", {});
      client.endSpan(second);
      expect(readEvents(file)[0].span_id).toBe(first);
    });

    it("replaces an id saved by another trace", () => {
      const client = fileClient(newLogFile("reopen-other-trace"));
      const locals: Record<string, unknown> = {
        [key]: { traceId: "someone-else", spanId: "abcDEF123_-x" },
      };
      const id = client.reopenSpan("llmCall", locals, name)!;
      expect(id).not.toBe("abcDEF123_-x");
      expect(locals[key]).toEqual({ traceId: expect.any(String), spanId: id });
      client.endSpan(id);
    });

    it("replaces a malformed id instead of logging under it", () => {
      const client = fileClient(newLogFile("reopen-malformed"));
      const first = client.reopenSpan("llmCall", {}, name)!;
      client.endSpan(first);
      const traceId = (client as any).traceId as string;
      const locals: Record<string, unknown> = {
        [key]: { traceId, spanId: "../../etc/passwd" },
      };
      const id = client.reopenSpan("llmCall", locals, name)!;
      expect(id).toMatch(/^[A-Za-z0-9_-]{12}$/);
      client.endSpan(id);
    });

    it("writes nothing when observability is off", () => {
      const client = fileClient(newLogFile("reopen-disabled"), { observability: false });
      const locals: Record<string, unknown> = {};
      expect(client.reopenSpan("llmCall", locals, name)).toBeUndefined();
      expect(locals).toEqual({});
    });
  });

  describe("branch span isolation", () => {
    it("snapshotStack copies the active stack and decouples it from later pushes", () => {
      const client = fileClient(newLogFile("snapshot"));
      const a = client.startSpan("agentRun")!;
      const snap = client.snapshotStack();
      const b = client.startSpan("nodeExecution")!;
      // Snapshot was taken before `b` was pushed, so it must NOT contain b.
      expect(snap.map((s) => s.spanId)).toEqual([a]);
      // And mutating the live stack must not retroactively alter the snapshot.
      expect(snap.length).toBe(1);
      client.endSpan(b);
      client.endSpan(a);
    });

    it("spans pushed through a branch logger are invisible outside it", async () => {
      const client = fileClient(newLogFile("branch-iso"));
      const outer = client.startSpan("agentRun")!;
      const parent = client.snapshotStack();
      await client.runInBranchContext(parent, async (spans) => {
        const branch = client.forBranch(new GlobalStore(), spans);
        const inner = branch.startSpan("nodeExecution");
        // Through the branch's logger, currentSpan is the branch-local push.
        expect(branch.currentSpan?.spanId).toBe(inner);
        // The client itself still logs with the root stack.
        expect(client.currentSpan?.spanId).toBe(outer);
      });
      // Back outside the branch, the outer stack must be unaffected.
      expect(client.currentSpan?.spanId).toBe(outer);
      client.endSpan(outer);
    });

    it("concurrent branches each see their own stack — no interleaving", async () => {
      const client = fileClient(newLogFile("branch-concurrent"));
      const outer = client.startSpan("agentRun")!;
      const parent = client.snapshotStack();

      // Two branches run concurrently, each with its own logger. Each
      // pushes a different span and yields control multiple times via
      // `await`. If the two loggers shared a stack, they would observe
      // each other's pushes.
      const branch0 = client.runInBranchContext(parent, async (spans) => {
        const branch = client.forBranch(new GlobalStore(), spans);
        const id = branch.startSpan("nodeExecution")!;
        await new Promise((r) => setImmediate(r));
        const top0 = branch.currentSpan?.spanId;
        await new Promise((r) => setImmediate(r));
        const top1 = branch.currentSpan?.spanId;
        branch.endSpan(id);
        return { id, top0, top1, afterEnd: branch.currentSpan?.spanId };
      });
      const branch1 = client.runInBranchContext(parent, async (spans) => {
        const branch = client.forBranch(new GlobalStore(), spans);
        const id = branch.startSpan("llmCall")!;
        await new Promise((r) => setImmediate(r));
        const top0 = branch.currentSpan?.spanId;
        await new Promise((r) => setImmediate(r));
        const top1 = branch.currentSpan?.spanId;
        branch.endSpan(id);
        return { id, top0, top1, afterEnd: branch.currentSpan?.spanId };
      });

      const [b0, b1] = await Promise.all([branch0, branch1]);
      // Each branch's "currentSpan" across awaits is its own push, never
      // the sibling's push.
      expect(b0.top0).toBe(b0.id);
      expect(b0.top1).toBe(b0.id);
      expect(b1.top0).toBe(b1.id);
      expect(b1.top1).toBe(b1.id);
      expect(b0.id).not.toBe(b1.id);
      // Each branch's stack was seeded from the parent's.
      expect(b0.afterEnd).toBe(outer);
      expect(b1.afterEnd).toBe(outer);

      // The outer stack still has only the agentRun span.
      expect(client.currentSpan?.spanId).toBe(outer);
      client.endSpan(outer);
    });

    it("events emitted through a branch logger attribute to the branch's span", async () => {
      const file = newLogFile("branch-attribution");
      const client = fileClient(file);
      const outer = client.startSpan("agentRun")!;
      const parent = client.snapshotStack();
      let inner: string | undefined;
      await client.runInBranchContext(parent, async (spans) => {
        const branch = client.forBranch(new GlobalStore(), spans);
        inner = branch.startSpan("nodeExecution")!;
        await branch.debug("inside-branch", {});
        branch.endSpan(inner);
      });
      client.endSpan(outer);
      const events = readEvents(file);
      expect(events).toHaveLength(1);
      // The debug event is attributed to the branch's nodeExecution span,
      // which nests under the outer agentRun span.
      expect(events[0].parent_span_id).toBe(outer);
      expect(events[0].span_id).toBe(inner);
    });

    it("a branch ending a span it never opened is a no-op on the parent stack", async () => {
      const client = fileClient(newLogFile("branch-no-parent-pop"));
      const outer = client.startSpan("agentRun")!;
      const parent = client.snapshotStack();
      await client.runInBranchContext(parent, async (spans) => {
        const branch = client.forBranch(new GlobalStore(), spans);
        // Try to pop the parent's outer span through the branch's logger.
        // The branch's stack includes `outer`, but ending it pops only the
        // branch's *local* copy — it must not pop the real outer stack.
        branch.endSpan(outer);
        expect(branch.currentSpan).toBeUndefined();
      });
      // The parent's outer span is still active.
      expect(client.currentSpan?.spanId).toBe(outer);
      client.endSpan(outer);
      expect(client.currentSpan).toBeUndefined();
    });
  });

  describe("event method shapes", () => {
    it("node events log the node's state without ctx and run", async () => {
      const file = newLogFile("node-state");
      const client = fileClient(file);
      const state = {
        messages: { threads: {} },
        data: { answer: 42 },
        ctx: { stateStack: { stack: ["a large stack"] } },
        isResume: false,
        run: { ctx: {}, stack: {} },
      };
      await client.enterNode({ nodeId: "main", data: state });
      await client.followEdge({
        fromNodeId: "main",
        toNodeId: "next",
        isConditionalEdge: false,
        data: state,
      });
      await client.exitNode({ nodeId: "next", data: state });
      const events = readEvents(file);
      expect(events.map((evt) => evt.data.type)).toEqual(["enterNode", "followEdge", "exitNode"]);
      for (const evt of events) {
        expect(evt.data.data).toEqual({
          messages: { threads: {} },
          data: { answer: 42 },
          isResume: false,
        });
      }
    });

    it("omits picture bytes from an event when nothing is tagged for redaction", async () => {
      const file = newLogFile("picture");
      const client = fileClient(file);
      const base64 = Buffer.alloc(6000, 7).toString("base64");
      const attachment = {
        type: "image",
        source: { kind: "base64", base64, mimeType: "image/png" },
      };
      await client.agentStart({ entryNode: "main", args: { attachment } });
      const [evt] = readEvents(file);
      expect(JSON.stringify(evt)).not.toContain(base64);
      expect(evt.data.args.attachment.source.base64).toBe("[image/png: 6000 bytes omitted]");
    });

    it("the node that ends a run leaves its return value to agentEnd", async () => {
      const file = newLogFile("exit-ends-run");
      const client = fileClient(file);
      const state = { messages: { threads: {} }, data: { answer: 42 }, isResume: false };
      await client.exitNode({ nodeId: "main", data: state, endsRun: true });
      const [evt] = readEvents(file);
      expect(evt.data.data).toEqual({ messages: { threads: {} }, isResume: false });
    });

    it("the node that ends a run still logs the interrupts it paused on", async () => {
      const file = newLogFile("exit-ends-run-interrupts");
      const client = fileClient(file);
      const interrupt = { type: "interrupt", effect: "std::read", checkpointId: 1 };
      const state = { messages: { threads: {} }, data: [interrupt] };
      await client.exitNode({ nodeId: "main", data: state, endsRun: true });
      const [evt] = readEvents(file);
      expect(evt.data.data.data).toEqual([interrupt]);
    });

    it("a node that does not end the run logs its return value", async () => {
      const file = newLogFile("exit-not-ends-run");
      const client = fileClient(file);
      await client.exitNode({ nodeId: "main", data: { data: { answer: 42 } } });
      const [evt] = readEvents(file);
      expect(evt.data.data.data).toEqual({ answer: 42 });
    });

    it("cuts a value over the configured maxValueChars", async () => {
      const file = newLogFile("max-value-chars");
      const client = fileClient(file, { maxValueChars: 500 });
      await client.agentEnd({ entryNode: "main", result: "r".repeat(2000), timeTaken: 1 });
      const [evt] = readEvents(file);
      expect(evt.data.result.length).toBeLessThanOrEqual(500);
      expect(evt.data.truncated).toBe(true);
    });

    it("keeps a 40,000-character value whole under the default cap", async () => {
      const file = newLogFile("default-max-value-chars");
      const client = fileClient(file);
      await client.agentEnd({ entryNode: "main", result: "r".repeat(40_000), timeTaken: 1 });
      const [evt] = readEvents(file);
      expect(evt.data.result).toHaveLength(40_000);
      expect(evt.data).not.toHaveProperty("truncated");
    });

    it("a node event whose state is not an object logs it as it is", async () => {
      const file = newLogFile("node-state-primitive");
      const client = fileClient(file);
      await client.exitNode({ nodeId: "main", data: 5 });
      const [evt] = readEvents(file);
      expect(evt.data.data).toBe(5);
    });

    it("agentStart emits the right type and entryNode", async () => {
      const file = newLogFile("agent-start");
      const client = fileClient(file);
      await client.agentStart({ entryNode: "main", args: { x: 1 } });
      const [evt] = readEvents(file);
      expect(evt.data.type).toBe("agentStart");
      expect(evt.data.entryNode).toBe("main");
      expect(evt.data.args).toEqual({ x: 1 });
      expect(evt.data).not.toHaveProperty("input");
      expect(evt.data).not.toHaveProperty("code");
    });

    it("agentStart records the input and the configured code identity", async () => {
      const file = newLogFile("agent-start-code");
      const code = {
        entry: "a.agency",
        closureHash: "h",
        closure: [{ file: "a.agency", sha256: "s" }],
      };
      const client = fileClient(file, { code });
      await client.agentStart({ entryNode: "main", args: {}, input: "hello" });
      const [evt] = readEvents(file);
      expect(evt.data.input).toBe("hello");
      expect(evt.data.code).toEqual(code);
    });

    it("agentEnd includes timeTaken and tokenStats", async () => {
      const file = newLogFile("agent-end");
      const client = fileClient(file);
      await client.agentEnd({
        entryNode: "main",
        result: { ok: true },
        timeTaken: 42,
        tokenStats: {
          usage: { totalTokens: 100 },
          cost: { totalCost: 0.01 },
        },
      });
      const [evt] = readEvents(file);
      expect(evt.data.type).toBe("agentEnd");
      expect(evt.data.timeTaken).toBe(42);
      expect(evt.data.tokenStats.usage.totalTokens).toBe(100);
      expect(evt.data.tokenStats.cost.totalCost).toBe(0.01);
    });

    it("promptCompletion includes usage, cost, stream, and thread metadata", async () => {
      const file = newLogFile("prompt");
      const client = fileClient(file);
      await client.promptCompletion({
        messages: [],
        completion: {},
        usage: { inputTokens: 10, outputTokens: 20 },
        cost: { totalCost: 0.005 },
        stream: false,
        threadIdentity: "message-thread-1",
        threadLabel: "worker",
      });
      const [evt] = readEvents(file);
      expect(evt.data.type).toBe("promptCompletion");
      expect(evt.data.usage.inputTokens).toBe(10);
      expect(evt.data.cost.totalCost).toBe(0.005);
      expect(evt.data.stream).toBe(false);
      expect(evt.data.threadIdentity).toBe("message-thread-1");
      expect(evt.data.threadLabel).toBe("worker");
    });

    it("logs the first call on a thread whole and later calls as changes", async () => {
      const file = newLogFile("prompt-changes");
      const client = fileClient(file);
      const one = { role: "user", content: "one" };
      const two = { role: "user", content: "two" };
      await client.promptCompletion({ messages: [one], completion: {}, threadIdentity: "th" });
      await client.promptCompletion({ messages: [one, two], completion: {}, threadIdentity: "th" });
      const [first, second] = readEvents(file);
      expect(first.data.messages).toEqual([one]);
      expect(first.data.threadCall).toBe(1);
      expect(first.data.logWriter).toMatch(/^[A-Za-z0-9_-]{12}$/);
      expect(second.data.messages).toBeUndefined();
      expect(second.data.keptMessages).toBe(1);
      expect(second.data.newMessages).toEqual([two]);
      expect(second.data.threadCall).toBe(2);
      expect(second.data.logWriter).toBe(first.data.logWriter);
    });

    it("two branch loggers share one record per thread", async () => {
      const file = newLogFile("prompt-branches");
      const client = fileClient(file);
      const one = { role: "user", content: "one" };
      const two = { role: "user", content: "two" };
      const branchA = client.forBranch(new GlobalStore(), []);
      const branchB = client.forBranch(new GlobalStore(), []);
      await branchA.promptCompletion({ messages: [one], completion: {}, threadIdentity: "th" });
      await branchB.promptCompletion({
        messages: [one, two],
        completion: {},
        threadIdentity: "th",
      });
      const [first, second] = readEvents(file);
      expect(second.data.threadCall).toBe(2);
      expect(second.data.keptMessages).toBe(1);
      expect(second.data.logWriter).toBe(first.data.logWriter);
    });

    it("a thread with no identity is always logged whole", async () => {
      const file = newLogFile("prompt-no-identity");
      const client = fileClient(file);
      const one = { role: "user", content: "one" };
      await client.promptCompletion({ messages: [one], completion: {}, threadIdentity: null });
      await client.promptCompletion({ messages: [one], completion: {}, threadIdentity: null });
      for (const evt of readEvents(file)) {
        expect(evt.data.messages).toEqual([one]);
        expect(evt.data.logWriter).toBeUndefined();
        expect(evt.data.threadCall).toBeUndefined();
      }
    });

    it("two clients get different writer ids", async () => {
      const file = newLogFile("prompt-two-clients");
      const message = { role: "user", content: "one" };
      await fileClient(file).promptCompletion({
        messages: [message],
        completion: {},
        threadIdentity: "th",
      });
      await fileClient(file).promptCompletion({
        messages: [message],
        completion: {},
        threadIdentity: "th",
      });
      const [first, second] = readEvents(file);
      expect(second.data.logWriter).not.toBe(first.data.logWriter);
    });

    it("a client given a writer continues it", async () => {
      const file = newLogFile("prompt-given-writer");
      const writer = newLogWriter();
      const one = { role: "user", content: "one" };
      const two = { role: "user", content: "two" };
      await fileClient(file, { writer }).promptCompletion({
        messages: [one],
        completion: {},
        threadIdentity: "th",
      });
      await fileClient(file, { writer }).promptCompletion({
        messages: [one, two],
        completion: {},
        threadIdentity: "th",
      });
      const [first, second] = readEvents(file);
      expect(second.data.threadCall).toBe(2);
      expect(second.data.keptMessages).toBe(1);
      expect(second.data.logWriter).toBe(first.data.logWriter);
    });

    it("promptCompletion logs the offered tools by name only", async () => {
      const file = newLogFile("prompt-tool-names");
      const client = fileClient(file);
      await client.promptCompletion({
        messages: [],
        completion: {},
        tools: [
          { name: "read", description: "Read a file.", schema: { type: "object" } },
          { name: "grep", description: "Search files.", schema: { type: "object" } },
        ],
      });
      const [evt] = readEvents(file);
      expect(evt.data.tools).toEqual(["read", "grep"]);
      expect(toolsOf(evt)).toEqual(["read", "grep"]);
    });

    it("promptCompletion posts reasoningEffort", async () => {
      const file = newLogFile("prompt-reasoning-effort");
      const client = fileClient(file);
      await client.promptCompletion({ messages: [], completion: {}, reasoningEffort: "high" });
      const [evt] = readEvents(file);
      expect(evt.data.reasoningEffort).toBe("high");
    });

    it("reasoningEffort is null when absent", async () => {
      const file = newLogFile("prompt-no-reasoning-effort");
      const client = fileClient(file);
      await client.promptCompletion({ messages: [], completion: {} });
      const [evt] = readEvents(file);
      expect(evt.data.reasoningEffort).toBeNull();
    });

    it("promptCompletion writes null thread metadata when absent", async () => {
      const file = newLogFile("prompt-no-thread-metadata");
      const client = fileClient(file);
      await client.promptCompletion({ messages: [], completion: {} });
      const [evt] = readEvents(file);
      expect(evt.data.threadIdentity).toBeNull();
      expect(evt.data.threadLabel).toBeNull();
    });

    /**
     * Drives the new embed event end-to-end through the file sink.
     * Asserts the shape we promised in the docstring: preview is the
     * caller-supplied slice (we don't re-truncate on the client side),
     * dimensions / inputCount / phase travel through, and vectors are
     * never serialized — only their length.
     */
    it("embedCompletion includes preview, dimensions, phase", async () => {
      const file = newLogFile("embed");
      const client = fileClient(file);
      await client.embedCompletion({
        inputPreview: "Mom likes pottery",
        inputCount: 1,
        model: "text-embedding-3-small",
        dimensions: 1536,
        timeTaken: 42,
        usage: { inputTokens: 4 },
        phase: "new-observation",
      });
      const [evt] = readEvents(file);
      expect(evt.data.type).toBe("embedCompletion");
      expect(evt.data.inputPreview).toBe("Mom likes pottery");
      expect(evt.data.inputCount).toBe(1);
      expect(evt.data.model).toBe("text-embedding-3-small");
      expect(evt.data.dimensions).toBe(1536);
      expect(evt.data.timeTaken).toBe(42);
      expect(evt.data.phase).toBe("new-observation");
      // The on-the-wire payload must not carry the actual vector.
      // (We don't pass `vector` at the API; this guards the field
      // doesn't accidentally appear via some shared envelope.)
      expect(evt.data).not.toHaveProperty("vector");
      expect(evt.data).not.toHaveProperty("embeddings");
    });

    /**
     * Lock-in that the new memory SpanTypes are accepted by `startSpan`
     * (they're a closed union and a typo here would not be a runtime
     * error, only a type error — this asserts the runtime behaviour
     * for completeness).
     */
    it("startSpan accepts the new memory and embedding span types", async () => {
      const file = newLogFile("memspans");
      const client = fileClient(file);
      const ids: (string | undefined)[] = [];
      ids.push(client.startSpan("memoryRemember"));
      ids.push(client.startSpan("memoryRecall"));
      ids.push(client.startSpan("memoryForget"));
      ids.push(client.startSpan("memoryCompaction"));
      ids.push(client.startSpan("embedding"));
      // All five returned a non-empty id (i.e. were not rejected).
      for (const id of ids) expect(typeof id).toBe("string");
      // Close in reverse order to match the stack discipline.
      for (let i = ids.length - 1; i >= 0; i--) client.endSpan(ids[i]);
    });

    it("interruptThrown emits only interruptId + interruptData", async () => {
      const file = newLogFile("intr-thrown");
      const client = fileClient(file);
      await client.interruptThrown({
        interruptId: "i1",
        interruptData: { foo: "bar" },
      });
      const [evt] = readEvents(file);
      expect(evt.data.type).toBe("interruptThrown");
      expect(evt.data.interruptId).toBe("i1");
      expect(evt.data.interruptData).toEqual({ foo: "bar" });
      // Dropped fields should not be present.
      expect(evt.data).not.toHaveProperty("functionName");
      expect(evt.data).not.toHaveProperty("sourceLocation");
    });

    it("handlerDecision emits decision + value", async () => {
      const file = newLogFile("handler");
      const client = fileClient(file);
      await client.handlerDecision({
        interruptId: "i1",
        handlerIndex: 0,
        decision: "approve",
        value: 42,
      });
      const [evt] = readEvents(file);
      expect(evt.data.type).toBe("handlerDecision");
      expect(evt.data.decision).toBe("approve");
      expect(evt.data.value).toBe(42);
    });

    it("handlerDecision logs the interrupt's effect and message without its data", async () => {
      const file = newLogFile("handler-no-data");
      const client = fileClient(file);
      await client.handlerDecision({
        interruptId: "i1",
        handlerIndex: 0,
        decision: "approve",
        interrupt: {
          effect: "std::edit",
          message: "Edit a.txt?",
          data: { before: "x", after: "y" },
        },
      });
      const [evt] = readEvents(file);
      expect(evt.data.interrupt).toEqual({ effect: "std::edit", message: "Edit a.txt?" });
    });

    it("interruptResolved logs the whole interrupt", async () => {
      const file = newLogFile("resolved-with-data");
      const client = fileClient(file);
      const interrupt = { effect: "std::edit", message: "Edit a.txt?", data: { before: "x" } };
      await client.interruptResolved({
        interruptId: "i1",
        outcome: "approved",
        resolvedBy: "handler",
        interrupt,
      });
      const [evt] = readEvents(file);
      expect(evt.data.interrupt).toEqual(interrupt);
    });

    it("interruptResolved emits outcome + resolvedBy", async () => {
      const file = newLogFile("intr-resolved");
      const client = fileClient(file);
      await client.interruptResolved({
        interruptId: "i1",
        outcome: "approved",
        resolvedBy: "handler",
      });
      const [evt] = readEvents(file);
      expect(evt.data.type).toBe("interruptResolved");
      expect(evt.data.outcome).toBe("approved");
      expect(evt.data.resolvedBy).toBe("handler");
    });

    it("checkpointCreated emits reason + sourceLocation", async () => {
      const file = newLogFile("cp-created");
      const client = fileClient(file);
      await client.checkpointCreated({
        checkpointId: 1,
        reason: "interrupt",
        sourceLocation: { moduleId: "m", scopeName: "s", stepPath: "p" },
      });
      const [evt] = readEvents(file);
      expect(evt.data.type).toBe("checkpointCreated");
      expect(evt.data.reason).toBe("interrupt");
      expect(evt.data.sourceLocation.moduleId).toBe("m");
    });

    it("checkpointRestored emits restoreCount + overrides", async () => {
      const file = newLogFile("cp-restored");
      const client = fileClient(file);
      await client.checkpointRestored({
        checkpointId: 1,
        restoreCount: 3,
        maxRestores: 100,
        overrides: { args: true, globals: false },
      });
      const [evt] = readEvents(file);
      expect(evt.data.type).toBe("checkpointRestored");
      expect(evt.data.restoreCount).toBe(3);
      expect(evt.data.overrides.args).toBe(true);
    });

    it("forkStart, forkBranchEnd, forkEnd carry forkId + mode", async () => {
      const file = newLogFile("fork-events");
      const client = fileClient(file);
      await client.forkStart({ forkId: "f1", mode: "all", branchCount: 2 });
      await client.forkBranchEnd({
        forkId: "f1",
        branchIndex: 0,
        outcome: "success",
        timeTaken: 1,
      });
      await client.forkBranchEnd({
        forkId: "f1",
        branchIndex: 1,
        outcome: "failure",
        timeTaken: 2,
      });
      await client.forkEnd({ forkId: "f1", mode: "all", timeTaken: 3 });
      const events = readEvents(file).map((e) => e.data);
      expect(events.map((e) => e.type)).toEqual([
        "forkStart",
        "forkBranchEnd",
        "forkBranchEnd",
        "forkEnd",
      ]);
      expect(events[1].outcome).toBe("success");
      expect(events[2].outcome).toBe("failure");
    });

    it("decisionBatch carries forkId, reason, and the groups", async () => {
      const file = newLogFile("decision-batch");
      const client = fileClient(file);
      await client.decisionBatch({
        forkId: "f1",
        reason: "idle",
        groups: [{ model: "jev-1.13", armKeys: ["a", "b"], callCount: 2, questionCount: 3 }],
        timeTaken: 5,
      });
      const events = readEvents(file).map((e) => e.data);
      expect(events[0].type).toBe("decisionBatch");
      expect(events[0].reason).toBe("idle");
      expect(events[0].groups).toHaveLength(1);
      expect(events[0].groups[0].questionCount).toBe(3);
    });

    it("threadCreated emits threadType + parentThreadId", async () => {
      const file = newLogFile("thread");
      const client = fileClient(file);
      await client.threadCreated({ threadId: "0", threadType: "thread" });
      await client.threadCreated({
        threadId: "1",
        threadType: "subthread",
        parentThreadId: "0",
      });
      const events = readEvents(file).map((e) => e.data);
      expect(events[0].threadType).toBe("thread");
      expect(events[1].threadType).toBe("subthread");
      expect(events[1].parentThreadId).toBe("0");
    });

    it("threadEndHookError emits threadId + error", async () => {
      const file = newLogFile("thread-end-hook-err");
      const client = fileClient(file);
      await client.threadEndHookError({
        threadId: "t1",
        error: "boom from onThreadEnd dispatcher",
      });
      const [evt] = readEvents(file);
      expect(evt.data.type).toBe("threadEndHookError");
      expect(evt.data.threadId).toBe("t1");
      expect(evt.data.error).toBe("boom from onThreadEnd dispatcher");
    });

    it("error emits errorType + classification fields", async () => {
      const file = newLogFile("error");
      const client = fileClient(file);
      await client.error({
        errorType: "toolError",
        message: "boom",
        functionName: "doStuff",
        neverStarted: true,
        destructiveRan: false,
      });
      const [evt] = readEvents(file);
      expect(evt.data.type).toBe("error");
      expect(evt.data.errorType).toBe("toolError");
      expect(evt.data.functionName).toBe("doStuff");
      expect(evt.data.neverStarted).toBe(true);
      expect(evt.data.destructiveRan).toBe(false);
    });
  });

  describe("runMetadata follow-up on agentStart", () => {
    it("agentStart triggers a runMetadata event when metadata is configured", async () => {
      const file = newLogFile("metadata");
      const client = fileClient(file, {
        metadata: {
          environment: "test",
          tags: ["x", "y"],
        },
      });
      await client.agentStart({ entryNode: "main" });
      const events = readEvents(file).map((e) => e.data);
      expect(events[0].type).toBe("agentStart");
      expect(events[1].type).toBe("runMetadata");
      expect(events[1].environment).toBe("test");
      expect(events[1].tags).toEqual(["x", "y"]);
    });

    it("agentStart does NOT emit runMetadata when metadata is absent", async () => {
      const file = newLogFile("no-metadata");
      const client = fileClient(file);
      await client.agentStart({ entryNode: "main" });
      const events = readEvents(file).map((e) => e.data);
      expect(events).toHaveLength(1);
      expect(events[0].type).toBe("agentStart");
    });
  });

  describe("zero-overhead invariant (white-box)", () => {
    it("post() short-circuits before serialization when disabled", async () => {
      const file = newLogFile("zero");
      const stringifySpy = vi.spyOn(JSON, "stringify");
      const client = fileClient(file, { observability: false });

      // Reset the spy counter — fileClient construction may stringify config.
      stringifySpy.mockClear();

      await client.debug("a", {});
      await client.agentStart({ entryNode: "main" });
      await client.promptCompletion({ messages: [], completion: {} });
      client.startSpan("agentRun");
      client.endSpan();

      expect(stringifySpy).not.toHaveBeenCalled();
      expect(fs.existsSync(file)).toBe(false);
    });
  });

  it("promptStart posts the small request-shape payload and nothing heavy", async () => {
    const file = tmpLogFile("prompt-start");
    tmpDirs.push(path.dirname(file));
    const client = fileClient(file);
    await client.promptStart({
      model: '"test-model"',
      threadId: "7",
      messageCount: 3,
      toolCount: 2,
      hasResponseFormat: true,
      maxTokens: 2000,
    });
    const events = readEvents(file);
    expect(events).toHaveLength(1);
    expect(events[0].data).toMatchObject({
      type: "promptStart",
      model: '"test-model"',
      threadId: "7",
      messageCount: 3,
      toolCount: 2,
      hasResponseFormat: true,
      maxTokens: 2000,
    });
    // Payload-bloat guard: the request CONTENT stays on promptCompletion.
    expect(events[0].data).not.toHaveProperty("messages");
    expect(events[0].data).not.toHaveProperty("tools");
  });

  it("promptStart normalizes absent threadId/maxTokens to null", async () => {
    const file = tmpLogFile("prompt-start-nulls");
    tmpDirs.push(path.dirname(file));
    const client = fileClient(file);
    await client.promptStart({
      messageCount: 1,
      toolCount: 0,
      hasResponseFormat: false,
    });
    const events = readEvents(file);
    expect(events[0].data.threadId).toBeNull();
    expect(events[0].data.maxTokens).toBeNull();
  });

  it("promptCancelled posts a tiny terminator", async () => {
    const file = tmpLogFile("prompt-cancelled");
    tmpDirs.push(path.dirname(file));
    const client = fileClient(file);
    await client.promptCancelled({ threadId: "3" });
    const events = readEvents(file);
    expect(events[0].data).toMatchObject({ type: "promptCancelled", threadId: "3" });
  });

  it("threadEndHooks start/end events post their payloads", async () => {
    const file = tmpLogFile("hooks-pair");
    tmpDirs.push(path.dirname(file));
    const client = fileClient(file);
    await client.threadEndHooksStart({
      threadId: "t3",
      eagerSummarize: true,
      messageCount: 5,
    });
    await client.threadEndHooksEnd({ threadId: "t3", timeTaken: 12.5 });
    const events = readEvents(file);
    expect(events.map((e) => e.data.type)).toEqual(["threadEndHooksStart", "threadEndHooksEnd"]);
    expect(events[0].data).toMatchObject({ eagerSummarize: true, messageCount: 5 });
    expect(events[1].data).toMatchObject({ threadId: "t3", timeTaken: 12.5 });
  });
});

describe("getStatelogClient", () => {
  it("plumbs logFile through to the client", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "statelog-getter-"));
    try {
      const file = path.join(dir, "events.jsonl");
      const client = getStatelogClient({
        host: "",
        projectId: "p",
        observability: true,
        logFile: file,
      });
      await client.debug("hi", {});
      expect(fs.existsSync(file)).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
