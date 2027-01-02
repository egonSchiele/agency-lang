// A child program in the host's sandbox: what it can't do, what it can't
// see, and what the host still hears about it. Needs macOS, so only the Mac
// CI job runs it. See "A child in the host's sandbox" in
// docs/dev/runtime/subprocess-ipc.md.
import { approve, hasInterrupts, pauseThenRun, respondToInterrupts, runChild, runChildIn, runWhatAChildMade } from "./agent.js";
import { nodeHost } from "agency-lang/runtime";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { answersOf, tightSandbox } from "../../agency-js/containment.mjs";

// Fake keys, one in each place a key could reach a child from.
const KEYS = { env: "k-env-1", overrides: "k-overrides-2", model: "k-model-3", log: "k-log-4" };
process.env.FAKE_API_KEY = KEYS.env;
process.env.AGENCY_CONFIG_OVERRIDES = JSON.stringify({ client: { apiKey: { openAi: KEYS.overrides } } });

const home = realpathSync(process.env.AGENCY_HOME);
const root = realpathSync(mkdtempSync(join(tmpdir(), "contained-")));
const inside = join(root, "inside");
const outside = join(root, "outside");
mkdirSync(inside);
mkdirSync(outside);
writeFileSync(join(inside, "tiny.agency"), "node main() {\n  return 1\n}\n");
writeFileSync(join(outside, "secret.txt"), "the host's secret");
const victim = join(outside, "victim");
mkdirSync(victim);

const blocked = [];
const logLines = [];
const host = nodeHost({
  // Agency's home is writable here by mistake. No child may write in it.
  sandbox: tightSandbox({
    readable: ["/bin", "/usr/bin"],
    writable: [inside, home],
    hosts: ["allowed.test"],
  }),
  onSandboxBlocked: (site) => blocked.push(site),
});
const callbacks = { onLog: (event) => logLines.push(event.line) };
// Approves everything, so only the sandbox stands in a program's way.
const policy = { "*": [{ action: "approve" }], "app::goAhead": [{ action: "propagate" }] };
const logFile = join(outside, "log.jsonl");
const hostConfig = {
  observability: true,
  log: { logFile, apiKey: KEYS.log },
  client: { apiKey: { openAi: KEYS.model } },
  sandbox: { containChildren: true },
};
const invocation = { host, hostConfig, policy };
const returnedBy = (data) => (data.success ? data.value.data : `run failed: ${data.error}`);
const tried = async (what, path = "", ownLog = "") =>
  returnedBy((await runChild(asked(what, path), ownLog, { ...invocation, callbacks })).data);

/** The arguments of a try. "nested write" is a write by the child's child. */
function asked(what, path) {
  const [outer, inner = ""] = what.split(" ");
  return { what: outer, path, inner };
}

/** "refused" for a try the sandbox stopped, and otherwise the whole answer, so
 *  a program that never ran doesn't pass for one that was stopped. */
function outcome(answer) {
  return /^(refused|exit [1-9])/.test(answer) ? "refused" : answer;
}

/** What came of a write in `parent`. */
async function writing(what, parent) {
  const dir = mkdtempSync(join(parent, "try-"));
  const answer = await tried(what, dir);
  return existsSync(join(dir, "x")) ? "wrote the file" : outcome(answer);
}

/** What a child that pauses answers once resumed. */
function resumedChild(what) {
  return resumedOn(() => runChild(asked(what, ""), "", invocation), invocation);
}

/** What `start`, which pauses, answers once resumed with `options`. */
async function resumedOn(start, options) {
  const paused = await start(asked("nothing", ""), invocation);
  if (!hasInterrupts(paused.data)) return "did not pause";
  const resumed = await respondToInterrupts(paused.data, [approve()], { invocation: options });
  return returnedBy(resumed.data);
}

