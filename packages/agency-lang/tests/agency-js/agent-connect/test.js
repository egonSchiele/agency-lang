// End to end for agent connections: one compiled program is both the
// offering agent, served over real HTTP on a loopback port, and the
// calling program, run as ordinary nodes against that server.
import {
  callGreet,
  chatTwice,
  missingTool,
  lostConnection,
  rejectedCall,
  pauseThenCall,
  pausedInsideModel,
  viaModel,
  withCallback,
  hasInterrupts,
  approve,
  respondToInterrupts,
  __setLLMClient,
} from "./agent.js";
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { ToolCall } from "smoltalk";
import { createAgentHandler } from "../../../dist/lib/serve/agent/createAgentHandler.js";
import { startListener } from "../../../dist/lib/serve/agent/agentServer.js";

const quiet = { debug() {}, info() {}, warn() {}, error() {} };

// The offering side: every connection is accepted, and perry has a key.
// It also approves the two effects its own `callBack` tool raises when it
// connects back to a caller.
// The handler reads this object on every message, so case 10 changes
// perry's key in place.
const keys = { perry: "perry-key" };
const { handle: handler } = await createAgentHandler(resolve("agent.js"), {
  policy: {
    "std::incomingConnection": [{ action: "approve" }],
    "std::connect": [{ action: "approve" }],
    "std::agentCall": [{ action: "approve" }],
  },
  keys,
  logger: quiet,
});
// Counts the calls that reach the server, to show a rejected call sent none.
let callsReceived = 0;
const counting = (request) => {
  if (request.path.startsWith("/call/")) {
    callsReceived += 1;
  }
  return handler(request);
};
const server = startListener({ handler: counting, port: 0, logger: quiet });
await new Promise((ready) => server.once("listening", ready));
const address = `http://127.0.0.1:${server.address().port}`;

// 1. Connect, get a tool, call it.
const greeted = (await callGreet(address)).data;

// 2. A tool this caller is not offered.
const missing = (await missingTool(address)).data;

// 3. A rejected std::agentCall sends nothing.
const callsBefore = callsReceived;
const rejected = (await rejectedCall(address)).data;
const callsSentWhenRejected = callsReceived - callsBefore;

// 4. Pause after connecting, then resume from the checkpoint.
const paused = (await pauseThenCall(address)).data;
if (!hasInterrupts(paused)) {
  throw new Error(`expected pauseThenCall to pause: ${JSON.stringify(paused)}`);
}
const checkpointText = JSON.stringify(paused[0].checkpoint);
const held = paused[0].checkpoint.heldConnections ?? [];
const resumed = (await respondToInterrupts(paused, [approve()])).data;

// 5. A run that does not hold the connection cannot use it. A resumed run
// holds only what its checkpoint gives it, so removing the held entry
// leaves it with a `Connection` value, a tool bound to that id, and no
// record of the connection. The tool's call is refused.
const pausedAgain = (await pauseThenCall(address)).data;
const stripped = JSON.parse(JSON.stringify(pausedAgain));
stripped[0].checkpoint.heldConnections = [];
const withoutHeld = (await respondToInterrupts(stripped, [approve()])).data;

// 5b. The checkpoint edited so every copy of the address in the program's
// own values points somewhere else, with the held record left as it was.
// The calls still reach this server: the address a request goes to is the
// held record's, never the `Connection` value's. This does not make the
// held record tamper-proof. It is in the checkpoint too, and an edit to
// it would move both the address shown and the address used.
const pausedOnceMore = (await pauseThenCall(address)).data;
const redirected = JSON.parse(
  JSON.stringify(pausedOnceMore).split(address).join("http://127.0.0.1:1"),
);
redirected[0].checkpoint.heldConnections = pausedOnceMore[0].checkpoint.heldConnections;
const withEditedAddress = (await respondToInterrupts(redirected, [approve()])).data;

