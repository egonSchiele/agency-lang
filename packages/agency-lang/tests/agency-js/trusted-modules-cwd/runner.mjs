// Runs both nodes of agent.js and prints their outcomes as one JSON line.
// test.js starts this file from two working directories.
import path from "path";
import { fileURLToPath } from "url";
import { realTool, lookalikeTool } from "./agent.js";

const here = path.dirname(fileURLToPath(import.meta.url));

const outcome = (data) => {
  if (data.ok) {
    return "ran";
  }
  return data.error.includes("only .agency files may be imported") ? "refused" : data.error;
};

const real = (await realTool(here)).data;
const lookalike = (await lookalikeTool(here)).data;
console.log(`RESULT ${JSON.stringify({ real: outcome(real), lookalike: outcome(lookalike) })}`);
