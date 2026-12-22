import * as agent from "./agent.js";
import { notesSoFar, reset } from "./helpers.js";
import { writeFileSync } from "fs";

const roundTrip = (interrupts) => JSON.parse(JSON.stringify(interrupts));

// A node that paused returns its interrupts. A node may also return a list.
function isPaused(data) {
  return (
    Array.isArray(data) &&
    data.length > 0 &&
    data.every((item) => item != null && item.type === "interrupt")
  );
}

// A failure carries a checkpoint, which is large and differs run to run.
// Keep the fields a caller can observe.
function summarize(data) {
  if (data && data.__type === "resultType" && data.success === false) {
    return {
      failure: data.error,
      functionName: data.functionName,
      hasCheckpoint: data.checkpoint != null,
      rejected: data.rejected ?? null,
      destructiveRan: data.destructiveRan ?? null,
      skipped: (data.skippedFunctions ?? []).map((skipped) => skipped.name ?? skipped.functionName ?? skipped),
    };
  }
  if (data && data.__type === "resultType") {
    return { success: data.value };
  }
  if (isPaused(data)) {
    return { interrupts: data.map((interrupt) => interrupt.effect) };
  }
  return data;
}

async function plain(name) {
  reset();
  const result = await agent[name]();
  return { result: summarize(result.data), notes: notesSoFar() };
}

async function answered(name, respond) {
  reset();
  const first = await agent[name]();
  if (!isPaused(first.data)) {
    return { neverPaused: summarize(first.data), notes: notesSoFar() };
  }
  const interrupts = roundTrip(first.data);
  const second = await agent.respondToInterrupts(interrupts, interrupts.map(respond));
  return {
    pausedOn: interrupts.map((interrupt) => interrupt.effect),
    result: summarize(second.data),
    notes: notesSoFar(),
  };
}

// Answer every pause with an approval until the run finishes. Records what
// each pause was about.
const MAX_PAUSES = 10;
async function approvedThroughout(name) {
  reset();
  const pauses = [];
  let outcome = await agent[name]();
  while (isPaused(outcome.data) && pauses.length < MAX_PAUSES) {
    const interrupts = roundTrip(outcome.data);
    pauses.push(interrupts.map((interrupt) => interrupt.data));
    outcome = await agent.respondToInterrupts(
      interrupts,
      interrupts.map(() => agent.approve()),
    );
  }
  return { pauses, result: summarize(outcome.data), notes: notesSoFar() };
}

// Every field of a failure except the checkpoint itself.
function failureFields(failure) {
  const { checkpoint, ...fields } = failure;
  return { ...fields, hasCheckpoint: checkpoint != null };
}

async function failureOptions() {
  reset();
  const result = await agent.failureOptions();
  const rows = {};
  for (const [name, list] of Object.entries(result.data)) {
    rows[name] = failureFields(list[0]);
  }
  return rows;
}

const out = {};
for (const name of [
  "thrownInArgumentNode",
  "thrownInArgumentOfNode",
  "returnedFailureToResultParam",
  "returnedFailureToStringParam",
  "returnedSuccessToResultParam",
  "firstOfTwoThrows",
  "secondOfTwoThrows",
  "twoArguments",
  "nestedThrow",
  "nestedValue",
  "insideHandleBlock",
  "insideRejectingHandleBlock",
  "withApprove",
  "withReject",
  "destructiveCalleeArgumentThrowsNode",
  "insideBlock",
  "lookAlikeArgument",
  "destructiveArgumentNode",
  "withApproveCalleeRaises",
  "withRejectCalleeRaises",
  "catchFallback",
  "inCondition",
  "inReturn",
]) {
  try { out[name] = await plain(name); } catch (error) { out[name] = { threw: String(error.message).slice(0, 300) }; }
}
for (const name of [
  "interruptInArgument",
  "interruptInCallee",
  "withPropagateArgumentRaises",
  "withPropagateCalleeRaises",
  "withPropagateInsideApprove",
]) {
  try { out[name + "Approved"] = await answered(name, () => agent.approve()); } catch (error) { out[name + "Approved"] = { threw: String(error.message).slice(0, 300) }; }
  try { out[name + "Rejected"] = await answered(name, () => agent.reject("no")); } catch (error) { out[name + "Rejected"] = { threw: String(error.message).slice(0, 300) }; }
}

for (const name of [
  "handleResumeKeepsHandler",
  "forLoopPauseThrowPause",
  "secondArgPauses",
  "blockSameNamePause",
]) {
  try { out[name] = await approvedThroughout(name); } catch (error) { out[name] = { threw: String(error.message).slice(0, 300) }; }
}
try { out.failureOptions = await failureOptions(); } catch (error) { out.failureOptions = { threw: String(error.message).slice(0, 300) }; }

writeFileSync("__result.json", JSON.stringify(out, null, 2));
