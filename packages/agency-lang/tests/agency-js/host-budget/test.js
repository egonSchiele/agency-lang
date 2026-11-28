import { main, hasInterrupts, approve, respondToInterrupts } from "./agent.js";
import { writeFileSync } from "fs";

// The limit a run inherits: 50ms, far less than the node's 400ms sleep.
// The variable holds milliseconds, as the launcher writes it.
process.env.AGENCY_MAX_TIME = "50";

// What one whole run came to: its value, or what stopped it. `options` go
// to the start and to the resume, since a resume remembers none.
async function run(options) {
  try {
    const paused = await main(options);
    if (!hasInterrupts(paused.data)) {
      return paused.data;
    }
    const result = await respondToInterrupts(paused.data, [approve()], { invocation: options });
    return result.data;
  } catch (error) {
    const cause = error.agencyCause;
    return cause && cause.kind === "guardTrip"
      ? `${error.name}: ${cause.dimension} guard trip`
      : error.name;
  }
}

const result = {
  // The inherited limit applies to a program that names none of its own.
  inheritedLimitAlone: await run({}),
  // The program's own limit, in its hostConfig, beats the inherited one.
  theProgramsOwnLimit: await run({ hostConfig: { budget: { maxTime: "1h" } } }),
  // The allow-listed `config` may come from a request, so it does not.
  aLimitInConfig: await run({ config: { budget: { maxTime: "1h" } } }),
};

writeFileSync("__result.json", JSON.stringify(result, null, 2));
