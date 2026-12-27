import * as agent from "./agent.js";
import { writeFileSync } from "fs";
import { asked } from "./helpers.mjs";

// Rejects a guard trip and approves anything else, as the person would.
function answer(interrupt) {
  return interrupt.effect === "std::guard" ? agent.reject() : agent.approve();
}

// Runs a node to its end. Each pause goes through JSON, as it does when it
// is stored. `changeSaved` may edit the saved interrupts of a pause. Returns
// the node's value and the effects the person was asked about.
async function run(nodeName, changeSaved = () => {}) {
  const person = [];
  try {
    let result = await agent[nodeName]();
    while (agent.hasInterrupts(result.data)) {
      const saved = JSON.parse(JSON.stringify(result.data));
      person.push(...saved.map((interrupt) => interrupt.effect));
      changeSaved(saved);
      result = await agent.respondToInterrupts(saved, saved.map(answer));
    }
    return { value: result.data, person };
  } catch (error) {
    return { threw: `${error.name}: ${error.message}`, person };
  }
}

// Runs lastRound until the person is asked about the guard, or to its end.
// It stops there: publish()'s frame is still on the saved stack, so the run
// cannot be resumed from this pause, with or without a guard.
async function askedInLastRound() {
  const person = [];
  let result = await agent.lastRound();
  while (agent.hasInterrupts(result.data)) {
    person.push(...result.data.map((interrupt) => interrupt.effect));
    if (person.includes("std::guard")) {
      return person;
    }
    result = await agent.respondToInterrupts(result.data, result.data.map(answer));
  }
  return [...person, result.data];
}

// Puts the saved guard just over its 60 second limit.
function spendTheBudget(saved) {
  for (const interrupt of saved) {
    interrupt.checkpoint.stack.guards[0].elapsedMs = 60_001;
  }
}

// The run's own limit, as --max-time sets it, and the guard inside it are
// both spent when the run resumes. Returns how the run ended and every
// effect the handler was asked about, before and after the pause.
async function rootLimitWhileHeld() {
  const options = { hostConfig: { budget: { maxTime: "10m" } } };
  const paused = await agent.rootLimitWhileHeld(options);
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
  lastRound: await askedInLastRound(),
  rootLimitWhileHeld: await rootLimitWhileHeld(),
};

writeFileSync("__result.json", JSON.stringify(results, null, 2));
