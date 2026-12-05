// Stands for a session started with `agency agent --serve`: it opens the
// listener in this process, and then asks it questions the way another
// agent would. The model is scripted. Its first act is to try a write,
// and its reply is what the write tool told it.
import { statSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { ToolCall } from "smoltalk";
import { callTool, openConnection } from "../../../dist/lib/runtime/connections/agentClient.js";
import {
  _servingAddress,
  _servingAgents,
  _startServing,
} from "../../../dist/lib/stdlib/agentServe.js";

const project = process.env.SERVE_PROJECT;
const home = process.env.AGENCY_AGENT_HOME;
// The answering run reads the session's own command line.
process.argv = [process.argv[0], "agent", "--serve"];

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
program.__setLLMClient({
  async text(config) {
    toolsOffered = (config.tools ?? []).map((tool) => tool.name);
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

const first = await _startServing("");
const second = await _startServing("");
const named = await _startServing("My Billing App!");

const where = _servingAddress(first);
const deps = { fetch: globalThis.fetch, signal: new AbortController().signal };
const connect = (key) =>
  openConnection(deps, { address: where.address, name: where.caller, key, callback: "" });

const wrongKey = await connect("not-the-key");
const noKey = await connect("");
const opened = await connect(where.key);
const ask = (message) => callTool(deps, opened.held, "chat", { message });

const wrote = await ask("write the note");
const again = await ask("and how many is that?");
// A question whose run fails must not take the session's process with it.
const broke = await ask("explode");
const afterwards = await ask("still there?");

// The talktest brain's own tool, from Agency code, against the same session.
const { askTwice } = await import("./agent.js");
const asked = await askTwice(first);

const entryMode = statSync(path.join(home, "serving", `${first}.json`)).mode & 0o777;

process.stderr.write(
  `RESULT=${JSON.stringify({
    names: [first, second, named],
    listedWithoutItself: _servingAgents().length,
    wrongKeyRefused: wrongKey.success === false,
    noKeyRefused: noKey.success === false,
    offered: opened.success ? opened.connection.offered.length : -1,
    offersChat: opened.success ? opened.connection.chat : false,
    wrote,
    again,
    failedRunAnswered: typeof broke.success === "boolean",
    afterwardsAnswered: afterwards.success === true,
    askAgentTwice: asked.data,
    answeringToolsIncludeAskAgent: toolsOffered.includes("askAgent"),
    entryMode: entryMode.toString(8),
  })}\n`,
);
process.exit(0);
