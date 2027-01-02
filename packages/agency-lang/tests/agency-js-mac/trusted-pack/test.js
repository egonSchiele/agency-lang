// A run that trusts a folder of TypeScript-backed modules
// (`hostConfig.sandbox.trustedModules`), with every program in the host's
// sandbox. Needs macOS, so only the Mac CI job runs it. See
// docs/dev/runtime/trusted-modules.md.
import { approve, checks, compileThenPause, hasInterrupts, respondToInterrupts, use } from "./agent.js";
import { nodeHost } from "agency-lang/runtime";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "fs";
import path from "path";
import { tmpdir } from "os";
import { tightSandbox } from "../../agency-js/containment.mjs";

const root = realpathSync(mkdtempSync(path.join(tmpdir(), "trusted-pack-")));
const work = path.join(root, "work");
mkdirSync(work);
const host = nodeHost({ sandbox: tightSandbox({ writable: [work] }) });

const folder = (name) => ({ source: path.resolve(name), compiled: path.resolve(name) });
const trusting = (...trustedModules) => ({ sandbox: { containChildren: true, trustedModules } });
const trusted = { host, hostConfig: trusting(folder("pack")) };
const untrusted = { host, hostConfig: { sandbox: { containChildren: true } } };

const relative = (files) => files.map((file) => path.relative(process.cwd(), file));
/** What came back, and the trusted files each start named. */
async function using(how, options = trusted, file, refuse) {
  const { data } = await use(how, file, refuse, options);
  const answer = data.error === undefined ? data.value : `failed: ${data.error}`;
  return { answer: answer?.data ?? answer, shown: data.shown.map(relative) };
}
const reason = async (words, run) => ((await run).answer.includes(words) ? words : (await run).answer);

/** Compiles under `trusted`, then resumes with `options`. */
async function resumedWith(options) {
  const paused = await compileThenPause(trusted);
  if (!hasInterrupts(paused.data)) return paused.data;
  return (await respondToInterrupts(paused.data, [approve()], { invocation: options })).data;
}

async function pausedInPack() {
  const paused = await use("pausing", "", false, trusted);
  if (!hasInterrupts(paused.data)) return paused.data;
  const resumed = await respondToInterrupts(paused.data, [approve()], { invocation: trusted });
  return resumed.data.value;
}

const ONLY_AGENCY = "only .agency files may be imported";
const outside = path.join(root, "outside.txt");
const fromEnvironment = async () => {
  process.env.AGENCY_CONFIG_OVERRIDES = JSON.stringify(trusted.hostConfig);
  const run = await using("runCode", untrusted);
  delete process.env.AGENCY_CONFIG_OVERRIDES;
  return run;
};

async function all(runs) {
  const answers = await Promise.all(Object.values(runs));
  return Object.fromEntries(Object.keys(runs).map((name, index) => [name, answers[index]]));
}

try {
  const environmentCannotGrant = await reason(ONLY_AGENCY, fromEnvironment());
  // All at once: runs with and without the grant don't affect each other.
  const result = await all({
    runFunction: using("runFunction"),
    learn: using("learn"),
    runFile: using("runFile"),
    runCode: using("runCode"),
    test: using("test").then(({ answer, shown }) => ({ answer, shown })),
    checks: checks(trusted).then((run) => run.data),
    checksWithoutTheGrant: checks(untrusted).then((run) => run.data),
    pausedInPack: pausedInPack(),
    unaskedWriteInside: using("writing", trusted, path.join(work, "x")),
    unaskedWriteOutside: using("writing", trusted, outside),
    withoutTheGrant: reason(ONLY_AGENCY, using("runCode", untrusted)),
    anotherPack: reason(ONLY_AGENCY, using("otherPack")),
    nested: using("nested"),
    nestedOtherPack: reason(ONLY_AGENCY, using("nestedOtherPack")),
    helperDirectly: reason(ONLY_AGENCY, using("helperDirectly")),
    packAsProgram: reason("can't be started as a program itself", using("packAsProgram")),
    refusedByPerson: reason("no host code", using("runFunction", trusted, "", true)),
    relativePath: reason(
      "is not an absolute path",
      using("runCode", { host, hostConfig: trusting({ source: "pack", compiled: "pack" }) }),
    ),
    notContained: reason(
      "also needs sandbox.containChildren",
      using("runCode", { host, hostConfig: { sandbox: { trustedModules: [folder("pack")] } } }),
    ),
    resumedWithTheGrant: resumedWith(trusted),
    resumedWithoutTheGrant: resumedWith(untrusted).then((answer) =>
      answer.includes("not in a folder this run trusts") ? "refused" : answer,
    ),
  });
  if (process.env.SHOW) console.error(JSON.stringify(result, null, 2));
  writeFileSync(
    "__result.json",
    JSON.stringify({ ...result, environmentCannotGrant, wroteOutside: existsSync(outside) }, null, 2),
  );
} finally {
  rmSync(root, { recursive: true, force: true });
}
