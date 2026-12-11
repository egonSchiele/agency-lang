import { work, send, refusedSend, fetchPayload } from "./agent.js";
import { unlinkSync, writeFileSync } from "fs";
import http from "http";

try {
  unlinkSync("statelog.log");
} catch {
  // ignore ENOENT
}

// A backend that keeps what it is sent.
const received = [];
const server = http.createServer((request, response) => {
  const chunks = [];
  request.on("data", (chunk) => chunks.push(chunk));
  request.on("end", () => {
    received.push({
      contentType: request.headers["content-type"],
      testHeader: request.headers["x-test"],
      body: Buffer.concat(chunks),
    });
    response.writeHead(200);
    response.end();
  });
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const endpoint = `http://127.0.0.1:${server.address().port}/v1/traces`;

await work("Please look up the zephyrine notes.");
const sent = (await send(endpoint)).data;
const afterSend = received.length;
const refused = (await refusedSend(endpoint)).data;
const asFetch = (await fetchPayload(endpoint)).data;
server.close();

writeFileSync(
  "__result.json",
  JSON.stringify(
    {
      failed: sent.failed ?? null,
      sentATurn: sent.sent >= 1,
      refused: sent.refused,
      requestsArrived: afterSend >= 1,
      contentType: received[0]?.contentType ?? null,
      testHeader: received[0]?.testHeader ?? null,
      noPromptText: !received.some((item) => item.body.includes("zephyrine")),
      effects: [...new Set(sent.effects)].sort(),
      samePayloadAsFetch: JSON.stringify(sent.fetchPayloads[0]) === JSON.stringify(asFetch),
      rejectedSendFailed: refused,
      rejectedSendSentNothing: received.length === afterSend,
    },
    null,
    2,
  ),
);
