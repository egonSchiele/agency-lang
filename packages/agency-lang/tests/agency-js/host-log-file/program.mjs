// A program with the shape of a command agent: it names its own log file
// for each run. test.js starts it as a process of its own, so the host's
// override is in the environment before this file's imports run.
//
//   node program.mjs <log file to name> <file to count events in>
import { main, approve, respondToInterrupts } from "./agent.js";
import { existsSync, readFileSync } from "fs";

const [named, counted] = process.argv.slice(2);

const events = () =>
  existsSync(counted) ? readFileSync(counted, "utf-8").trim().split("\n").length : 0;

const options = { config: { observability: true }, logFile: named };

const paused = await main(options);
const afterStart = events();
await respondToInterrupts(paused.data, [approve("hello")], { invocation: options });

process.stdout.write(JSON.stringify({ afterStart, afterResume: events() }));
