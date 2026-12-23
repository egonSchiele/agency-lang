import { liveCheck } from "./agent.js";
import { writeLiveResult } from "../liveResult.mjs";

await writeLiveResult(liveCheck);
