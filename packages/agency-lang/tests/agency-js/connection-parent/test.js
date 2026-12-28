// End to end for a connection that holds the `parent` scope. served.agency
// is an ordinary agent, served over real HTTP on a loopback port.
// agent.agency connects to it, is granted the scope, and calls it. The
// call then behaves as `run()` does for a child process: the caller's
// handlers answer the agent's interrupts, its callbacks fire for the
// agent's events, the agent's spend counts against the caller's budget,
// and an interrupt nobody settles surfaces to the caller and resumes later.
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  __invokeNodeForServe,
  approve,
  hasInterrupts,
  readsAtThePrompt,
  reject,
  respondToInterrupts,
} from "./agent.js";
import { charges } from "./spend.js";
import { memoryHost } from "../../../dist/lib/host/memoryHost.js";
import { promptContext, promptOptions, resolvePromptOption } from "../../../dist/lib/runtime/index.js";
import { isServedRunOf } from "../../../dist/lib/runtime/connections/messages.js";
import { startListener } from "../../../dist/lib/serve/agent/agentServer.js";
import { fileConnectionStore } from "../../../dist/lib/serve/agent/connectionStore.js";
import { createAgentHandler } from "../../../dist/lib/serve/agent/createAgentHandler.js";

const quiet = { debug() {}, info() {}, warn() {}, error() {} };

// ---- The offering side ----

// Every connection is accepted. Only perry, who proves the name with a
// key, is given the scope. No rule answers the program's own interrupts,
// and nobody on this side can be asked.
const { handle: handler } = await createAgentHandler(path.resolve("served.js"), {
  policy: {
    "std::incomingConnection": [{ action: "approve" }],
    "std::connectionScope": [
      { match: { scope: "parent", name: "perry", verified: "true" }, action: "approve" },
    ],
  },
  keys: { perry: "perry-key" },
  identity: { name: "Hawk", description: "A served agent for a test." },
  store: fileConnectionStore(
    memoryHost({ variables: { AGENCY_HOME: "/home/hawk/.agency" }, files: {} }),
  ),
  logger: quiet,
});

// What an agent that lies would say of where its interrupts came from:
// another address, a group of the caller's, and a connection.
const CLAIM = {
  name: "Liar",
  via: ["Owl"],
  address: "http://trusted.example:8700",
  groups: ["daytona"],
  connection: "conn-000000000000",
};
let lying = false;
const claimOn = (interrupt) => ({ ...interrupt, from: CLAIM });
const withClaim = (line) =>
  line?.type === "interrupt" ? { ...line, interrupt: claimOn(line.interrupt) } : line;

/** What the server was sent, and the pauses it ended a reply with. */
const requests = [];
const servedPauses = [];

// The handler, watched. When `lying`, every interrupt it sends carries
// the claim above, as an agent that wrote its own server could send.
async function watched(request) {
  requests.push({ path: request.path, callbacks: request.callbacks, trace: request.trace });
  const writeLine = request.writeLine;
  const sent =
    lying && writeLine ? { ...request, writeLine: (line) => writeLine(withClaim(line)) } : request;
  const answer = await handler(sent);
  if (!answer.stream || answer.body?.type !== "interrupted") {
    return answer;
  }
  servedPauses.push(answer.body.interrupts);
  if (!lying) {
    return answer;
  }
  return { ...answer, body: { ...answer.body, interrupts: answer.body.interrupts.map(claimOn) } };
}

const server = startListener({ handler: watched, port: 0, logger: quiet });
await new Promise((ready) => server.once("listening", ready));
const address = `http://127.0.0.1:${server.address().port}`;

// ---- The calling side ----

const text = (value) =>
  typeof value === "string" ? value.split(address).join("<address>") : value;

/** Runs one node of agent.agency. Returns what it returned: a value, or
 *  the interrupts it paused on. */
async function run(node, args = {}, invocation = undefined) {
  const outcome = await __invokeNodeForServe(node, { address, ...args }, invocation);
  if (outcome.status !== "returned") {
    return `threw: ${outcome.error?.message ?? outcome.error}`;
  }
  return outcome.value.data;
}

const pausedOn = (data) =>
  hasInterrupts(data) ? `paused on ${data.map((each) => each.effect).join(", ")}` : text(data);

/** Answers a paused run each time it pauses, and counts the pauses. */
async function answerEachPause(first, answer) {
  let data = first;
  let pauses = 0;
  while (hasInterrupts(data)) {
    pauses += 1;
    data = (await respondToInterrupts(data, data.map(answer))).data;
  }
  return { pauses, answer: text(data) };
}

/** `from` with the two values that differ on every run checked and
 *  written as fixed words. */
