import * as agent from "./agent.js";
import { writeFileSync } from "fs";

const roundTrip = (interrupts) => JSON.parse(JSON.stringify(interrupts));

async function run(name) {
  const first = await agent[name]();
  const interrupts = roundTrip(first.data);
  const second = await agent.respondToInterrupts(interrupts, interrupts.map(() => agent.approve()));
  return second.data;
}
const out = {};
for (const name of ["triedInHandle", "plainInHandle"]) {
  try { out[name] = await run(name); } catch (error) { out[name] = { threw: String(error.message) }; }
}
writeFileSync("__result.json", JSON.stringify(out, null, 2));
