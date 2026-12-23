import { liveSearch } from "./agent.js";
import { writeLiveResult } from "../liveResult.mjs";

// Opt-in: only hits the live Wikidata API when AGENCY_LIVE_TESTS is set.
await writeLiveResult(liveSearch);
