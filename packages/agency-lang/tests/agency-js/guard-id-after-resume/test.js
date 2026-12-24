import { main, hasInterrupts } from "./agent.js";
import { writeFileSync } from "fs";
import { execFileSync } from "child_process";

const first = await main();
if (!hasInterrupts(first.data)) {
  writeFileSync("__result.json", JSON.stringify({
    error: "expected the run to pause at ask(), got: " + JSON.stringify(first.data),
  }));
  process.exit(0);
}

// The resume has to be a new process: guard ids are counted per process, and
// the bug needs a counter that starts again while a restored guard keeps
// its id.
writeFileSync("persisted-interrupts.json", JSON.stringify(first.data));
execFileSync(process.execPath, ["./resume-stage.js"], { stdio: "inherit" });
