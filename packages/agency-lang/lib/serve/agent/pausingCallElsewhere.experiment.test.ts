// An experiment, not a finished test. It asks: can the node that calls an
// offered tool live in a different file from the tool, such as the
// standard library? The tool reads a top-level variable of its own file,
// which is the thing most likely to break.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadCompiledModule } from "../loadCompiledModule.js";
import { compileFixtures, removeFixtures, type Fixture } from "./agentTestHelpers.js";

const OFFERING = [
  'import { Caller } from "std::connect"',
  "",
  'let greeting = "hello"',
  'static const place = "the gym"',
  "",
  "def greet(who: string): string {",
  '  """',
  "  Greet someone, after an approval.",
  '  """',
  '  raise app::confirm("greet?", { who: who })',
  '  return greeting + " " + who + " from " + place',
  "}",
  "",
  "public node tools(caller: Caller) {",
  "  return [greet]",
  "}",
  "",
].join("\n");

const ELSEWHERE = [
  'import { _invokeLearned } from "std::agency"',
  "",
  "node callOffered(tool: any, args: any) {",
  "  return _invokeLearned(tool, args)",
  "}",
  "",
].join("\n");

type Outcome = { status: string; value?: { data?: unknown }; error?: unknown };

describe("experiment: the calling node lives in another file", () => {
  let fixture: Fixture;
  let offering: Record<string, any>;
  let elsewhere: Record<string, any>;

  beforeAll(async () => {
    fixture = compileFixtures("agent-pausing-elsewhere", {
      offering: OFFERING,
      elsewhere: ELSEWHERE,
    });
    offering = await loadCompiledModule(fixture.compiledPath("offering"), "1", "experiment");
    elsewhere = await loadCompiledModule(fixture.compiledPath("elsewhere"), "1", "experiment");
  });

  afterAll(() => {
    removeFixtures(fixture);
  });

  const caller = { name: "perry", verified: false, address: "127.0.0.1", callback: null };

  function dataOf(outcome: Outcome): unknown {
    if (outcome.status === "threw") {
      throw outcome.error;
    }
    return outcome.value?.data;
  }

  it("pauses, resumes, and the tool still sees its own file's variables", async () => {
    const listed = dataOf(await offering.__invokeNodeForServe("tools", { caller }, { policy: {} }));
    const [tool] = listed as unknown[];
    const paused = dataOf(
      await elsewhere.__invokeNodeForServe(
        "callOffered",
        { tool, args: { who: "perry" } },
        { policy: {} },
      ),
    );
    expect(elsewhere.hasInterrupts(paused)).toBe(true);
    const done = dataOf(
      await elsewhere.__respondToInterruptsForServe(
        JSON.parse(JSON.stringify(paused)),
        [elsewhere.approve()],
        { invocation: { policy: {} } },
      ),
    );
    expect(done).toBe("hello perry from the gym");
  });
});
