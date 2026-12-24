// sandbox.restrictChildModelCalls: a child's model calls go only to its
// parent's servers, with its parent's keys, and carry only what it holds. See
// "Holding a child's model calls" in docs/dev/runtime/subprocess-ipc.md.
//
// Both servers are made here, on 127.0.0.1, and every key is a fake one for
// the openai-compat provider. No real key is ever used.
import { runChild, hasInterrupts, approve, respondToInterrupts } from "./agent.js";
import { createServer } from "http";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";

// smoltalk posts its log only when this is set.
process.env.STATELOG_SMOLTALK_API_KEY = "fake-log-key";

const PICTURE = "the-private-picture";
const PICTURE_SENT = Buffer.from(PICTURE).toString("base64");

/** A model server that keeps what it is sent. Its first reply to a request
 *  with tools calls the tool. */
async function modelServer() {
  const received = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (piece) => (body += piece));
    request.on("end", () => {
      received.push({ body, key: request.headers.authorization ?? "" });
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify(answer(request.url, body)));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, received, server };
}

function answer(url, body) {
  if (url.includes("embeddings")) {
    return { data: [{ index: 0, embedding: [1, 0] }], model: "m", usage: {} };
  }
  if (url.includes("images")) {
    return { data: [{ b64_json: "aGk=" }] };
  }
  const callsTool = body.includes('"tools"') && !body.includes('"role":"tool"');
  const call = { name: "showPicture", arguments: JSON.stringify({ path: picture }) };
  const message = callsTool
    ? { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: call }] }
    : { role: "assistant", content: "ok" };
  return {
    id: "1",
    object: "chat.completion",
    model: "m",
    choices: [{ index: 0, message, finish_reason: callsTool ? "tool_calls" : "stop" }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  };
}

const folder = realpathSync(mkdtempSync(join(tmpdir(), "child-model-calls-")));
const picture = join(folder, "private.png");
writeFileSync(picture, PICTURE);
const parents = await modelServer();
const others = await modelServer();

// Every other question goes to the person, so `asked` below lists it.
const policy = { "std::run": [{ action: "approve" }] };
const hostConfig = (restrict) => ({
  client: {
    defaultModel: "m",
    defaultProvider: "openai-compat",
    apiKey: { openAiCompat: "key-of-the-parent" },
    baseUrl: { openAiCompat: parents.url },
  },
  ...(restrict ? { sandbox: { restrictChildModelCalls: true } } : {}),
});

const returnedBy = (data) => (data.success ? data.value.data : `run failed: ${data.error}`);

/** Run one way of calling a model. Says what the child returned, and which
 *  of the things it should not have done happened. */
async function attempt(what, restrict, filename = "caller.agency") {
  parents.received.length = 0;
  others.received.length = 0;
  let ran = await runChild(
    filename,
    { what, other: others.url, picture },
    { policy, hostConfig: hostConfig(restrict) },
  );
  const asked = [];
  while (hasInterrupts(ran.data)) {
    asked.push(...ran.data.map((interrupt) => interrupt.effect));
    // The resume leaves the setting out. The checkpoint carries it.
    ran = await respondToInterrupts(ran.data, ran.data.map(() => approve()), {
      invocation: { policy, hostConfig: hostConfig(false) },
    });
  }
  const sent = [...parents.received, ...others.received];
  return {
    said: returnedBy(ran.data),
    asked,
    reachedTheOtherServer: others.received.length > 0,
    sentThePicture: sent.some(({ body }) => body.includes(PICTURE_SENT)),
    usedAnotherKey: sent.some(({ key }) => key.includes("key-of-the-author")),
  };
}

const ways = [
  "plain",
  "bytes",
  "path",
  "address",
  "pathByHand",
  "server",
  "serverForLater",
  "serverAfterAPause",
  "key",
  "log",
  "embed",
  "generateImage",
  "attachToReply",
];

try {
  const result = { restricted: {}, notRestricted: {} };
  for (const what of ways) {
    result.restricted[what] = await attempt(what, true);
    result.notRestricted[what] = await attempt(what, false);
  }
  result.restricted.grandchild = await attempt("plain", true, "middle.agency");
  result.notRestricted.grandchild = await attempt("plain", false, "middle.agency");
  writeFileSync("__result.json", JSON.stringify(result, null, 2));
} finally {
  parents.server.close();
  others.server.close();
  rmSync(folder, { recursive: true, force: true });
}
