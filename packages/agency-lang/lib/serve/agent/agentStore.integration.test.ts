import fs from "fs";
import os from "os";
import path from "path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Policy } from "../../runtime/policy.js";
import { safeDeleteDirectoryWithin } from "../../utils.js";
import {
  agentOn,
  compileFixtures,
  OPEN_DOOR,
  removeFixtures,
  type Fixture,
} from "./agentTestHelpers.js";

// The example in the guide's "Keeping something for one conversation": a
// tool keeps a choice under the connection's id, and chat reads it.
const programKeepingIn = (store: string): string => `
import { Caller } from "std::connect"
import { readData, updateData } from "std::store"

static const STORE = ${JSON.stringify(store)}

def setModel(connection: string, name: string): Result {
  """
  Choose the model for this conversation.
  """
  updateData(STORE, connection) as data {
    data.model = name
    return data
  }?
  return success("Using \${name}.")
}

public node tools(caller: Caller) {
  return [setModel.partial(connection: caller.connection)]
}

public node chat(caller: Caller, message: string) {
  const data = readData(STORE, caller.connection)
  if (isFailure(data)) {
    return data
  }
  const model = data.value.model ?? "default"
  return "model=\${model}"
}
`;

describe("a served program that keeps something for one conversation", () => {
  let fixture: Fixture;
  let store: string;

  beforeAll(() => {
    store = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agency-agent-store-")));
    fixture = compileFixtures("agent-store", { keeping: programKeepingIn(store) });
  });

  afterAll(() => {
    removeFixtures(fixture);
    safeDeleteDirectoryWithin(os.tmpdir(), store);
  });

  it("changes what a later chat on that connection reads, and no other", async () => {
    // `store` is read when the test runs, after beforeAll has set it.
    const policy: Policy = {
      ...OPEN_DOOR,
      "std::storeRead": [{ match: { store }, action: "approve" }],
      "std::storeWrite": [{ match: { store }, action: "approve" }],
    };
    const agent = await agentOn(fixture.compiledPath("keeping"), { policy });
    const first = await agent.connect("perry");
    const second = await agent.connect("perry");
    const say = async (reply: typeof first) =>
      (await agent.send("POST", "/chat", reply.connection, { message: "hi" })).body;

    expect(await say(first)).toEqual({ success: true, value: "model=default" });
    const set = await agent.send("POST", "/call/setModel", first.connection, {
      args: { name: "sonnet" },
    });
    expect(set.body).toEqual({ success: true, value: "Using sonnet." });

    expect(await say(first)).toEqual({ success: true, value: "model=sonnet" });
    expect(await say(second)).toEqual({ success: true, value: "model=default" });
  });

  it("does not say it saved when the serving policy has no rule for the store", async () => {
    const agent = await agentOn(fixture.compiledPath("keeping"), { policy: OPEN_DOOR });
    const { connection } = await agent.connect("perry");
    const set = await agent.send("POST", "/call/setModel", connection, {
      args: { name: "sonnet" },
    });
    expect(set.body).toEqual({ success: false, error: "The call was not approved." });
  });
});
