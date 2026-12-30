import * as agent from "./agent.js";
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "fs";
import os from "os";
import path from "path";
import { setTimeout as sleep } from "timers/promises";
import { safeDeleteDirectoryWithin } from "../../../dist/lib/utils.js";

const tempRoot = realpathSync(os.tmpdir());

// How long the child's command works, and how long after it starts the
// cancel comes.
const QUICK = { workSeconds: 3, cancelDelayMs: 200 };
// For the 5s guard in agent.agency. The guard starts before the command does,
// so 5.5s after the command starts its time is spent. The command is still
// working then.
const PAST_THE_GUARD = { workSeconds: 9, cancelDelayMs: 5500 };
// How long after the work should end a surviving command has surely ended.
const WORK_OVER_MARGIN_MS = 1000;
const READY_LIMIT_MS = 30_000;
const EXIT_LIMIT_MS = 10_000;
const POLL_MS = 25;

// `ready` gets the child's process id, because the shell's parent is the
// child. `marker` appears only if the command is left to finish.
const commandFor = (workSeconds) =>
  `echo $PPID > ready; sleep ${workSeconds}; echo done > marker; echo finished`;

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
async function observe(name, start, { cancel, timing = QUICK }) {
  const dir = mkdtempSync(path.join(tempRoot, "subprocess-cancel-"));
  const readyFile = path.join(dir, "ready");
  const controller = new AbortController();
  try {
    const command = commandFor(timing.workSeconds);
    const outcome = outcomeOf(start(command, dir, controller.signal));
    // Set when the call ends. If that happens before the command starts, there
    // is nothing to observe, and waiting longer would not change that.
    let ended = null;
    outcome.then((seen) => {
      ended = { seen };
    });
    const isReady = () => existsSync(readyFile) && readFileSync(readyFile, "utf8").endsWith("\n");
    await waitUntil(() => isReady() || ended !== null, READY_LIMIT_MS);
    if (!isReady()) {
      const why =
        ended === null
          ? `was still running after ${READY_LIMIT_MS}ms`
          : `ended first: ${JSON.stringify(ended.seen)}`;
      throw new Error(`${name}: the child's command never started. The call ${why}`);
    }
    const workOver = sleep(timing.workSeconds * 1000 + WORK_OVER_MARGIN_MS);
    const pid = Number(readFileSync(readyFile, "utf8"));
    const wasRunning = isRunning(pid);
    // `loseRace` waits for this file before it lets the other arm win. Without
    // it, the race could end and stop the child before the line above ran.
    writeFileSync(path.join(dir, "seen"), "seen\n");
    if (cancel) {
      await sleep(timing.cancelDelayMs);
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
async function resumeWork(command, dir, abortSignal) {
  const firstLeg = new AbortController();
  const paused = await agent.askThenWork(command, dir, { abortSignal: firstLeg.signal });
  const answers = paused.data.map(() => agent.approve());
  return agent.respondToInterrupts(paused.data, answers, { abortSignal });
}

const startNode = (node) => (command, dir, abortSignal) => node(command, dir, { abortSignal });

const cases = {
  notCancelled: { start: startNode(agent.work), cancel: false },
  firstRun: { start: startNode(agent.work), cancel: true },
  afterResume: { start: resumeWork, cancel: true },
  lostRace: { start: startNode(agent.loseRace), cancel: false },
  underSpentGuard: {
    start: startNode(agent.workUnderSpentGuard),
    cancel: true,
    timing: PAST_THE_GUARD,
  },
};

// The cases run at the same time, so together they take about as long as the
// longest one.
const names = Object.keys(cases);
const observations = await Promise.all(
  names.map((name) => observe(name, cases[name].start, cases[name])),
);
const results = Object.fromEntries(names.map((name, index) => [name, observations[index]]));

writeFileSync("__result.json", JSON.stringify(results, null, 2));
