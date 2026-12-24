// The second leg: a new Node process that resumes from the saved interrupts.
import { approve, respondToInterrupts } from "./agent.js";
import { readFileSync, writeFileSync, rmSync } from "fs";

const persisted = JSON.parse(readFileSync("persisted-interrupts.json", "utf-8"));
rmSync("persisted-interrupts.json", { force: true });
const resumed = await respondToInterrupts(persisted, persisted.map(() => approve()));

writeFileSync("__result.json", JSON.stringify({
  finalData: resumed.data,
}, null, 2));
