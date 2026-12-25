// End to end for caller tools. served.agency is an agent served over real
// HTTP on a loopback port. agent.agency connects to it and lends it a
// function. The served agent's tools call that function: each call pauses
// the served run, the reply asks this side to run the function, and this
// side posts the result, which resumes the run.
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { __invokeNodeForServe, approve, hasInterrupts, respondToInterrupts } from "./agent.js";
import { memoryHost } from "../../../dist/lib/host/memoryHost.js";
import { startListener } from "../../../dist/lib/serve/agent/agentServer.js";
import { fileConnectionStore } from "../../../dist/lib/serve/agent/connectionStore.js";
import { createAgentHandler } from "../../../dist/lib/serve/agent/createAgentHandler.js";
import { listen } from "../../../dist/lib/serve/agent/listen.js";

const quiet = { debug() {}, info() {}, warn() {}, error() {} };

// ---- The serving side ----

/** The interrupts each served agent showed its owner. */
const shownToOwner = [];

/** Serves served.agency under one policy, and returns its address. The
 *  owner approves whatever it is asked. */
async function serve(policy) {
  const agent = await createAgentHandler(path.resolve("served.js"), {
    policy: { "std::incomingConnection": [{ action: "approve" }], ...policy },
    identity: { name: "Hawk", description: "A served agent for a test." },
    store: fileConnectionStore(
      memoryHost({ variables: { AGENCY_HOME: "/home/hawk/.agency" }, files: {} }),
    ),
    logger: quiet,
    onUnansweredInterrupts: (paused) => {
      shownToOwner.push(paused.interrupts.map((each) => each.effect).join(", "));
      void agent.respondToInterrupts(
        paused.interrupts,
        paused.interrupts.map(() => ({ type: "approve" })),
      );
    },
  });
  const requests = [];
  const watched = (request) => {
    requests.push(request.path);
    return agent.handle(request);
  };
  const server = startListener({ handler: watched, port: 0, logger: quiet });
  await new Promise((ready) => server.once("listening", ready));
  return { server, requests, address: `http://127.0.0.1:${server.address().port}` };
}

// No rule answers the program's own interrupts.
const hawk = await serve({});
// The owner approves every effect, which answers `std::callerTool` in
// the caller's place.
const approvesAll = await serve({ "*": [{ action: "approve" }] });
// The same, with the rule that sends `std::callerTool` on to the caller.
const approvesAllButAsks = await serve({
  "std::callerTool": [{ action: "propagate" }],
  "*": [{ action: "approve" }],
});

// ---- The calling side ----

const text = (value, address) =>
  typeof value === "string" ? value.split(address).join("<address>") : value;

/** Runs one node of agent.agency against one served agent. Returns what
 *  it returned: a value, or the interrupts it paused on. */
async function run(node, served = hawk, args = {}) {
  const outcome = await __invokeNodeForServe(node, { address: served.address, ...args });
  if (outcome.status !== "returned") {
    return `threw: ${outcome.error?.message ?? outcome.error}`;
  }
  return text(outcome.value.data, served.address);
}

const results = {};

for (const node of [
  "whatConnectRaises",
  "whatHawkWasTold",
  "twoSteps",
  "atOnce",
  "functionFails",
  "handlerRejects",
  "threadOfItsOwn",
  "forged",
  "forgedArgs",
  "checkedShape",
  "optionalArgument",
  "asksPastTheLimit",
  "plainTool",
  "chatTurn",
  "withAScope",
]) {
  results[node] = await run(node);
}

// One reply asked for all three of `atOnce`'s calls, so the call took one
// answer.
const answersFor = (served, from) =>
  served.requests.slice(from).filter((each) => each === "/caller-tool-answers").length;
const before = hawk.requests.length;
await run("atOnce");
results.answersPostedForAtOnce = answersFor(hawk, before);

// The owner is asked about its own interrupt, and the caller about its
// tool, in one pause.
shownToOwner.length = 0;
results.mixed = { answer: await run("mixed"), shownToOwner: [...shownToOwner] };

