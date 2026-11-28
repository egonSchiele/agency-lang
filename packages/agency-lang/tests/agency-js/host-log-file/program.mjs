// A program with the shape of a command agent: it names its own log file
// for each run. test.js starts it as a process of its own, so the host's
// override is in the environment before this file's imports run.
//
//   node program.mjs <log file to name> <file to count events in> [--host-config]
//
// With --host-config the file is named in the run's `hostConfig` option,
// and no `logFile` option is given.
import { main, approve, respondToInterrupts } from "./agent.js";
import { existsSync, readFileSync } from "fs";

const [named, counted, mode] = process.argv.slice(2);

const events = () =>
  existsSync(counted) ? readFileSync(counted, "utf-8").trim().split("\n").length : 0;

const options =
  mode === "--host-config"
    ? { hostConfig: { observability: true, log: { logFile: named } } }
    : { config: { observability: true }, logFile: named };

const paused = await main(options);
const afterStart = events();
await respondToInterrupts(paused.data, [approve("hello")], { invocation: options });

process.stdout.write(JSON.stringify({ afterStart, afterResume: events() }));
