import { writeFileSync } from "node:fs";

/** The body of a `data-*-live` test. Without AGENCY_LIVE_TESTS it calls
 *  nothing and writes a pass, so the fixture matches. With it, it runs
 *  `node`, which returns "ok" or why the connector fell short, and writes
 *  that reason beside `ok: false`, so the fixture diff names the cause. */
export async function writeLiveResult(node) {
  const outcome = process.env.AGENCY_LIVE_TESTS
    ? ((await node())?.data ?? "the node returned nothing")
    : "ok";
  const result = outcome === "ok" ? { ok: true } : { ok: false, error: String(outcome) };
  writeFileSync("__result.json", JSON.stringify(result, null, 2));
}
