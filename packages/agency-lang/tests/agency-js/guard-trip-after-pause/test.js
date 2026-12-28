import * as agent from "./agent.js";
import { writeFileSync } from "fs";
import { asked } from "./helpers.mjs";

// Rejects a guard trip and approves anything else, as the person would.
function answer(interrupt) {
  return interrupt.effect === "std::guard" ? agent.reject() : agent.approve();
}

// Runs a node to its end. Each pause goes through JSON, as it does when it
// is stored. `changeSaved` may edit the saved interrupts of a pause, and is
// told which pause it is, counting from 1. Returns the node's value and the
// effects the person was asked about.
async function run(nodeName, changeSaved = () => {}) {
  const person = [];
  try {
    let result = await agent[nodeName]();
    let pause = 0;
    while (agent.hasInterrupts(result.data)) {
      pause += 1;
      const saved = JSON.parse(JSON.stringify(result.data));
      person.push(...saved.map((interrupt) => interrupt.effect));
      changeSaved(saved, pause);
      result = await agent.respondToInterrupts(saved, saved.map(answer));
    }
    return { value: result.data, person };
  } catch (error) {
    return { threw: `${error.name}: ${error.message}`, person };
  }
}

// Puts the saved guard just over its 60 second limit.
function spendTheBudget(saved) {
  for (const interrupt of saved) {
    interrupt.checkpoint.stack.guards[0].elapsedMs = 60_001;
  }
}

// The same, at the second pause only: the loop's last round.
function spendInLastRound(saved, pause) {
  if (pause === 2) {
    spendTheBudget(saved);
  }
}

// Rewinds to the checkpoint of handlerIsAsked's pause, with its guard over
// the limit. A rewind restores the saved frames the way a resume does, and
// nothing is answered, so publish() asks its question again afterwards.
async function afterRewind() {
  const paused = await agent.handlerIsAsked();
  const saved = JSON.parse(JSON.stringify(paused.data));
  spendTheBudget(saved);
  const person = [];
  try {
    let result = await agent.rewindFrom(saved[0].checkpoint, {});
    while (agent.hasInterrupts(result.data)) {
      person.push(...result.data.map((interrupt) => interrupt.effect));
      result = await agent.respondToInterrupts(result.data, result.data.map(answer));
    }
    return { value: result.data, person };
  } catch (error) {
    return { threw: `${error.name}: ${error.message}`, person };
  }
}

// The run's own limit, as --max-time sets it, and the guard inside it are
// both spent when the run resumes. Returns how the run ended and every
// effect the handler was asked about, before and after the pause.
async function rootLimitAtResume() {
  const options = { hostConfig: { budget: { maxTime: "10m" } } };
  const paused = await agent.rootLimitAtResume(options);
  const saved = JSON.parse(JSON.stringify(paused.data));
  for (const guard of saved[0].checkpoint.stack.guards) {
    guard.elapsedMs = guard.timeLimit + 1;
  }
  try {
    const result = await agent.respondToInterrupts(saved, [agent.approve()], {
      invocation: options,
    });
    return { value: result.data, asked };
  } catch (error) {
    const { kind, dimension, limit } = error.agencyCause;
    return { endedBy: `${kind}: ${dimension} limit ${limit}`, asked };
  }
}

const results = {
  withDraft: await run("withDraft"),
  withoutDraft: await run("withoutDraft"),
  inBranches: await run("inBranches"),
  handlerIsAsked: await run("handlerIsAsked", spendTheBudget),
  loopInGuard: await run("loopInGuard", spendInLastRound),
  handlerInLastRound: await run("handlerInLastRound", spendInLastRound),
  afterRewind: await afterRewind(),
  inChild: await run("inChild"),
  rootLimitAtResume: await rootLimitAtResume(),
};

writeFileSync("__result.json", JSON.stringify(results, null, 2));
