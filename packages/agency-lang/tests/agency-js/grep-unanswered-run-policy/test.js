// Under a root policy, a grep no handler answers is refused and the run
// does not pause. A handler in the program still decides it first, so
// refusing is never a guess about who would have answered.
import {
  unanswered,
  ownHandlerApproves,
  ownHandlerRejects,
  childGreps,
  hasInterrupts,
} from "./driver.js";
import { writeFileSync } from "fs";

/** A node's value, or the effects it paused on. */
async function outcome(node) {
  const { data } = await node();
  return hasInterrupts(data) ? `paused on ${data.map((intr) => intr.effect)}` : data;
}

process.env.AGENCY_RUN_POLICY = JSON.stringify({ "std::read": [{ action: "approve" }] });
const underPolicy = {
  unanswered: await outcome(unanswered),
  ownHandlerApproves: await outcome(ownHandlerApproves),
  ownHandlerRejects: await outcome(ownHandlerRejects),
  childGreps: await outcome(childGreps),
};

// An Ask rule sends the question to a person, so it is refused too.
process.env.AGENCY_RUN_POLICY = JSON.stringify({ "std::grep": [{ action: "propagate" }] });
const underAskRule = await outcome(unanswered);
delete process.env.AGENCY_RUN_POLICY;

// Control: with no policy the run pauses, as it always has. So does one
// whose child process raised the question.
const withoutPolicy = {
  unanswered: await outcome(unanswered),
  childGreps: await outcome(childGreps),
};

writeFileSync(
  "__result.json",
  JSON.stringify({ underPolicy, underAskRule, withoutPolicy }, null, 2),
);
