import * as agent from "./agent.js";
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "fs";
import os from "os";
import path from "path";
import { setTimeout as sleep } from "timers/promises";
import { safeDeleteDirectoryWithin } from "../../../dist/lib/utils.js";

const tempRoot = realpathSync(os.tmpdir());

const WORK_SECONDS = 3;
// How long after the start of the work a surviving command has surely ended.
const WORK_OVER_MS = WORK_SECONDS * 1000 + 1000;
// Longer than the 100ms guard in agent.agency, so its time is spent.
const CANCEL_DELAY_MS = 200;
const READY_LIMIT_MS = 30_000;
const EXIT_LIMIT_MS = 10_000;
const POLL_MS = 25;

// `ready` gets the child's process id, because the shell's parent is the
// child. `marker` appears only if the command is left to finish.
const COMMAND = `echo $PPID > ready; sleep ${WORK_SECONDS}; echo done > marker; echo finished`;

async function waitUntil(condition, limitMs) {
  const deadline = Date.now() + limitMs;
  while (!condition() && Date.now() < deadline) {
    await sleep(POLL_MS);
  }
  return condition();
}

function isRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === "ESRCH") {
      return false;
    }
    throw error;
  }
}

// How a node call ended: its value, the effects it asked about, or "cancelled".
async function outcomeOf(call) {
  try {
    const { data } = await call;
    if (agent.hasInterrupts(data)) {
      return { asked: data.map((interrupt) => interrupt.effect) };
    }
    return { returned: data };
  } catch (error) {
    if (["AgencyCancelledError", "AgencyAbort"].includes(error.name)) {
      return "cancelled";
    }
    return { threw: `${error.name}: ${error.message}` };
  }
}

// Starts a call that runs a child, waits until the child's command is
// running, and cancels if asked to. Then reports how the call ended and what
// became of the child. It stays until a surviving command would have ended,
// because this process's own exit would stop the child too.
async function observe(start, { cancel }) {
  const dir = mkdtempSync(path.join(tempRoot, "subprocess-cancel-"));
  const readyFile = path.join(dir, "ready");
  const controller = new AbortController();
  try {
    const outcome = outcomeOf(start(dir, controller.signal));
    const isReady = () => existsSync(readyFile) && readFileSync(readyFile, "utf8").endsWith("\n");
    if (!(await waitUntil(isReady, READY_LIMIT_MS))) {
      throw new Error(`the child's command never started in ${dir}`);
    }
    const workOver = sleep(WORK_OVER_MS);
    const pid = Number(readFileSync(readyFile, "utf8"));
    const wasRunning = isRunning(pid);
    if (cancel) {
      await sleep(CANCEL_DELAY_MS);
      controller.abort();
    }
    const outcomeSeen = await outcome;
    const childExited = await waitUntil(() => !isRunning(pid), EXIT_LIMIT_MS);
    await workOver;
    const workFinished = existsSync(path.join(dir, "marker"));
    return { outcome: outcomeSeen, wasRunning, childExited, workFinished };
  } finally {
    safeDeleteDirectoryWithin(tempRoot, dir);
  }
}

// The first leg has a signal of its own, which is never aborted. The resume
// is given the signal that `observe` aborts.
async function resumeWork(dir, abortSignal) {
  const firstLeg = new AbortController();
  const paused = await agent.askThenWork(COMMAND, dir, { abortSignal: firstLeg.signal });
  const answers = paused.data.map(() => agent.approve());
  return agent.respondToInterrupts(paused.data, answers, { abortSignal });
}

const startNode = (node) => (dir, abortSignal) => node(COMMAND, dir, { abortSignal });

const cases = {
  notCancelled: observe(startNode(agent.work), { cancel: false }),
  firstRun: observe(startNode(agent.work), { cancel: true }),
  afterResume: observe(resumeWork, { cancel: true }),
  lostRace: observe(startNode(agent.loseRace), { cancel: false }),
  underSpentGuard: observe(startNode(agent.workUnderSpentGuard), { cancel: true }),
};

// The cases run at the same time, so together they take about as long as one.
const observations = await Promise.all(Object.values(cases));
const results = Object.fromEntries(
  Object.keys(cases).map((name, index) => [name, observations[index]]),
);

writeFileSync("__result.json", JSON.stringify(results, null, 2));
