import { main, disabled, drafts, draftsDisabled, probeAndSave, __setLLMClient } from "./agent.js";
import { writeFileSync } from "fs";
import { ToolCall } from "smoltalk";

const USAGE = { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0, totalTokens: 2 };
const COST = { inputCost: 0, outputCost: 0, totalCost: 0, currency: "USD" };

// A client that replays a script of tool-call rounds, then finishes, and
// keeps the messages of its last call so the tool messages can be read.
function scriptedClient(script, toolName = "probe") {
  let round = 0;
  const client = {
    lastMessages: [],
    async text(config) {
      client.lastMessages = config.messages.map((m) => {
        const j = typeof m.toJSON === "function" ? m.toJSON() : m;
        return { role: j.role, content: j.content ?? null };
      });
      const calls = script[round++];
      if (calls === undefined) {
        return {
          success: true,
          value: { output: "done", toolCalls: [], model: "test", usage: USAGE, cost: COST },
        };
      }
      return {
        success: true,
        value: {
          output: null,
          toolCalls: calls.map(
            (args, i) =>
              new ToolCall(`call-${round}-${i}`, args.tool ?? toolName, args.args ?? args),
          ),
          model: "test",
          usage: USAGE,
          cost: COST,
        },
      };
    },
    async *textStream(config) {
      const r = await this.text(config);
      yield { type: "done", result: r.value };
    },
    async embed() {
      return { success: false, error: "not implemented" };
    },
  };
  return client;
}

function toolMessages(client) {
  return client.lastMessages
    .filter((m) => m.role === "tool")
    .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)));
}

// Five identical calls (argument order varies once), then one garbled call.
// With the default of 3: calls 1-3 run, call 4 is refused (which restarts
// the count), call 5 runs again.
const same = { query: "x" };
const script = [
  [same],
  [same],
  [{ query: "x" }],
  [same],
  [same],
  [{ query: "y", flags: '</antml name="flags">\n<parameter name="maxResults">50' }],
];

const guarded = scriptedClient(script);
__setLLMClient(guarded);
await main();
const guardedMsgs = toolMessages(guarded);

const unguarded = scriptedClient(script.slice(0, 5));
__setLLMClient(unguarded);
await disabled();
const unguardedMsgs = toolMessages(unguarded);

// The same five calls to saveDraft: 1-3 run, 4 is refused, 5 runs again.
const draft = { value: "my answer" };
const saving = scriptedClient([[draft], [draft], [draft], [draft], [draft]], "saveDraft");
__setLLMClient(saving);
await drafts();
const savingMsgs = toolMessages(saving);

// A changed draft is a new call, and starts a new count.
const changing = scriptedClient(
  [[draft], [draft], [{ value: "a better answer" }], [draft], [draft]],
  "saveDraft",
);
__setLLMClient(changing);
await drafts();

const savingUnguarded = scriptedClient([[draft], [draft], [draft], [draft], [draft]], "saveDraft");
__setLLMClient(savingUnguarded);
await draftsDisabled();

// Four rounds, each with the same probe call and a new draft. The saves do
// not reset probe's count, so its fourth call is refused.
const both = [1, 2, 3, 4].map((n) => [
  { tool: "probe", args: same },
  { tool: "saveDraft", args: { value: `draft ${n}` } },
]);
const mixed = scriptedClient(both);
__setLLMClient(mixed);
await probeAndSave();
const mixedMsgs = toolMessages(mixed);

const saved = (messages) => messages.filter((m) => m.startsWith("Draft saved")).length;

const out = {
  guardedRan: guardedMsgs.filter((m) => m === "ok:x").length,
  guardedRefused: guardedMsgs.filter((m) => m.includes("It was not run")).length,
  refusalNamesCall: guardedMsgs.some((m) => m.includes("call 4 to probe")),
  markupRefused: guardedMsgs.some((m) => m.includes("tool-call markup") && m.includes("`flags`")),
  markupNeverRan: !guardedMsgs.includes("ok:y"),
  unguardedRan: unguardedMsgs.filter((m) => m === "ok:x").length,
  draftsSaved: saved(savingMsgs),
  draftRefusals: savingMsgs.filter((m) => m.includes("call 4 to saveDraft")).length,
  fourthDraftWasRefused: savingMsgs[3].includes("It was not run"),
  changedDraftsSaved: saved(toolMessages(changing)),
  unguardedDraftsSaved: saved(toolMessages(savingUnguarded)),
  probeRanBesideSaves: mixedMsgs.filter((m) => m === "ok:x").length,
  probeRefusedBesideSaves: mixedMsgs.filter((m) => m.includes("call 4 to probe")).length,
  draftsSavedBesideProbe: saved(mixedMsgs),
};

writeFileSync("__result.json", JSON.stringify(out, null, 2));