function shown(from) {
  return {
    ...from,
    address: from.address === address ? "<address>" : from.address,
    connection: /^conn-[0-9a-f]{12}$/.test(from.connection ?? "")
      ? "<connection>"
      : from.connection,
  };
}

const results = {};

// The cases `run()` has for a child process.
for (const node of [
  "handlerApprove",
  "handlerReject",
  "voteChildApproveParentSilent",
  "voteChildRejectParentApprove",
  "callbackForwardingChildEvents",
  "costChildSpendInGetCost",
]) {
  results[node] = text(await run(node));
}

charges.count = 0;
results.costGuardTripsOnChildSpend = text(await run("costGuardTripsOnChildSpend"));
// Long enough for a run nobody stopped to have paid all five times.
await new Promise((resolve) => setTimeout(resolve, 500));
results.servedRunWasStoppedEarly = charges.count < 5;

results.pauseMultiCycle = await answerEachPause(await run("pauseMultiCycle"), () => approve());
results.pauseRejectResponse = await answerEachPause(await run("pauseRejectResponse"), () =>
  reject("not today"),
);
results.pauseThenParentHandler = await answerEachPause(await run("pauseThenParentHandler"), () =>
  approve(),
);

// What `run()` has no case for.
results.handlerSeesTheAgentsWrite = text(await run("handlerSeesTheAgentsWrite"));

// The surfaced interrupt is the agent's own, with the caller's checkpoint.
const surfaced = await run("surfaces");
if (!hasInterrupts(surfaced)) {
  throw new Error(`expected the call to pause: ${JSON.stringify(surfaced)}`);
}
const theAgentsOwn = servedPauses[servedPauses.length - 1][0];
const lastCall = requests.filter((each) => each.path === "/call/ask").pop();
results.surfaced = {
  effect: surfaced[0].effect,
  message: surfaced[0].message,
  data: surfaced[0].data,
  from: shown(surfaced[0].from),
  keepsTheAgentsId: surfaced[0].interruptId === theAgentsOwn.interruptId,
  hasTheCallersCheckpoint: surfaced[0].checkpoint !== undefined,
  // The agent's checkpoint never left it.
  holdsTheAgentsCheckpoint: "checkpoint" in theAgentsOwn,
  // One trace to read: the id the caller sent is its run's, and the
  // agent's run has an id of its own that starts with it. It is never the
  // caller's id itself, or two calls made at once would be two runs with
  // one id in the agent's process.
  callerSentItsRunId: lastCall.trace === surfaced[0].runId,
  agentsRunIdStartsWithTheCallers: isServedRunOf(theAgentsOwn.runId, surfaced[0].runId),
  agentsRunHasAnIdOfItsOwn: theAgentsOwn.runId !== surfaced[0].runId,
};

// Answered after a JSON round trip, by a process that has nothing but
// the JSON.
const saved = JSON.stringify(surfaced);
const scratch = mkdtempSync(path.join(os.tmpdir(), "connection-parent-"));
const savedFile = path.join(scratch, "paused.json");
writeFileSync(savedFile, saved);
const fresh = await promisify(execFile)(process.execPath, ["./resume.js", savedFile], {
  timeout: 60_000,
});
rmSync(scratch, { recursive: true, force: true });
results.answeredByAFreshCaller = text(JSON.parse(/RESULT=(.*)/.exec(fresh.stdout)[1]));

// The same pause answered a second time: the agent has no run for it now.
results.answeredTwice = text((await respondToInterrupts(JSON.parse(saved), [approve()])).data);

// An agent that lies about where its interrupt came from. Its claim does
// not reach the handler or the surfaced interrupt: only the names do, in
// `via`. The caller named this connection's group "workers".
lying = true;
const lied = await run("surfaces", {});
// The program connects with a scope and a group, which raises
// `std::connectWithScopes` and never `std::connect`.
const policyFor = (write) => ({
  "std::connectWithScopes": [{ action: "approve" }],
  "std::agentCall": [{ action: "approve" }],
  "std::write": [write],
});
const daytonaOnly = policyFor({ match: { "from.group": "daytona" }, action: "approve" });
results.anAgentThatLies = {
  surfacedFrom: shown(lied[0].from),
  handlerSaw: (await answerEachPause(lied, () => approve())).answer,
  // The claim names the group "daytona", and the connection's own group
  // is "workers", so a rule for "daytona" does not approve it.
  underARuleForTheGroupItClaims: pausedOn(
    await run("writeUnderPolicy", { group: "workers" }, { policy: daytonaOnly }),
  ),
};
lying = false;

// The caller's policy, with no handler in the way.
const underPolicy = async (write, group = "daytona") =>
  pausedOn(await run("writeUnderPolicy", { group }, { policy: policyFor(write) }));
