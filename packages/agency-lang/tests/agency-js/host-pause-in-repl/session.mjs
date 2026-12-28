// The program test.js types into. It runs the node, says when the host got
// a pause, resumes once, and says how the run ended.
import { isPaused, main, resumeFromCheckpoint } from "./agent.js";
import { pause } from "./helpers.mjs";

let result = await main({ pauseSignal: pause.signal });
if (isPaused(result.data)) {
  console.log("HOST GOT A PAUSE");
  result = await resumeFromCheckpoint(JSON.parse(JSON.stringify(result.data)));
}
console.log(`HOST GOT: ${result.data}`);
process.exit(0);
