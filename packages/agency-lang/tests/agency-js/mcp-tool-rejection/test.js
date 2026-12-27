import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { fileURLToPath } from "url";
import {
  approved,
  calledDirectly,
  handlerRejects,
  nobodyAnswers,
  outerRejects,
  personRejects,
  ruleRejects,
} from "./agent.js";
import { safeDeleteDirectoryWithin } from "../../../dist/lib/utils.js";

process.env.AGENCY_MCP_PATH = fileURLToPath(
  new URL("../../../lib/agents/agency-agent/tests/fakeMcpPackage.mjs", import.meta.url),
);

const LOG = "statelog.log";
const dir = mkdtempSync(join(tmpdir(), "mcp-tool-rejection-"));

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
    inputOverride: async () => {
      if (answers.length === 0) throw new Error("Unexpected extra input() call");
      return answers.shift();
    },
  });
  const events = existsSync(LOG)
    ? readFileSync(LOG, "utf-8")
        .split("\n")
        .filter((line) => line.trim() !== "")
        .map((line) => JSON.parse(line).data)
    : [];
  const resolved = events.filter(
    (e) => e?.type === "interruptResolved" && e.interrupt?.effect === "mcp::call",
  );
  return {
    result: outcome.data,
    modelRead: read,
    interruptOutcomes: resolved.map((e) => e.outcome),
    completedToolCalls: events.filter((e) => e?.type === "toolCall").length,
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

  writeFileSync("__result.json", JSON.stringify(results, null, 2));
} finally {
  safeDeleteDirectoryWithin(tmpdir(), dir);
}
