import { main, hasInterrupts } from "./agent.js";
import { writeFileSync } from "fs";

const result = await main();

writeFileSync(
  "__result.json",
  JSON.stringify({ paused: hasInterrupts(result.data), finalData: result.data }, null, 2),
);