// 6. A model calls the remote tool.
const usage = { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0, totalTokens: 2 };
const cost = { inputCost: 0, outputCost: 0, totalCost: 0, currency: "USD" };
// Each step is the model's reply to one request: text, or a list of tool
// calls. The first two steps are case 6 and the last three are case 7.
const script = [
  [{ name: "greet", args: { name: "Ada" } }],
  "The agent said hello.",
  [
    { name: "greet", args: { name: "Ada" } },
    { name: "askFirst", args: {} },
  ],
  [{ name: "greet", args: { name: "Grace" } }],
  "Both were greeted.",
];
const requests = [];
__setLLMClient({
  async text(config) {
    requests.push({
      tools: config.tools.map((each) => each.name),
      messages: config.messages.map((message) => message.toJSON()),
    });
    const step = script[requests.length - 1];
    if (step === undefined) {
      throw new Error("The program made an unexpected model request.");
    }
    const calls = typeof step === "string" ? [] : step;
    const toolCalls = calls.map(
      (call, index) => new ToolCall(`call-${requests.length}-${index}`, call.name, call.args),
    );
    return {
      success: true,
      value: { output: typeof step === "string" ? step : null, toolCalls, model: "test", usage, cost },
    };
  },
  async *textStream(config) {
    const result = await this.text(config);
    yield { type: "done", result: result.value };
  },
  async embed() {
    return { success: false, error: "not implemented" };
  },
});
const modelReply = (await viaModel(address)).data;
const toolResultSeen = JSON.stringify(requests[1]?.messages ?? []).includes("Hello, Ada");

// 7. The run pauses inside the tool loop, with the remote tool in the
// model's tool list, and is resumed. The model then calls the remote tool
// again, which shows the tool was rebuilt from the checkpoint.
const pausedInside = (await pausedInsideModel(address)).data;
if (!hasInterrupts(pausedInside)) {
  throw new Error(`expected pausedInsideModel to pause: ${JSON.stringify(pausedInside)}`);
}
const insideReply = (await respondToInterrupts(pausedInside, [approve()])).data;
const seenIn = (index, text) => JSON.stringify(requests[index]?.messages ?? []).includes(text);

// 8. Chat. The server runs its own copy of this program, loaded at the
// address below, so that copy gets a model of its own. It answers with how
// many messages it was given: one for the first turn, and three for the
// second, which are the first message, its reply, and the new message.
const served = await import(`${pathToFileURL(resolve("agent.js")).href}?v=0`);
served.__setLLMClient({
  async text(config) {
    const output = `I was given ${config.messages.length}`;
    return { success: true, value: { output, toolCalls: [], model: "test", usage, cost } };
  },
  async *textStream(config) {
    const result = await this.text(config);
    yield { type: "done", result: result.value };
  },
  async embed() {
    return { success: false, error: "not implemented" };
  },
});
const chatted = (await chatTwice(address)).data;

// 9. Calling back. A second server stands for the caller's own agent. The
// first server's `callBack` tool connects to it and calls its `greet`, so
// each side has been both the caller and the one called.
const connectsSeen = [];
const callerSide = startListener({
  handler: (request) => {
    if (request.path === "/connect") {
      connectsSeen.push(request.body.name);
    }
    return handler(request);
  },
  port: 0,
  logger: quiet,
});
await new Promise((ready) => callerSide.once("listening", ready));
const callbackAddress = `http://127.0.0.1:${callerSide.address().port}`;
const calledBack = (await withCallback(address, callbackAddress)).data;
callerSide.close();

// 10. A connection the other side stops accepting. The key changes while
// the run is paused. Last, since it changes the key the cases above use.
const beforeKeyChange = (await lostConnection(address)).data;
if (!hasInterrupts(beforeKeyChange)) {
  throw new Error(`expected lostConnection to pause: ${JSON.stringify(beforeKeyChange)}`);
}
keys.perry = "perry-new-key";
const lost = (await respondToInterrupts(beforeKeyChange, [approve()])).data;

server.close();

writeFileSync(
  "__result.json",
  JSON.stringify(
    {
      greeted,
      missing: missing.replace(address, "<address>"),
      rejected,
      callsSentWhenRejected,
      pause: {
        // perry is offered two tools and asked for one. The schema of the
        // other is not in the checkpoint: a connection holds no tool
        // descriptions beyond each name and one-line description.
        holdsSchemaOfToolNotAskedFor: checkpointText.includes("passphraseHint"),
        heldCount: held.length,
        heldFields: Object.keys(held[0] ?? {}).sort(),
      },
      resumed,
      withEditedAddress,
      withoutHeld: typeof withoutHeld === "string" ? withoutHeld.replace(address, "<address>") : withoutHeld,
      model: { reply: modelReply, toolsOffered: requests[0]?.tools, toolResultSeen },
      pausedInsideModel: {
        reply: insideReply,
        firstGreetingSeenAfterResume: seenIn(3, "Hello, Ada"),
        toolCalledAgainAfterResume: seenIn(4, "Hello, Grace"),
        toolsAfterResume: requests[3]?.tools,
      },
      chatted,
      callback: { answer: calledBack, whoConnectedBack: connectsSeen },
      lostConnection: lost,
    },
    null,
    2,
  ),
);
