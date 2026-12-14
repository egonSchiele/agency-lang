// A tool call through SimpleOpenAIClient. After merge, CI runs this with a
// real OpenAI key and the client makes both requests: the one that asks for
// the tool call, and the one that sends the tool's result back. On a pull
// request the runner sets AGENCY_LLM_MOCKS, and the mocks answer instead.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { SimpleOpenAIClient } from "agency-lang/runtime";
import { main, __setLLMClient } from "./agent.js";

let clientCalls = 0;
class CountingClient extends SimpleOpenAIClient {
  async text(config) {
    clientCalls++;
    return super.text(config);
  }
}

const usingMocks = process.env.AGENCY_LLM_MOCKS !== undefined;
if (!usingMocks) {
  __setLLMClient(new CountingClient());
}

const result = await main();
if (!usingMocks) {
  assert.ok(
    clientCalls >= 2,
    `expected two or more requests through the client, got ${clientCalls}`,
  );
}
writeFileSync(new URL("./__result.json", import.meta.url), JSON.stringify(result.data, null, 2));
