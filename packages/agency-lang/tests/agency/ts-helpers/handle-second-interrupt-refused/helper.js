import { agency } from "agency-lang/runtime";

const first = { effect: "test::first", message: "first", data: { asked: "first" } };
const second = { effect: "test::second", message: "second", data: { asked: "second" } };

// What a refused raise reports, or the message of any other error.
function describeError(error) {
  return String(error.message).includes("already raised an interrupt")
    ? "refused"
    : `another error: ${error.message}`;
}

// Raises twice through one handle, one after the other. Every raise through
// a handle is stored under one key, so on resume the second raise would get
// the first one's answer with nobody asked. The handle refuses it.
export async function askOneAfterTheOther() {
  const run = agency.current();
  const firstAnswer = await run.interrupt(first);
  let secondRaise = "raised";
  try {
    await run.interrupt(second);
  } catch (error) {
    secondRaise = describeError(error);
  }
  return { firstAnswer: firstAnswer.type, secondRaise };
}

// Raises two interrupts at the same time. They would share the one key too:
// if neither were answered by a handler, only the second would reach the
// user, and both raises would get its answer. The handle refuses the second.
export async function askBothAtOnce() {
  const run = agency.current();
  const [firstRaise, secondRaise] = await Promise.allSettled([
    run.interrupt(first),
    run.interrupt(second),
  ]);
  return {
    firstAnswer: firstRaise.status === "fulfilled" ? firstRaise.value.type : "not answered",
    secondRaise: secondRaise.status === "rejected" ? describeError(secondRaise.reason) : "raised",
  };
}

const written = [];

async function writeOne(item) {
  const answer = await agency.current().interrupt({
    effect: "test::write",
    message: `write ${item}?`,
    data: { what: item },
  });
  if (answer.type === "approve") {
    written.push(item);
  }
}

// Raises once for each item, each raise inside its own `run.call`. Every
// `run.call` makes a new run, and all of them are in one step, so the raises
// would share one key (issue #1749). The step refuses the second raise.
export async function writeEach(items) {
  const run = agency.current();
  written.length = 0;
  let secondRaise = "raised";
  for (const item of items) {
    try {
      await run.call(() => writeOne(item));
    } catch (error) {
      // A raise that pauses throws the signal that stops the step. Passing
      // it on is what lets the run pause.
      if (describeError(error) !== "refused") throw error;
      secondRaise = "refused";
      break;
    }
  }
  return { written: [...written], secondRaise };
}
