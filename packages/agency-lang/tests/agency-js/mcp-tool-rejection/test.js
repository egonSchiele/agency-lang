import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { fileURLToPath } from "url";
import {
  approve,
  approved,
  calledDirectly,
  handlerRejects,
  hasInterrupts,
  nobodyAnswers,
  outerRejects,
  personRejects,
  respondToInterrupts,
  ruleRejects,
  timeLimitRunsOut,
} from "./agent.js";
import { safeDeleteDirectoryWithin } from "../../../dist/lib/utils.js";

process.env.AGENCY_MCP_PATH = fileURLToPath(
  new URL("../../../lib/agents/agency-agent/tests/fakeMcpPackage.mjs", import.meta.url),
);

const LOG = "statelog.log";
const dir = mkdtempSync(join(tmpdir(), "mcp-tool-rejection-"));

// Every prompt a run showed that its test did not script an answer for.
// Each one is answered "r", which rejects, so no call runs on an answer
// nobody gave. The list is in the result, and the fixture has it empty.
const unexpectedPrompts = [];

function logEvents() {
  return existsSync(LOG)
    ? readFileSync(LOG, "utf-8")
        .split("\n")
        .filter((line) => line.trim() !== "")
        .map((line) => JSON.parse(line).data)
    : [];
}

// What the log says became of each `mcp::call` interrupt, in order.
function mcpCallOutcomes(events) {
  return events
    .filter((e) => e?.type === "interruptResolved" && e.interrupt?.effect === "mcp::call")
    .map((e) => e.outcome);
}

// Runs one node. Gives the tool messages the model read, in order, the
// result, and what the statelog recorded about the model's tool calls.
async function run(node, args = [], answers = []) {
  rmSync(LOG, { force: true });
  let read = [];
  const outcome = await node(...args, {
    callbacks: {
      onLLMCallStart: ({ messages }) => {
        read = messages.filter((m) => m.role === "tool").map((m) => m.content);
      },
    },
    inputOverride: async (prompt) => {
      if (answers.length === 0) {
        unexpectedPrompts.push(prompt);
        return "r";
      }
      return answers.shift();
    },
  });
  const events = logEvents();
  return {
    result: outcome.data,
    modelRead: read,
    interruptOutcomes: mcpCallOutcomes(events),
    completedToolCalls: events.filter((e) => e?.type === "toolCall").length,
  };
}

// Keeps the process busy, so a time limit runs out with no step in between.
function busyWait(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {}
}

// Runs `timeLimitRunsOut`. Its 500ms limit is used up after the model asks
// for the tool and before the call starts. Each pause is answered with an
// approval that lifts the limit. Gives what the run paused for, too.
async function runPastTimeLimit() {
  rmSync(LOG, { force: true });
  let read = [];
  let waited = false;
  const callbacks = {
    onLLMCallStart: ({ messages }) => {
      read = messages.filter((m) => m.role === "tool").map((m) => m.content);
    },
    onToolCallStart: () => {
      if (!waited) {
        waited = true;
        busyWait(700);
      }
    },
  };
  const pausedFor = [];
  let outcome = await timeLimitRunsOut({ callbacks });
  while (hasInterrupts(outcome.data) && pausedFor.length < 3) {
    pausedFor.push(outcome.data.map((interrupt) => interrupt.effect));
    outcome = await respondToInterrupts(
      outcome.data,
      outcome.data.map(() => approve({ disarm: ["time"] })),
      { metadata: { callbacks } },
    );
  }
  return {
    result: outcome.data,
    modelRead: read,
    interruptOutcomes: mcpCallOutcomes(logEvents()),
    pausedFor,
  };
}

let policyCount = 0;
const policyFile = () => join(dir, `policy-${policyCount++}.json`);

try {
  const results = {};
  results.handlerRejects = await run(handlerRejects);

  const typed = ["r", "use the staging project"];
  const agencyRead = await run(personRejects, ["agency", policyFile()], [...typed]);
  const mcpRead = await run(personRejects, ["mcp", policyFile()], [...typed]);
  results.personRejects = {
    modelRead: mcpRead.modelRead,
    sameAsAgencyFunction:
      JSON.stringify(mcpRead.modelRead) === JSON.stringify(agencyRead.modelRead),
  };

  results.ruleRejects = await run(ruleRejects, [policyFile()]);
  results.outerRejects = await run(outerRejects);
  results.nobodyAnswers = await run(nobodyAnswers);
  results.approved = await run(approved);
  results.calledDirectly = (await run(calledDirectly)).result;
  results.timeLimitRunsOut = await runPastTimeLimit();
  results.unexpectedPrompts = unexpectedPrompts;

  writeFileSync("__result.json", JSON.stringify(results, null, 2));
} finally {
  safeDeleteDirectoryWithin(tmpdir(), dir);
}
