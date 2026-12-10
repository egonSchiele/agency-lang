// Stands for a session started with `agency agent --listen`: it opens the
// listener in this process, and then asks it questions the way another
// agent would. The model is scripted. Its first act is to try a write,
// and its reply is what the write tool told it.
import { statSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { ToolCall } from "smoltalk";
import { callTool, openConnection } from "../../../dist/lib/runtime/connections/agentClient.js";
import { _startServing } from "../../../dist/lib/stdlib/agentServe.js";
import { _listEntry, _servingAgents } from "../../../dist/lib/stdlib/agentList.js";

const project = process.env.SERVE_PROJECT;
const agencyHome = process.env.AGENCY_HOME;
// What a session hands its answering runs when it starts to serve.
const settings = { model: "", provider: "", context: "Answer in one line." };

// The copy of the program the handler loads: the same file, under the
// handler's own cache-bust token.
const served = path.resolve("../../../dist/lib/agents/agency-agent/served.js");
const program = await import(`${pathToFileURL(served).href}?v=0`);

const usage = { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0, totalTokens: 2 };
const cost = { inputCost: 0, outputCost: 0, totalCost: 0, currency: "USD" };
const reply = (output, toolCalls = []) => ({
  success: true,
  value: { output, toolCalls, model: "test", usage, cost },
});
const textOf = (message) =>
  typeof message.content === "string" ? message.content : JSON.stringify(message.content);

let toolsOffered = [];
let sawTheContext = false;
program.__setLLMClient({
  async text(config) {
    toolsOffered = (config.tools ?? []).map((tool) => tool.name);
    sawTheContext ||= config.messages.some((message) =>
      textOf(message).includes("Answer in one line."),
    );
    const users = config.messages.filter((message) => message.role === "user");
    const last = config.messages[config.messages.length - 1];
    if (last.role === "tool") {
      return reply(`REPLY: ${textOf(last).split("\n")[0]}`);
    }
    if (textOf(last).includes("explode")) {
      throw new Error("the model exploded");
    }
    if (textOf(last).includes("write the note")) {
      const write = new ToolCall("call-write", "write", {
        file: `${project}/note.txt`,
        content: "hello",
      });
      return reply(null, [write]);
    }
    return reply(`REPLY: ${users.length} user messages so far`);
  },
  async *textStream(config) {
    const response = await this.text(config);
    yield { type: "done", result: response.value };
  },
  async embed() {
    throw new Error("Unexpected embedding request");
  },
});

const first = await _startServing("", settings);
const second = await _startServing("", settings);
const named = await _startServing("My Billing App!", settings);

const where = await _listEntry(first);
const deps = { fetch: globalThis.fetch, signal: new AbortController().signal };
const connect = (key) =>
  openConnection(deps, { address: where.address, name: "agency-agent", key, callback: "" });

const wrongKey = await connect("not-the-key");
const noKey = await connect("");
const opened = await connect(where.key);
const ask = (message) => callTool(deps, opened.held, "chat", { message });

const wrote = await ask("write the note");
const again = await ask("and how many is that?");
// A question whose run fails must not take the session's process with it.
const broke = await ask("explode");
const afterwards = await ask("still there?");

// std::connect's askAgent, from Agency code, against the same session.
const { askTwice, askWithAGroup, connectRejected, whatTheQuestionShows } =
  await import("./agent.js");
const asked = await askTwice(first);
const askedWithAGroup = await askWithAGroup(first);
const rejected = await connectRejected(first);
const shown = await whatTheQuestionShows(first);

const entryMode = statSync(path.join(agencyHome, "agents", `${first}.json`)).mode & 0o777;

process.stderr.write(
  `RESULT=${JSON.stringify({
    names: [first, second, named],
    listedWithoutItself: (await _servingAgents()).length,
    wrongKeyRefused: wrongKey.success === false,
    noKeyRefused: noKey.success === false,
    offered: opened.success ? opened.connection.offered.length : -1,
    offersChat: opened.success ? opened.connection.chat : false,
    wrote,
    again,
    failedRun: broke,
    afterwardsAnswered: afterwards.success === true,
    askAgentTwice: asked.data,
    askAgentWithAGroup: askedWithAGroup.data,
    connectRejected: rejected.data,
    theQuestionShows: shown.data,
    // The terminal agent's own tools write files and save presets. An
    // answering run gets none of them.
    terminalAgentToolsOffered: toolsOffered.filter((name) =>
      ["learnSkill", "writeToolFor", "savePreset", "askAgent"].includes(name),
    ),
    sawTheSessionsContext: sawTheContext,
    entryMode: entryMode.toString(8),
  })}\n`,
);
process.exit(0);
