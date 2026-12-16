import { main } from "./agent.js";
import { readFileSync, rmSync, writeFileSync } from "fs";

// A `run()` child writes the log file itself, and sends its parent the same
// lines when someone there passed `onLog`. So `onLog` is told of both
// processes' lines, and the file has each line once.

const LOG = "statelog.log";
const typeOf = (line) => JSON.parse(line).data.type;

/** Runs `main`, and answers its result and the lines it added to the log. */
async function logged(options) {
  rmSync(LOG, { force: true });
  const result = await main(options);
  return { result, file: readFileSync(LOG, "utf-8").trimEnd().split("\n") };
}

const told = [];
const onLog = ({ line }) => {
  told.push(line);
};
const listened = await logged({ callbacks: { onLog } });
const alone = await logged({});

writeFileSync(
  "__result.json",
  JSON.stringify(
    {
      data: listened.result.data,
      everyLineToldOnce:
        JSON.stringify([...told].sort()) === JSON.stringify([...listened.file].sort()),
      agentStartsTold: told.filter((line) => typeOf(line) === "agentStart").length,
      // With nobody listening, the child still writes its own file.
      sameLinesWithNoListener:
        JSON.stringify(alone.file.map(typeOf).sort()) ===
        JSON.stringify(listened.file.map(typeOf).sort()),
    },
    null,
    2,
  ),
);
rmSync(LOG, { force: true });
