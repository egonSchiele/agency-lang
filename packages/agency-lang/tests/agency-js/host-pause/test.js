import "./fakeClock.mjs";
import * as agent from "./agent.js";
import { writeFileSync } from "fs";
import { record, recorded, startCase } from "./helpers.mjs";
import { DebuggerState } from "../../../dist/lib/debugger/debuggerState.js";

// More stops than any case here needs. A run that stops at one statement
// forever reaches it.
const MAX_STOPS = 40;

const DEBUGGER_REWIND_SIZE = 30;

function abortedController() {
  const controller = new AbortController();
  controller.abort();
  return controller;
}

function abortedSignal() {
  return abortedController().signal;
}

// Runs a node to its end, answering every interrupt and resuming every
// pause. Each stop goes through JSON, as it does when it is stored.
//
//   first      the signals for the first leg, as `pause` and `cancel`
//              controllers a helper can abort
//   resumeWith the options for each later leg
//   answer     how the person answers an interrupt
//   change     may edit the saved interrupts before they are answered
//
// `stops` says what the host saw. A pause says how many guards were on the
// stack when it landed.
async function runCase(nodeName, options = {}) {
  const { first = {}, resumeWith = () => ({}), answer = agent.approve, change = () => {} } = options;
  startCase(first);
  const stops = [];
  const outcome = (rest) => ({ stops, recorded: [...recorded], ...rest });
  try {
    let result = await agent[nodeName]({
      pauseSignal: first.pause?.signal,
      abortSignal: first.cancel?.signal,
    });
    while (stops.length < MAX_STOPS) {
      const saved = JSON.parse(JSON.stringify(result.data ?? null));
      if (agent.isPaused(saved)) {
        stops.push(`paused with ${saved.checkpoint.stack.guards?.length ?? 0} guards`);
        result = await agent.resumeFromCheckpoint(saved, resumeWith());
      } else if (agent.hasInterrupts(saved)) {
        stops.push(...saved.map((interrupt) => `asked ${interrupt.data?.what ?? interrupt.effect}`));
        change(saved);
        result = await agent.respondToInterrupts(saved, saved.map(() => answer()), resumeWith());
      } else {
        return outcome({ value: saved });
      }
    }
    return outcome({ gaveUp: true });
  } catch (error) {
    return outcome({ threw: error.name });
  }
}

// A pause that a helper requests while the node runs.
const pauseInside = () => ({ first: { pause: new AbortController() } });

// The same, with "resumed" recorded among what the program did. That shows
// where the pause landed.
const pauseInsideRecorded = () => ({
  ...pauseInside(),
  resumeWith: () => {
    record("resumed");
    return {};
  },
});

// The first resume, and only that one, has a pause requested before it
// starts.
function pauseOnFirstResume() {
  let used = false;
  return () => {
    if (used) {
      return {};
    }
    used = true;
    return { pauseSignal: abortedSignal() };
  };
}

const pauseOnEveryResume = () => ({ pauseSignal: abortedSignal() });

// Puts the saved guard just over its 60 second limit.
function spendTheBudget(saved) {
  for (const interrupt of saved) {
    interrupt.checkpoint.stack.guards[0].elapsedMs = 60_001;
  }
}

// Whether the host saw more than one pause, for a case where the number
// depends on how many statements the program is compiled to.
function summed({ stops, ...rest }) {
  const pauses = stops.filter((stop) => stop.startsWith("paused"));
  return {
    asked: stops.filter((stop) => stop.startsWith("asked")),
    pausedMoreThanOnce: pauses.length > 1,
    ...rest,
  };
}

async function withDebugger(attached, nodeName, options) {
  agent.__setDebugger(attached);
  const result = await runCase(nodeName, options);
  agent.__setDebugger(null);
  return result;
}

// Stops only at a `debugger()` statement.
async function letRun(nodeName) {
  const attached = new DebuggerState(DEBUGGER_REWIND_SIZE);
  attached.running();
  return withDebugger(attached, nodeName);
}

