import { loopTry, loopTryNestedArg, approve, respondToInterrupts } from "./agent.js";
import { writeFileSync } from "fs";

const roundTrip = (interrupts) => JSON.parse(JSON.stringify(interrupts));

async function run(node) {
  const first = await node();
  const second = await respondToInterrupts(roundTrip(first.data), [approve("hi")]);
  const pausedOn = second.data?.[0]?.effect;
  const third = await respondToInterrupts(roundTrip(second.data), [approve()]);
  return { pausedOn, result: third.data };
}

writeFileSync(
  "__result.json",
  JSON.stringify({ loopTry: await run(loopTry), loopTryNestedArg: await run(loopTryNestedArg) }, null, 2),
);
