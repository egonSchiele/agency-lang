import { main } from "./agent.js";
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { safeDeleteDirectoryWithin } from "../../../dist/lib/utils.js";

const tempRoot = realpathSync(tmpdir());
const root = realpathSync(mkdtempSync(join(tempRoot, "cli-policy-failed-prompt-")));

// The folder question is skipped when it has one folder to offer, so the
// requests name a folder inside `root`.
const dir = join(root, "outer", "inner");

const PROMPT_FAILS = Symbol("the prompt throws");

// Each case makes the same request twice. A prompt fails during the first
// one, and the person answers the second one.
const cases = {
  firstPrompt: { kind: "deploy", answers: [PROMPT_FAILS, "a"] },
  alwaysHereFolder: { kind: "read", answers: ["ap", PROMPT_FAILS, "a"] },
  alwaysSetFolder: { kind: "read", answers: ["as", PROMPT_FAILS, "a"] },
  alwaysHereCommand: { kind: "exec", answers: ["ap", PROMPT_FAILS, "a"] },
  alwaysHereCommandThenFolder: { kind: "exec", answers: ["ap", "1", PROMPT_FAILS, "a"] },
  rejectGuidance: { kind: "deploy", answers: ["r", PROMPT_FAILS, "a"] },
  question: { kind: "question", answers: [PROMPT_FAILS, "Ada"] },
};

async function run(name, { kind, answers }) {
  const policyFile = join(root, `${name}.json`);
  const queue = [...answers];
  const inputOverride = async () => {
    if (queue.length === 0) {
      throw new Error("Unexpected extra input() call");
    }
    const answer = queue.shift();
    if (answer === PROMPT_FAILS) {
      throw new Error("terminal went away");
    }
    return answer;
  };
  const result = await main({ policyFile, kind, dir }, { inputOverride });
  const saved = existsSync(policyFile) ? JSON.parse(readFileSync(policyFile, "utf8")) : null;
  return { ...result.data, saved, remainingAnswers: queue.length };
}

try {
  const results = {};
  for (const [name, testCase] of Object.entries(cases)) {
    results[name] = await run(name, testCase);
  }
  writeFileSync("__result.json", JSON.stringify(results, null, 2));
} finally {
  safeDeleteDirectoryWithin(tempRoot, root);
}
