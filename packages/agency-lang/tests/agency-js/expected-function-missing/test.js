import { show, keep, question, hasInterrupts, approve, respondToInterrupts } from "./agent.js";
import { nodeHost } from "agency-lang/runtime";
import { writeFileSync } from "fs";

const displayImage = { run: async ({ path }) => `shown ${path}` };
const note = { run: async ({ text }) => `host kept ${text}` };
const ask = {
  interrupt: { effect: "app::ask", message: "Ask the person?" },
  run: async ({ question }) => `asked ${question}`,
};

/** What a call that should be refused before it starts threw. */
const refusal = async (start) => {
  try {
    await start();
    return "it ran";
  } catch (error) {
    return `${error.name}: ${error.message}`;
  }
};

// A host with no functions: the program needs `displayImage`, so no node
// of it starts, not even one that never calls it.
const noFunctionsShow = await refusal(() => show({ host: nodeHost() }));
const noFunctionsKeep = await refusal(() => keep({ host: nodeHost() }));

// The required function is there. The optional ones fall back.
const required = nodeHost({ functions: { displayImage } });
const shown = await show({ host: required });
const fellBack = await keep({ host: required });
const askedNobody = await question({ host: required });

// The host provides an optional function: its own runs, not the body.
const all = nodeHost({ functions: { displayImage, note, ask } });
const hostKept = await keep({ host: all });

// Paused at the host's interrupt, then resumed on a host that lost the required
// function: the resume is refused before it starts.
const pausedOne = await question({ host: all });
const lostRequired = await refusal(() =>
  respondToInterrupts(pausedOne.data, [approve()], { invocation: { host: nodeHost() } }),
);

// Paused at the host's interrupt, then resumed on a host that lost the optional
// function the call was paused in. The call goes back to the host branch
// and fails there. It does not start the fallback body halfway.
const pausedTwo = await question({ host: all });
const lostOptional = await respondToInterrupts(pausedTwo.data, [approve()], {
  invocation: { host: required },
});

const result = {
  noFunctionsShow,
  noFunctionsKeep,
  shown: shown.data,
  fellBack: fellBack.data,
  askedNobody: askedNobody.data,
  hostKept: hostKept.data,
  pausedAtTheInterrupt: hasInterrupts(pausedOne.data),
  lostRequired,
  lostOptionalSucceeded: lostOptional.data.success,
  lostOptionalError: lostOptional.data.error,
};

writeFileSync("__result.json", JSON.stringify(result, null, 2));
