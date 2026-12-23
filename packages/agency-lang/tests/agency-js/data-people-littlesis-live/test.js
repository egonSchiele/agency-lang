import { liveSearch } from "./agent.js";
import { writeLiveResult } from "../liveResult.mjs";

// Opt-in: only hits the live LittleSis API when AGENCY_LIVE_TESTS is set. The handler approves both
// std::littlesis and std::http::fetchJSON, then resumes into the real fetch. If either approval is
// missing (or the internal approve regresses), the fetch is rejected and the test fails.
await writeLiveResult(liveSearch);
