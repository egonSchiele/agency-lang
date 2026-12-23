import { liveSearch } from "./agent.js";
import { writeLiveResult } from "../liveResult.mjs";

// Opt-in: only hits the live Bluesky AppView when AGENCY_LIVE_TESTS is set. The wire-type
// validation inside bskySearch does the real asserting: shape drift on a load-bearing
// field comes back as a failure, never a zero-filled Post.
await writeLiveResult(liveSearch);
