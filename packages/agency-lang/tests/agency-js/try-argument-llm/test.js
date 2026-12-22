import { triedLlm, llmAsArgument, approve, respondToInterrupts } from "./agent.js";
import { notesSoFar, reset } from "./helpers.js";
import { writeFileSync } from "fs";

const roundTrip = (interrupts) => JSON.parse(JSON.stringify(interrupts));

reset();
const first = await triedLlm();
const interrupts = roundTrip(first.data);
const second = await respondToInterrupts(interrupts, interrupts.map(() => approve()));

const asArgument = await llmAsArgument();

writeFileSync(
  "__result.json",
  JSON.stringify(
    {
      pausedOn: interrupts.map((interrupt) => interrupt.effect),
      result: second.data,
      notes: notesSoFar(),
      llmAsArgument: asArgument.data,
    },
    null,
    2,
  ),
);
