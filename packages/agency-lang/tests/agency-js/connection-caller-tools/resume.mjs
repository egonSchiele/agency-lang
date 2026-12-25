// A fresh caller: a process that has only the interrupts a paused run
// surfaced, as JSON in a file. It approves each and resumes the run. The
// functions the run lends are in that JSON as references, and this
// process rebuilds them. The agent the run called is still served by the
// process that runs test.js.
import { readFileSync } from "node:fs";
import { approve, respondToInterrupts } from "./agent.js";

const interrupts = JSON.parse(readFileSync(process.argv[2], "utf8"));
const resumed = await respondToInterrupts(
  interrupts,
  interrupts.map(() => approve()),
);
process.stdout.write(`RESULT=${JSON.stringify(resumed.data)}\n`);
process.exit(0);
