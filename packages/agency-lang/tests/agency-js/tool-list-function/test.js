import {
  grows,
  pausesLater,
  listPauses,
  listFails,
  handoffThenListPauses,
  hasInterrupts,
  __setLLMClient,
} from "./agent.js";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { safeDeleteDirectoryWithin } from "../../../dist/lib/utils.js";
import { scriptedClient } from "../hidden-tools/scriptedClient.js";

safeDeleteDirectoryWithin(process.cwd(), resolve("test-output"));
mkdirSync("test-output", { recursive: true });

const { client, requests } = scriptedClient([
  // grows
  { name: "addWeather", args: {} },
  { name: "getWeather", args: { city: "Oslo" } },
  "grew",
  // pausesLater: round 2's tool pauses
  { name: "addPausingWeather", args: {} },
  { name: "getWeatherAfterApproval", args: { city: "Oslo" } },
  // handoffThenListPauses: the handoff runs, then the list function pauses
  { name: "coder", args: {} },
]);
__setLLMClient(client);

const grew = await grows();
const pausedLater = await pausesLater();
const listPaused = await listPauses();
const failed = await listFails();
const requestsBeforeHandoff = requests.length;
const handoffPaused = await handoffThenListPauses();

writeFileSync(
  "test-output/pauses.json",
  JSON.stringify({
    later: pausedLater.data,
    list: listPaused.data,
    handoff: handoffPaused.data,
  }),
);
// A new process answers both pauses from their checkpoints.
execFileSync(process.execPath, ["./resume-stage.js"], { stdio: "inherit" });
const resumed = JSON.parse(readFileSync("test-output/resumed.json", "utf8"));

const offers = (index, name) => requests[index]?.tools.includes(name) ?? false;
const weatherRan = requests[2]?.messages.includes("Oslo: 18C") ?? false;

writeFileSync(
  "__result.json",
  JSON.stringify(
    {
      grew: grew.data,
      firstOffersWeather: offers(0, "getWeather"),
      secondOffersWeather: offers(1, "getWeather"),
      pausedLater: hasInterrupts(pausedLater.data),
      listPaused: hasInterrupts(listPaused.data),
      listPausedBeforeAnyRequest: requestsBeforeHandoff === 5,
      handoffPaused: hasInterrupts(handoffPaused.data),
      failed: failed.data,
      weatherRan,
      ...resumed,
    },
    null,
    2,
  ),
);
