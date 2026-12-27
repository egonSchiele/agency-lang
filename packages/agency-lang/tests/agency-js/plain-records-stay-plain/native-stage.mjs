import { nativeValues, approve, respondToInterrupts } from "./agent.js";
import { readFileSync, writeFileSync } from "node:fs";

if (process.argv[2] === "pause") {
  const first = await nativeValues(new Set(["a"]), new Date(0));
  writeFileSync("native-interrupts.json", JSON.stringify(first.data));
} else {
  const interrupts = JSON.parse(readFileSync("native-interrupts.json", "utf8"));
  const done = await respondToInterrupts(interrupts, interrupts.map(() => approve()));
  writeFileSync("native-result.json", JSON.stringify(done.data));
}
