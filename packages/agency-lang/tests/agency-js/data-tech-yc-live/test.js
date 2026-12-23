import { liveBatch } from "./agent.js";
import { writeLiveResult } from "../liveResult.mjs";

// Opt-in: only hits the live yc-oss API when AGENCY_LIVE_TESTS is set.
await writeLiveResult(liveBatch);
