import { main } from "./agent.js";
import { realpathSync, rmSync, writeFileSync } from "fs";
import { messagesFixture } from "../messagesFixture.mjs";

// image() and file() check that the file is there once it is approved.
const FILES = ["cat.png", "report.pdf"];
FILES.forEach((name) => writeFileSync(name, "not read"));
const result = await main();
FILES.forEach((name) => rmSync(name));
writeFileSync(
  "__result.json",
  JSON.stringify({ data: result.data, messages: messagesFixture(result.messages) }, null, 2)
    .split(realpathSync("."))
    .join("."),
);
