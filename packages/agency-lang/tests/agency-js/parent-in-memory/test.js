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
  return outcome.value.data;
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

// A rule for agents in the group "daytona". No rule reads `from` yet, so
// today this rule matches nothing. It is here for the day one does: a
// child process must not be able to claim the group.
const approveDaytona = {
  "app::confirm": [{ match: { "from.group": "daytona" }, action: "approve" }],
};
results.childProcessClaimsAGroup = await outer("childProcessClaimsAGroup", {
  policy: approveDaytona,
});

writeFileSync("__result.json", JSON.stringify({ results, innerEndings }, null, 2));
