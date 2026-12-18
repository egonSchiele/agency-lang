// A program that set sandbox.unansweredChildInterrupts to "propagate" (this
// folder's agency.json) and runs child programs under a host policy that
// approves only the launch. A child's own approval must not stand: only a
// rule or a handler of the parent's approves for it.
//
// Every child writes into a temporary folder made here, and nowhere else.
// When a case fails, the child's write went through.
import {
  runChild,
  runChildApprovingWrites,
  runChildFn,
  testChild,
  hasInterrupts,
  approve,
  respondToInterrupts,
  __invokeFunctionForServe,
} from "./agent.js";
import { existsSync, mkdtempSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";

const dir = mkdtempSync(join(tmpdir(), "child-approvals-"));
const fileFor = (name) => join(dir, `${name}.txt`);

const launchOnly = { "std::run": [{ action: "approve" }] };
const writesToo = { ...launchOnly, "std::write": [{ action: "approve" }] };
const readsToo = { ...launchOnly, "std::read": [{ action: "approve" }] };
const everything = { "*": [{ action: "approve" }] };

const effectsOf = (data) => (hasInterrupts(data) ? data.map((interrupt) => interrupt.effect) : []);

/** What the child's node returned, out of `runFile`'s Result, or null for
 *  a leg that stopped at an interrupt. A failed run is its error text. */
function returnedBy(data) {
  if (hasInterrupts(data)) {
    return null;
  }
  if (!data.success) {
    return `run failed: ${data.error}`;
  }
  // `test()` returns a report, and `runFile` the child's own value.
  return "cases" in data.value ? { pass: data.value.pass } : data.value.data;
}

/** Run one child, and say what surfaced, what it returned and whether its
 *  file exists. `answer` approves what surfaced and reports the second leg. */
async function runCase({ node, child, name, policy, answer }) {
  const file = fileFor(name);
  const first = await node(child, { file }, { policy });
  const surfaced = effectsOf(first.data);
  const writtenBeforeAnswer = existsSync(file);
  if (!answer || surfaced.length === 0) {
    return { surfaced, returned: returnedBy(first.data), written: writtenBeforeAnswer };
  }
  const second = await respondToInterrupts(
    first.data,
    first.data.map(() => approve()),
    { invocation: { policy } },
  );
  return {
    surfaced,
    writtenBeforeAnswer,
    surfacedAgain: effectsOf(second.data),
    returned: returnedBy(second.data),
    written: existsSync(file),
  };
}

const outcomes = {
  // The child's `with approve` does not stand: the write surfaces.
  selfApproveSurfaces: await runCase({
    node: runChild,
    child: "selfWrite.agency",
    name: "surfaces",
    policy: launchOnly,
  }),
  // Answered by the person, it runs.
  answeredThenRuns: await runCase({
    node: runChild,
    child: "selfWrite.agency",
    name: "answered",
    policy: launchOnly,
    answer: true,
  }),
  // A rule of the parent's approves it: nothing surfaces.
  ruleApproves: await runCase({
    node: runChild,
    child: "selfWrite.agency",
    name: "rule",
    policy: writesToo,
  }),
  // A handler of the parent's approves it: nothing surfaces.
  parentHandlerApproves: await runCase({
    node: runChildApprovingWrites,
    child: "selfWrite.agency",
    name: "handler",
    policy: launchOnly,
  }),
  // A child's rejection is final, even under a parent that approves all.
  childRejects: await runCase({
    node: runChild,
    child: "selfReject.agency",
    name: "rejects",
    policy: everything,
  }),
  // A test case scripts an `approve` for the tested program's write. That
  // answer comes from a handler in this program, so it would count as this
  // program's approval. Here it gives none: the write surfaces.
  scriptedApprove: await runCase({
    node: testChild,
    child: "plainWrite.agency",
    name: "scripted",
    policy: launchOnly,
  }),
  // A middle process approves for a grandchild. The root's reply decides,
  // so the write surfaces at the root, and runs once answered: a resume
  // through two levels.
  nested: await runCase({
    node: runChild,
    child: "middle.agency",
    name: "nested",
    policy: launchOnly,
    answer: true,
  }),
};

// Top-level code of a child cannot pause. With no rule the read is rejected
// with a reason that names the setting, and the program still returns.
const topLevel = await runChild("topLevel.agency", {}, { policy: launchOnly });
const topLevelText = String(returnedBy(topLevel.data));
const topLevelRuled = await runChild("topLevel.agency", {}, { policy: readsToo });

// A served function cannot pause: the child's self-approved write is
// refused, and no file is written.
const servedFile = fileFor("served");
const served = await __invokeFunctionForServe(
  runChildFn,
  { filename: "selfWrite.agency", file: servedFile },
  { policy: launchOnly },
);

writeFileSync(
  "__result.json",
  JSON.stringify(
    {
      ...outcomes,
      topLevel: {
        rejected: topLevelText.startsWith("not read:"),
        namesTheSetting: topLevelText.includes("sandbox.unansweredChildInterrupts"),
        oldAdvice: topLevelText.includes("Cannot create checkpoint"),
      },
      topLevelRuled: returnedBy(topLevelRuled.data),
      served: {
        status: served.status,
        refused: String(served.value).includes("Nobody approved"),
        written: existsSync(servedFile),
      },
    },
    null,
    2,
  ),
);