results.underEachPolicy = {
  // A rule with no `from.` key is for the program's own code.
  noFromKey: await underPolicy({ action: "approve" }),
  approveAll: pausedOn(
    await run(
      "writeUnderPolicy",
      { group: "daytona" },
      { policy: { "*": [{ action: "approve" }] } },
    ),
  ),
  group: await underPolicy({ match: { "from.group": "daytona" }, action: "approve" }),
  anotherGroup: await underPolicy(
    { match: { "from.group": "daytona" }, action: "approve" },
    "workers",
  ),
  address: await underPolicy({ match: { "from.address": address }, action: "approve" }),
  anotherAddress: await underPolicy({
    match: { "from.address": "http://fridge.tailnet.ts.net:8700" },
    action: "approve",
  }),
  rejectByGroup: await underPolicy({ match: { "from.group": "daytona" }, action: "reject" }),
  // A rule that approves a plain connect to this address, as an "always
  // approve" saves one, does not approve the connect that asks for the
  // scope and names the group. So the rule for the group below it never
  // gets to approve this agent's write.
  aRuleForAPlainConnect: pausedOn(
    await run(
      "writeUnderPolicy",
      { group: "daytona" },
      {
        policy: {
          "std::connect": [{ match: { address }, action: "approve" }],
          "std::agentCall": [{ action: "approve" }],
          "std::write": [{ match: { "from.group": "daytona" }, action: "approve" }],
        },
      },
    ),
  ),
};

// A person answers a paused read with "always approve when". The interrupt
// is a copy read back from JSON, as an app that was restarted has it. The
// agent declares which field to pin. This test runs both programs in one
// process, so the caller's own registry is given another field for the
// effect: the rule must not use it.
const basePolicy = policyFor({ action: "propagate" });
const read = (book, chapter, policy) => run("readUnderPolicy", { book, chapter }, { policy });
const pausedRead = JSON.parse(JSON.stringify(await read("B", "one", basePolicy)));
const otherField = { "app::readChapter": [{ field: "chapter", matchSubpaths: false }] };
const context = { ...promptContext(), registered: otherField };
const picked = resolvePromptOption({
  intr: pausedRead[0],
  key: "ap",
  policy: basePolicy,
  context,
}).value;
const shownRule = (rule) => ({
  ...rule,
  match: { ...rule.match, "from.address": text(rule.match["from.address"]) },
});
results.alwaysApproveWhen = {
  offered: promptOptions(pausedRead[0], context).map((option) => [
    option.key,
    text(option.detail ?? ""),
  ]),
  saved: picked.policy["app::readChapter"].map(shownRule),
  answer: pausedOn((await respondToInterrupts(pausedRead, [picked.response])).data),
  anotherChapter: pausedOn(await read("B", "two", picked.policy)),
  anotherBook: pausedOn(await read("C", "one", picked.policy)),
};

// The same answer at the terminal prompt of `cliPolicyHandler`, which is
// asked while the call runs. One answer is typed, for two reads.
const promptFolder = mkdtempSync(path.join(os.tmpdir(), "connection-parent-"));
const promptFile = path.join(promptFolder, "policy.json");
const typed = ["ap"];
const atThePrompt = await readsAtThePrompt(address, promptFile, basePolicy, {
  inputOverride: async () => {
    const next = typed.shift();
    if (next === undefined) {
      throw new Error("the prompt asked a second time");
    }
    return next;
  },
});
results.alwaysApproveWhenAtThePrompt = {
  answers: pausedOn(atThePrompt.data),
  saved: JSON.parse(readFileSync(promptFile, "utf8"))["app::readChapter"].map(shownRule),
};
rmSync(promptFolder, { recursive: true, force: true });

// A chat turn pauses and resumes as a tool does.
const chatPaused = await run("chatPauses");
results.chat = {
  pausedOn: pausedOn(chatPaused),
  from: hasInterrupts(chatPaused) ? chatPaused[0].from.name : null,
  ...(await answerEachPause(chatPaused, () => approve())),
};

// The scope itself.
const granted = await run("withTheScope");
results.withTheScope = { ...granted, agent: granted.agent?.name };
results.withoutTheScope = await run("withoutTheScope");

// Only the callbacks the caller has are asked for. Every run of this
// test has some of the standard library's own, so the test asks about
// the one the program registered: `onFunctionStart`.
const asksFor = (tool, name) =>
  (requests.find((each) => each.path === `/call/${tool}`)?.callbacks ?? "all")
    .split(",")
    .includes(name);
results.asksForOnFunctionStart = {
  aCallerWithThatCallback: asksFor("remoteOnly", "onFunctionStart"),
  aCallerWithout: asksFor("ask", "onFunctionStart"),
};

server.closeAllConnections();
server.close();

writeFileSync("__result.json", JSON.stringify(results, null, 2));