// The lent function raises, and nobody settles it: the calling run
// pauses with the function's own interrupt. A process that has only the
// JSON answers it, and the function carries on from its raise.
const paused = await run("pausesInTheFunction");
if (!hasInterrupts(paused)) {
  throw new Error(`expected the call to pause: ${JSON.stringify(paused)}`);
}
const scratch = mkdtempSync(path.join(os.tmpdir(), "connection-caller-tools-"));
const savedFile = path.join(scratch, "paused.json");
writeFileSync(savedFile, JSON.stringify(paused));
const fresh = await promisify(execFile)(process.execPath, ["./resume.mjs", savedFile], {
  timeout: 60_000,
});
rmSync(scratch, { recursive: true, force: true });
results.pausesInTheFunction = {
  pausedOn: paused.map((each) => each.effect).join(", "),
  answeredByAFreshCaller: text(JSON.parse(/RESULT=(.*)/.exec(fresh.stdout)[1]), hawk.address),
};

// The same pause answered in this process too. The served run was taken
// by the first answer, so this one finds nothing waiting.
results.answeredTwice = text(
  (await respondToInterrupts(paused, paused.map(() => approve()))).data,
  hawk.address,
);

// A serving policy that approves every effect answers in the caller's
// place. The failure names the rule to add, and with it the call works.
results.underAnApproveAllPolicy = await run("functionFails", approvesAll, {});
results.withThePropagateRule = await run("twoSteps", approvesAllButAsks, {});

// The same program in this machine's list of agents, for connectByName,
// in an agency home of its own.
const agencyHome = mkdtempSync(path.join(os.tmpdir(), "connection-caller-tools-home-"));
process.env.AGENCY_HOME = agencyHome;
const listed = await listen(path.resolve("served.js"), {
  name: "hawk",
  description: "A served agent for a test.",
  logger: quiet,
});
results.lendsByName = await run("lendsByName", hawk, { agent: listed.name });
listed.close();
rmSync(agencyHome, { recursive: true, force: true });

// ---- A scripted agent ----
// It answers Connect, the caller tools and the listing as an agent does,
// and its replies to `probe` come from one script per case: the request
// for tools each reply makes, in order, and then the tool's value. A
// real agent never sends these ids, so each case here is one only a
// scripted agent can play.

const ask = (call, ids) => ({
  callerTools: { call, requests: ids.map((id) => ({ id, tool: "lookup", args: { key: id } })) },
});
const scripts = {
  callIdAtTheLimit: [ask("c".repeat(128), ["a"])],
  callIdTooLong: [ask("c".repeat(129), ["a"])],
  idUsedAgain: [ask("call-1", ["a"]), ask("call-1", ["a", "b"])],
  callIdChanged: [ask("call-1", ["a"]), ask("call-2", ["b"])],
};
const PROBE = {
  name: "probe",
  description: "Ask the caller for lookups.",
  inputSchema: { type: "object", properties: {} },
  params: [],
  destructive: false,
  idempotent: false,
};
let script = [];
let answersPosted = 0;
const scriptedReplies = {
  "POST /connect": () => ({ agency: 1, id: "conn-0123456789ab", secret: "the-secret" }),
  "POST /caller-tools": () => null,
  "GET /tools": () => ({ offered: [{ name: "probe", description: PROBE.description }], chat: false }),
  "GET /tools/probe": () => PROBE,
  "POST /call/probe": () => script.shift() ?? { success: true, value: "done" },
  "POST /caller-tool-answers": () => {
    answersPosted += 1;
    return script.shift() ?? { success: true, value: "done" };
  },
};
const scripted = createServer((request, response) => {
  request.resume();
  request.on("end", () => {
    const reply = scriptedReplies[`${request.method} ${request.url}`]?.();
    if (reply === undefined) {
      response.writeHead(404, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: "Not found." }));
      return;
    }
    response.writeHead(reply === null ? 204 : 200, { "Content-Type": "application/json" });
    response.end(reply === null ? undefined : JSON.stringify(reply));
  });
});
await new Promise((ready) => scripted.listen(0, "127.0.0.1", ready));
const scriptedAgent = { address: `http://127.0.0.1:${scripted.address().port}` };
for (const [name, steps] of Object.entries(scripts)) {
  script = [...steps];
  answersPosted = 0;
  const outcome = await run("probe", scriptedAgent);
  results[name] = { outcome, answersPosted };
}
scripted.close();

for (const served of [hawk, approvesAll, approvesAllButAsks]) {
  served.server.closeAllConnections();
  served.server.close();
}

writeFileSync("__result.json", JSON.stringify(results, null, 2));
