import {
  main,
  raced,
  slow,
  timeline,
  approve,
  isPaused,
  respondToInterrupts,
  resumeFromCheckpoint,
  rewindFrom,
} from "./agent.js";
import { LATE_MS } from "./helpers.js";
import { readFileSync, rmSync, writeFileSync } from "fs";

// `onLog` gets every line the log file does, from the first one, however
// the run was started: the callbacks must be in place before the first
// line is logged. `onUsage` is told of what global variables spend, which
// is before any node runs. Work that ends after its run logs too, and must
// not bring the process down.

const LOG = "statelog.log";

/** Runs one leg with both callbacks, and compares what they were told with
 *  the file and the run's own total. */
async function leg(start) {
  rmSync(LOG, { force: true });
  const told = [];
  let charged = 0;
  const callbacks = {
    onLog: ({ line }) => {
      told.push(line);
    },
    onUsage: ({ entry }) => {
      charged += entry.cost.totalCost;
    },
  };
  const result = await start(callbacks);
  await new Promise((resolve) => setTimeout(resolve, LATE_MS * 2));
  const file = readFileSync(LOG, "utf-8").trimEnd().split("\n");
  return {
    result,
    report: {
      sameAsFile: JSON.stringify(told) === JSON.stringify(file),
      first: JSON.parse(file[0]).data.type,
      charged,
    },
  };
}

const fresh = await leg((callbacks) => main({ callbacks }));
const answered = await leg((callbacks) =>
  respondToInterrupts(
    fresh.result.data,
    fresh.result.data.map(() => approve()),
    { callbacks },
  ),
);

const pause = new AbortController();
setTimeout(() => pause.abort(), 200);
const paused = await slow({ pauseSignal: pause.signal });
const continued = await leg((callbacks) => resumeFromCheckpoint(paused.data, { callbacks }));

const whole = await timeline();
const replayed = await leg((callbacks) => rewindFrom(whole.data.cp, {}, { callbacks }));

const late = await leg((callbacks) => raced({ callbacks }));
// With no callbacks at all, as most programs are run.
await raced();
await new Promise((resolve) => setTimeout(resolve, LATE_MS * 2));

writeFileSync(
  "__result.json",
  JSON.stringify(
    {
      fresh: fresh.report,
      freshTotal: fresh.result.usage.cost.totalCost,
      answered: { ...answered.report, data: answered.result.data },
      wasPaused: isPaused(paused.data),
      continued: { ...continued.report, data: continued.result.data },
      replayed: { ...replayed.report, data: replayed.result.data.value },
      late: { ...late.report, data: late.result.data },
    },
    null,
    2,
  ),
);
rmSync(LOG, { force: true });
