import { liveGdelt } from "./agent.js";
import { writeLiveResult } from "../liveResult.mjs";

// Opt-in: only hits the live GDELT API when AGENCY_LIVE_TESTS is set. The handler
// approves std::gdelt and std::http::fetchJSON and rejects anything else, so the call
// reaches the real API and an unexpected effect fails the test.
await writeLiveResult(liveGdelt);
