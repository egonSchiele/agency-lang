import { approve, respondToInterrupts, __setLLMClient } from "./agent.js";
import { readFileSync, writeFileSync } from "node:fs";
import { scriptedClient } from "./scriptedClient.js";

const { client, requests } = scriptedClient(["done"]);
__setLLMClient(client);

const persisted = JSON.parse(readFileSync("test-output/interrupts.json", "utf8"));
const resumed = await respondToInterrupts(
  persisted,
  persisted.map(() => approve()),
);

writeFileSync(
  "test-output/resumed.json",
  JSON.stringify({
    resumedReply: resumed.data,
    resumedRequestHidden: requests[0]?.hidden.length ?? 0,
  }),
);
