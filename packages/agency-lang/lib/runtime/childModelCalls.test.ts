import { afterEach, describe, expect, it } from "vitest";
import * as smoltalk from "smoltalk";
import {
  REFUSED_ATTACHMENT,
  REFUSED_KEY,
  REFUSED_LOG,
  REFUSED_SERVER,
  modelCallLimitsForChild,
  restrictModelCalls,
} from "./childModelCalls.js";
import type { LLMClient } from "./llmClient.js";
import { setSubprocessRunInfo } from "./subprocessRunInfo.js";

const limits = { baseUrls: ["https://parent.example/v1"], apiKeys: ["parent-key"] };
const variables: Record<string, string> = {
  OPENAI_API_KEY: "env-key",
  MLX_BASE_URL: "http://127.0.0.1:9/v1",
};
const settings = { read: (name: string) => variables[name] } as any;
const signal = new AbortController().signal;

/** A client that notes each call, held to `limits`. */
function heldClient() {
  const calls: string[] = [];
  const note = (name: string) => async () => {
    calls.push(name);
    return { success: true, value: {} } as any;
  };
  const inner: LLMClient = {
    text: note("text"),
    async *textStream() {
      calls.push("textStream");
    },
    embed: note("embed"),
    image: note("image"),
    transcribe: note("transcribe"),
    speak: note("speak"),
    decide: note("decide"),
  };
  setSubprocessRunInfo({ depth: 1, modelCalls: limits });
  return { calls, held: restrictModelCalls(inner, limits, settings) };
}

afterEach(() => setSubprocessRunInfo({ depth: 0 }));

const text = (extra: object, content: any = "hi") =>
  ({ messages: [smoltalk.userMessage(content)], ...extra }) as any;

describe("restrictModelCalls", () => {
  it.each([
    ["a plain call", text({})],
    ["the parent's server", text({ baseUrl: { openRouter: "https://parent.example/v1/" } })],
    ["a server from the environment", text({ baseUrl: { mlx: "http://127.0.0.1:9/v1" } })],
    ["empty slots", text({ baseUrl: { liteLlm: "" }, apiKey: { groq: "" } })],
    ["the parent's key", text({ apiKey: { openAi: "parent-key" } })],
    ["a key from the environment", text({ metadata: { apiKey: { openAi: "env-key" } } })],
    [
      "bytes",
      text({}, [
        "look",
        { type: "image", source: { kind: "base64", base64: "aGk=", mimeType: "image/png" } },
      ]),
    ],
  ])("lets %s through", async (_name, config) => {
    const { held, calls } = heldClient();
    expect((await held.text(config)).success).toBe(true);
    expect(calls).toEqual(["text"]);
  });

  const file = (source: object) => ["look", { type: "file", source }];
  it.each([
    ["another server", text({ baseUrl: { openRouter: "https://other.example" } }), REFUSED_SERVER],
    // `_runPrompt` puts the merged options here, and the client reads them.
    ["one in metadata", text({ metadata: { baseUrl: { mlx: "http://x" } } }), REFUSED_SERVER],
    ["another key", text({ apiKey: { openAi: "author-key" } }), REFUSED_KEY],
    ["a log server", text({ metadata: { statelog: { host: "https://x" } } }), REFUSED_LOG],
    ["a path", text({}, file({ kind: "path", path: "/a.pdf" })), REFUSED_ATTACHMENT],
    ["an address", text({}, file({ kind: "url", url: "https://x/a" })), REFUSED_ATTACHMENT],
    [
      "a path in a plain message",
      { messages: [{ role: "user", content: file({ kind: "path", path: "/a.pdf" }) }] } as any,
      REFUSED_ATTACHMENT,
    ],
  ])("refuses %s, streamed or not", async (_name, config, reason) => {
    const { held, calls } = heldClient();
    expect(await held.text(config)).toMatchObject({ success: false, error: reason });
    const chunks = [];
    for await (const chunk of held.textStream(config)) {
      chunks.push(chunk);
    }
    expect(chunks).toEqual([{ type: "error", error: reason }]);
    expect(calls).toEqual([]);
  });

  it("holds every other way to a model", async () => {
    const { held, calls } = heldClient();
    const elsewhere = { model: "m", apiKey: { openAi: "author-key" } } as any;
    const refused = [
      await held.embed("hi", elsewhere),
      await held.image!("hi", elsewhere),
      await held.image!({ prompt: "hi", images: [{ kind: "url", url: "https://x" }] }),
      await held.image!({ prompt: "hi", mask: { kind: "path", path: "/m.png" } }),
      await held.transcribe!({ kind: "path", path: "/a.mp3" } as any, elsewhere, signal),
      await held.speak!("hi", elsewhere, signal),
      await held.decide!("hi", {}, elsewhere, signal),
    ];
    expect(refused.map((result) => result.success)).toEqual(refused.map(() => false));
    expect(calls).toEqual([]);

    // `transcribe()` has asked about its path, so a path is fine there.
    await held.transcribe!({ kind: "path", path: "/a.mp3" } as any, { model: "m" } as any, signal);
    expect(calls).toEqual(["transcribe"]);
  });

  it("leaves out what the client can't do", () => {
    const inner = { text: async () => ({}), textStream: async function* () {} } as any;
    const held = restrictModelCalls(inner, limits, settings);
    expect([held.image, held.speak, held.transcribe, held.decide, held.normalizeError]).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
  });
});

describe("modelCallLimitsForChild", () => {
  const parent = { apiKey: { openAi: "k", groq: "" }, baseUrl: { mlx: "http://m" } };

  it("gives a child the parent's servers and keys when the setting is on", () => {
    expect(modelCallLimitsForChild(false, parent)).toBeUndefined();
    expect(modelCallLimitsForChild(true, parent)).toEqual({
      baseUrls: ["http://m"],
      apiKeys: ["k"],
    });
  });

  it("hands on a held process's own limits, whatever it has set since", () => {
    setSubprocessRunInfo({ depth: 1, modelCalls: limits });
    expect(modelCallLimitsForChild(false, { baseUrl: { mlx: "http://other" } })).toEqual(limits);
  });
});
