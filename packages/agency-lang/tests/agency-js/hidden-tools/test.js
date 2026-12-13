import {
  withCatalog,
  withoutCatalog,
  blockRefused,
  hasInterrupts,
  __setLLMClient,
} from "./agent.js";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { safeDeleteDirectoryWithin } from "../../../dist/lib/utils.js";
import { scriptedClient } from "./scriptedClient.js";

// A catalog this big, kept on the thread as one function, must add almost
// nothing to a checkpoint: the thread holds a reference, not the tools.
const CATALOG_SIZE = 200;
const ALLOWED_GROWTH_BYTES = 10000;

safeDeleteDirectoryWithin(process.cwd(), resolve("test-output"));
mkdirSync("test-output", { recursive: true });

const { client, requests } = scriptedClient([
  { name: "pausing", args: { text: "a" } },
  { name: "pausing", args: { text: "a" } },
]);
__setLLMClient(client);

const paused = await withCatalog(CATALOG_SIZE);
const pausedWithout = await withoutCatalog();
const bothPaused = hasInterrupts(paused.data) && hasInterrupts(pausedWithout.data);
const growth = JSON.stringify(paused.data).length - JSON.stringify(pausedWithout.data).length;

const blockMessage = String((await blockRefused()).data);

writeFileSync("test-output/interrupts.json", JSON.stringify(paused.data));
// A new process resumes the pause: the thread's function has to come back
// from the checkpoint and be called again for the next request.
execFileSync(process.execPath, ["./resume-stage.js"], { stdio: "inherit" });
const resumed = JSON.parse(readFileSync("test-output/resumed.json", "utf8"));

writeFileSync(
  "__result.json",
  JSON.stringify(
    {
      bothPaused,
      firstRequestHidden: requests[0].hidden.length,
      withoutCatalogHidden: requests[1].hidden.length,
      checkpointGrowthWithinLimit: growth < ALLOWED_GROWTH_BYTES,
      blockRefused: /inline block cannot be kept on a thread/.test(blockMessage),
      ...resumed,
    },
    null,
    2,
  ),
);
