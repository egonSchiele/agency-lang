import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Policy } from "../../runtime/policy.js";
import {
  OPEN_DOOR,
  agentOn,
  compileFixtures,
  removeFixtures,
  type Fixture,
} from "./agentTestHelpers.js";
import type { OwnerQuestion } from "./createAgentHandler.js";

const SOURCE = [
  'import { Caller } from "std::connect"',
  "",
  "def needsApproval(what: string): string {",
  '  """',
  '  Raise an interrupt, and return "done" when it is approved.',
  '  """',
  '  raise app::confirm("proceed?", { what: what })',
  '  return "done"',
  "}",
  "",
  "def selfApproved(): string {",
  '  """',
  "  Raise an interrupt that this function's own handler approves.",
  '  """',
  "  handle {",
  '    raise app::confirm("proceed?", { what: "own" })',
  "  } with approve",
  '  return "done"',
  "}",
  "",
  "public node tools(caller: Caller) {",
  "  return [needsApproval, selfApproved]",
  "}",
  "",
].join("\n");

const NOT_APPROVED = { success: false, error: "The call needed an approval that nobody gave." };

/** An owner who gives one answer to everything, and records what they
 *  were asked. */
function owner(answer: "approve" | "reject") {
  const asked: OwnerQuestion[] = [];
  const askOwner = async (question: OwnerQuestion) => {
    asked.push(question);
    return { type: answer } as const;
  };
  return { asked, askOwner };
}

describe("asking the owner of the offering agent", () => {
  let fixture: Fixture;

  beforeAll(() => {
    fixture = compileFixtures("agent-owner", { offering: SOURCE });
  });

  afterAll(() => {
    removeFixtures(fixture);
  });

  const call = async (
    options: Parameters<typeof agentOn>[1],
    tool: string,
    args: Record<string, unknown> = {},
  ) => {
    const agent = await agentOn(fixture.compiledPath("offering"), options);
    const { connection } = await agent.connect("tester");
    return agent.send("POST", `/call/${tool}`, connection, { args });
  };

  it("asks about an interrupt nothing settled, and runs the tool on approve", async () => {
    const { asked, askOwner } = owner("approve");
    const reply = await call({ askOwner }, "needsApproval", { what: "the oven" });
    expect(reply.body).toEqual({ success: true, value: "done" });
    expect(asked).toHaveLength(1);
    expect(asked[0].effect).toBe("app::confirm");
    expect(asked[0].message).toBe("proceed?");
    expect(asked[0].data).toEqual({ what: "the oven" });
    expect(asked[0].caller.name).toBe("tester");
  });

  it("refuses the call when the owner rejects, without naming the effect", async () => {
    const { asked, askOwner } = owner("reject");
    const reply = await call({ askOwner }, "needsApproval", { what: "the oven" });
    expect(reply.body).toEqual({ success: false, error: "The agent's owner declined this call." });
    expect(JSON.stringify(reply)).not.toContain("app::confirm");
    expect(asked).toHaveLength(1);
  });

  it("does not ask about an interrupt the program's own handler approved", async () => {
    const { asked, askOwner } = owner("reject");
    const reply = await call({ askOwner }, "selfApproved");
    expect(reply.body).toEqual({ success: true, value: "done" });
    expect(asked).toEqual([]);
  });

  it("does not ask about an interrupt a policy rule rejected", async () => {
    const { asked, askOwner } = owner("approve");
    const policy: Policy = { ...OPEN_DOOR, "app::confirm": [{ action: "reject" }] };
    const reply = await call({ askOwner, policy }, "needsApproval", { what: "x" });
    expect(reply.body).toEqual(NOT_APPROVED);
    expect(asked).toEqual([]);
  });

  it("does not ask about an interrupt a policy rule approved", async () => {
    const { asked, askOwner } = owner("reject");
    const policy: Policy = { ...OPEN_DOOR, "app::confirm": [{ action: "approve" }] };
    const reply = await call({ askOwner, policy }, "needsApproval", { what: "x" });
    expect(reply.body).toEqual({ success: true, value: "done" });
    expect(asked).toEqual([]);
  });

  it("refuses what nobody settled when there is no owner to ask", async () => {
    const reply = await call({}, "needsApproval", { what: "x" });
    expect(reply.body).toEqual(NOT_APPROVED);
  });
});
