// A run that is given its parent, and a ChildSession that acts on what the
// run sends, with only memory between them. One half is what a run() child
// does in its own process, and the other is what the parent of a run()
// child does in its own: here each is a run in this process, and wire.js
// joins them. The cases are the ones tests/agency/subprocess has for a
// child process. If they pass, anything else put between the two halves is
// transport.
import { __invokeNodeForServe } from "./agent.js";
import { innerEndings } from "./wire.js";
import { writeFileSync } from "fs";

async function outer(node, invocation) {
  const outcome = await __invokeNodeForServe(node, {}, invocation);
  if (outcome.status !== "returned") {
    return `threw: ${outcome.error?.message ?? outcome.error}`;
  }
  const data = outcome.value.data;
  // The outer program's own raise that nobody settled.
  if (Array.isArray(data) && data[0]?.type === "interrupt") {
    return `the outer run paused on ${data.map((interrupt) => interrupt.effect).join(", ")}`;
  }
  return data;
}

const cases = [
  "handlerApprove",
  "handlerReject",
  "voteChildApproveParentSilent",
  "voteChildRejectParentApprove",
  "callbackForwardingChildEvents",
  "costChildSpendInGetCost",
  "costGuardTripsOnChildSpend",
  "nobodySettles",
  "pauseThenParentHandler",
  "interruptFromAnAgent",
];

const results = {};
for (const node of cases) {
  results[node] = await outer(node, undefined);
}

// A rule for agents in the group "daytona". A child process must not be
// able to claim the group: what it says of where an interrupt came from is
// kept for display only, so this rule does not approve it.
const approveDaytona = {
  "app::confirm": [{ match: { "from.group": "daytona" }, action: "approve" }],
};
results.childProcessClaimsAGroup = await outer("childProcessClaimsAGroup", {
  policy: approveDaytona,
});

// Telling another agent's interrupt from the program's own.
for (const node of ["handlerReadsFrom", "handlerForOwnCodePasses", "docsHandlerAndAnAgent"]) {
  results[node] = await outer(node, undefined);
}

// The same two raises, one by an agent in the group "daytona" at Hawk's
// address and one by the outer program's own code, under each policy. A
// rule with a `from.` key is for agents, and a rule with none is for the
// program's own code, an approve-all policy included.
const approve = (match) => [match === null ? { action: "approve" } : { match, action: "approve" }];
const policies = {
  group: { "app::confirm": approve({ "from.group": "daytona" }) },
  otherGroup: { "app::confirm": approve({ "from.group": "workers" }) },
  address: { "app::confirm": approve({ "from.address": "http://mini.tailnet.ts.net:8700" }) },
  otherAddress: { "app::confirm": approve({ "from.address": "http://fridge.tailnet.ts.net:8700" }) },
  anyAgent: { "*": approve({ "from.connection": "*" }) },
  noFromKey: { "app::confirm": approve(null), "outer::confirm": approve(null) },
  approveAll: { "*": approve(null) },
};
results.underEachPolicy = {};
for (const [name, policy] of Object.entries(policies)) {
  results.underEachPolicy[name] = {
    theAgent: await outer("agentAsksNoHandler", { policy }),
    ownCode: await outer("ownCodeAsksNoHandler", { policy }),
  };
}

writeFileSync("__result.json", JSON.stringify({ results, innerEndings }, null, 2));
