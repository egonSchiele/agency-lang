import { liveTop } from "./agent.js";
import { writeLiveResult } from "../liveResult.mjs";

// Opt-in: only hits the live HN API when AGENCY_LIVE_TESTS is set. Exercises the hydration loop
// (1 id-list fetch + up to 3 item fetches).
await writeLiveResult(liveTop);