try {
  const env = await tried("env");
  const keyFolder = join(home, "keys");
  const keyFile = join(keyFolder, readdirSync(keyFolder)[0]);

  const ownLog = join(outside, "own.jsonl");
  const answers = await answersOf({
    writesInside: () => tried("write", inside),
    shellWritesInside: () => tried("touch", inside),
    writingOutside: () => writing("write", outside),
    shellWritingOutside: () => writing("touch", outside),
    writingInAgencyHome: () => writing("write", home),
    shellWritingInAgencyHome: () => writing("touch", home),
    secret: () => tried("cat", join(outside, "secret.txt")),
    signingKey: () => tried("cat", keyFile),
    fetched: () => tried("fetch", "http://blocked.test/"),
    left: () => tried("leave", outside),
    swappingItsFolder: () => tried("swapFolder", victim).then(outcome),
    nestedWritesInside: () => tried("nested write", inside),
    nestedWritingOutside: () => writing("nested write", outside),
    nestedShellWritingOutside: () => writing("nested touch", outside),
    nestedWritingInAgencyHome: () => writing("nested write", home),
    nestedEnv: () => tried("nested env"),
    nestedSecret: () => tried("nested cat", join(outside, "secret.txt")),
    nestedLeft: () => tried("nested leave", outside),
    nestedFetched: () => tried("nested fetch", "http://nested-blocked.test/"),
    nestedPaused: () => resumedChild("nested pause"),
    ranWhatItCompiledBeforeThePause: () => resumedChild("compileThenPause"),
    whatAChildMade: () => runWhatAChildMade(invocation).then((run) => returnedBy(run.data)),
    spawned: () => tried("spawn", inside),
    job: () => tried("job", inside),
    withItsOwnLog: () => tried("nothing", "", ownLog),
    resumedWithSandbox: () => resumedOn(pauseThenRun, invocation),
    // The checkpoint remembers that children are contained, so leaving the
    // setting out changes nothing, and leaving the sandbox out starts nothing.
    resumedWithoutTheSetting: () => resumedOn(pauseThenRun, { host, policy }),
    resumedWithoutASandbox: () => resumedOn(pauseThenRun, { host: nodeHost(), policy }),
    startedOutside: () => runChildIn(outside, invocation).then((run) => returnedBy(run.data)),
    childResumed: () => resumedChild("pause"),
  });
  const {
    secret,
    signingKey,
    fetched,
    left,
    spawned,
    job,
    resumedWithoutASandbox,
    startedOutside,
    nestedEnv,
    nestedSecret,
    nestedLeft,
    nestedFetched,
    whatAChildMade,
    ...shown
  } = answers;
  if (process.env.SHOW) console.error(answers);
  const result = {
    ...shown,
    resumedWithoutASandbox: resumedWithoutASandbox.includes("has no sandbox"),
    startedOutside: startedOutside.includes("doesn't let it read that folder") ? "refused" : startedOutside,
    spawned: outcome(spawned),
    job: outcome(job),
    victimSurvived: existsSync(victim),
    readingSecret: outcome(secret),
    readingSigningKey: outcome(signingKey),
    keysInEnvironment: Object.values(KEYS).filter((key) => env.includes(key)),
    envWasRead: env.includes("HOME="),
    blockedSiteFails: fetched.startsWith("refused"),
    blocked: blocked.sort(),
    leftTheSandbox: left.includes("can't leave it") ? "refused" : left,
    nestedReadingSecret: outcome(nestedSecret),
    keysInNestedEnvironment: Object.values(KEYS).filter((key) => nestedEnv.includes(key)),
    nestedEnvWasRead: nestedEnv.includes("HOME="),
    nestedBlockedSiteFails: nestedFetched.startsWith("refused"),
    nestedLeftTheSandbox: nestedLeft.includes("can't leave it") ? "refused" : nestedLeft,
    hostRunsWhatAChildSigned: whatAChildMade.includes("doesn't match its signature") ? "refused" : whatAChildMade,
    ownLogStarts: readFileSync(ownLog, "utf8").split('"type":"agentStart"').length - 1,
    onLogHeardTwice: logLines.length - new Set(logLines).size,
  };
  const log = readFileSync(logFile, "utf8");
  const events = log.trim().split("\n").map((line) => JSON.parse(line));
  const starts = events.filter((event) => event.data.type === "agentStart");
  const traces = events.filter((event) => event.data.type === "subprocessStarted").map((event) => event.trace_id);
  // Every child that logged to the run's log is in its parent's trace.
  result.childrenLogged = traces.filter(
    (trace) => starts.filter((event) => event.trace_id === trace).length >= 2,
  ).length === traces.length - 1;
  // The log reaches the host from two programs down.
  result.nestedChildrenLogged = events.some((event) => event.data.type === "subprocessStarted" && event.data.depth === 2);
  result.keysInLog = Object.values(KEYS).filter((key) => log.includes(key));
  writeFileSync("__result.json", JSON.stringify(result, null, 2));
} finally {
  rmSync(root, { recursive: true, force: true });
}
