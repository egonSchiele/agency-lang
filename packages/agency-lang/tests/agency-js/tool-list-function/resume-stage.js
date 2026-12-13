import { approve, respondToInterrupts, __setLLMClient } from "./agent.js";
import { readFileSync, writeFileSync } from "node:fs";
import { scriptedClient } from "../hidden-tools/scriptedClient.js";

const { client, requests } = scriptedClient(["resumed later", "list resumed", "handoff resumed"]);
__setLLMClient(client);

const pauses = JSON.parse(readFileSync("test-output/pauses.json", "utf8"));
const later = await respondToInterrupts(
  pauses.later,
  pauses.later.map(() => approve()),
);
const list = await respondToInterrupts(
  pauses.list,
  pauses.list.map(() => approve()),
);

const handoff = await respondToInterrupts(
  pauses.handoff,
  pauses.handoff.map(() => approve()),
);

writeFileSync(
  "test-output/resumed.json",
  JSON.stringify({
    resumedLater: later.data,
    resumedList: list.data,
    resumedHandoff: handoff.data,
    listRequestOffersWeather: requests[1]?.tools.includes("getWeather") ?? false,
  }),
);