// Stops at every statement the debugger can stop at. The debugger's stop is
// an interrupt, and approving it goes on.
async function stepThrough(nodeName) {
  const attached = new DebuggerState(DEBUGGER_REWIND_SIZE);
  attached.stepping();
  const { stops, ...rest } = await withDebugger(attached, nodeName, {
    change: () => attached.stepping(),
  });
  return { stoppedMoreThanOnce: stops.length > 1, ...rest };
}

// Stops once, and is let go with a pause requested.
async function pauseAfterStop(nodeName) {
  const attached = new DebuggerState(DEBUGGER_REWIND_SIZE);
  attached.stepping();
  return withDebugger(attached, nodeName, {
    change: () => attached.running(),
    resumeWith: pauseOnFirstResume(),
  });
}

const results = {
  inACall: await runCase("inACall", { resumeWith: pauseOnFirstResume() }),
  inAFork: await runCase("inAFork", { resumeWith: pauseOnFirstResume() }),
  inAThread: await runCase("inAThread", { resumeWith: pauseOnFirstResume() }),
  threeSteps: summed(
    await runCase("threeSteps", {
      first: { pause: abortedController() },
      resumeWith: pauseOnEveryResume,
    }),
  ),
  askInLoop: summed(await runCase("askInLoop", { resumeWith: pauseOnEveryResume })),
  guarded: await runCase("guarded", pauseInside()),
  nestedGuards: await runCase("nestedGuards", pauseInside()),
  trippedAfterAnswer: await runCase("trippedAfterAnswer", {
    resumeWith: pauseOnFirstResume(),
    change: spendTheBudget,
  }),
  extendedAfterAnswer: await runCase("extendedAfterAnswer", {
    resumeWith: pauseOnFirstResume(),
    change: spendTheBudget,
  }),
  handlerCallsOnResume: await runCase("handlerCallsOnResume", { change: spendTheBudget }),
  inFinalize: await runCase("inFinalize", pauseInside()),
  inFinalizeCall: await runCase("inFinalizeCall", pauseInside()),
  debuggerInFinalize: await letRun("debuggerInFinalize"),
  debuggerAtGuard: await stepThrough("debuggerAtGuard"),
  pauseAfterDebuggerStop: await pauseAfterStop("threeSteps"),
  twoCalls: await runCase("twoCalls", pauseInside()),
  fallback: await runCase("fallback", pauseInside()),
  throwsItsOwn: await runCase("throwsItsOwn", pauseInside()),
  retriesFiveTimes: await runCase("retriesFiveTimes", pauseInside()),
  cancelledInCatch: await runCase("cancelledInCatch", {
    first: { pause: new AbortController(), cancel: new AbortController() },
  }),
  raiseInCatch: await runCase("raiseInCatch", pauseInside()),
  listOfALoop: await runCase("listOfALoop", pauseInside()),
  pauseInLastRound: await runCase("pauseInLastRound", pauseInsideRecorded()),
  pauseInHelperLoop: await runCase("pauseInHelperLoop", pauseInsideRecorded()),
  pauseInHelperSteps: await runCase("pauseInHelperSteps", pauseInsideRecorded()),
  pauseAfterRejection: await runCase("pauseAfterRejection", pauseInsideRecorded()),
  pauseInSharedStep: await runCase("pauseInSharedStep", pauseInsideRecorded()),
  // The same nodes with no pause, to compare with.
  lastRoundNoPause: await runCase("pauseInLastRound"),
  helperLoopNoPause: await runCase("pauseInHelperLoop"),
  helperStepsNoPause: await runCase("pauseInHelperSteps"),
  afterRejectionNoPause: await runCase("pauseAfterRejection"),
  sharedStepNoPause: await runCase("pauseInSharedStep"),
};

writeFileSync("__result.json", JSON.stringify(results, null, 2));
