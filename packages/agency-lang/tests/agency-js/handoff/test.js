import {
  basic,
  persona,
  notAlone,
  siblingPause,
  threadInside,
  subthreadInside,
  pauseInside,
  rejectInside,
  failureInside,
  rejectHandoff,
  nested,
  pauseWithPersona,
  twoDispatches,
  twoHandoffs,
  handoffWithDraft,
  objectResult,
  nestedPause,
  asyncHandoff,
  explicitMessages,
  callerSystemVisible,
  twoAsyncHandoffs,
  cancelledHandoff,
  feedbackBeforeHandoff,
  guardStopsHandoff,
  warningInsideHandoff,
  respondToInterrupts,
  approve,
  reject,
  __setLLMClient,
} from "./agent.js";
import { writeFileSync } from "fs";
import { ToolCall } from "smoltalk";

// Record every request the model sees, in order. The last request of a
// node is the caller's final round, which shows the caller's thread
// after the handoff came back.
const makeCapture = () => {
  const state = { requests: [], toolStarts: [] };
  const callbacks = {
    onLLMCallStart: ({ messages }) => {
      state.requests.push(messages);
    },
    onToolCallStart: ({ toolName }) => {
      state.toolStarts.push(toolName);
    },
  };
  return { state, callbacks };
};

const text = (message) =>
  typeof message.content === "string" ? message.content : JSON.stringify(message.content);
const roles = (messages) => messages.map((message) => message.role);
const last = (state) => state.requests[state.requests.length - 1];
const count = (messages, needle) =>
  messages.filter((message) => text(message).includes(needle)).length;
const hasToolCalls = (message) => Array.isArray(message.toolCalls) && message.toolCalls.length > 0;
const toolTexts = (messages) =>
  messages
    .filter((message) => message.role === "tool")
    .map(text)
    .sort();

// Would a real provider accept this request? The mock client accepts
// anything, so this is the check that a handoff never leaves a dangling
// tool call behind: every assistant message that carries N tool calls
// is followed by exactly N tool messages, tool messages appear nowhere
// else, and a request never ends on an assistant message.
const wellFormed = (messages) => {
  let owed = 0;
  for (const message of messages) {
    if (message.role === "tool") {
      if (owed === 0) {
        return false;
      }
      owed -= 1;
      continue;
    }
    if (owed > 0) {
      return false;
    }
    if (message.role === "assistant" && hasToolCalls(message)) {
      owed = message.toolCalls.length;
    }
  }
  return owed === 0 && messages[messages.length - 1]?.role !== "assistant";
};
const allWellFormed = (state) => state.requests.every(wellFormed);

const results = {};

// The subagent's messages land on the caller's thread: the tool call is
// dropped, the leaf tool's exchange stays paired, and the resume message
// carries the result. The subagent's first request shows it saw the
// caller's history, and nothing on the thread narrates the dispatch.
{
  const { state, callbacks } = makeCapture();
  const result = await basic({ callbacks });
  const final = last(state);
  const subagentFirst = state.requests[1];
  results.basic = {
    result: result.data,
    requestCount: state.requests.length,
    allWellFormed: allWellFormed(state),
    roles: roles(final),
    noDispatchNarration: count(final, "dispatching") === 0,
    toolTexts: toolTexts(final),
    resumeCarriesResult: text(final[final.length - 1]).includes(
      "[subagent finished. inner answer]",
    ),
    subagentSawCaller:
      text(subagentFirst[0]) === "Answer with the subagent." &&
      count(subagentFirst, "dispatching") === 0,
    toolStarts: state.toolStarts,
  };
}

// A system message the body pushes is visible to the body's own request
// and gone from the caller's thread afterwards.
{
  const { state, callbacks } = makeCapture();
  const result = await persona({ callbacks });
  results.persona = {
    result: result.data,
    requestCount: state.requests.length,
    allWellFormed: allWellFormed(state),
    bodySawPersona: count(state.requests[1], "persona: be terse"),
    callerKeptPersona: count(last(state), "persona: be terse"),
    roles: roles(last(state)),
  };
}

// A handoff beside another call runs after it. The model listed the
// handoff first, and the sibling still ran first: the body's first
// request already holds the sibling's tool result. The assistant message
// keeps the sibling's call and loses the handoff's.
{
  const { state, callbacks } = makeCapture();
  const result = await notAlone({ callbacks });
  const final = last(state);
  const bodyFirst = state.requests[1];
  results.notAlone = {
    result: result.data,
    requestCount: state.requests.length,
    allWellFormed: allWellFormed(state),
    roles: roles(final),
    siblingRan: toolTexts(final).includes("value-of-k3"),
    bodySawSibling: toolTexts(bodyFirst).includes("value-of-k3"),
    keptCalls: final[1].toolCalls.map((call) => call.name),
    resumeCarriesResult: count(final, "[subagent finished. notAlone inner]"),
    toolStarts: state.toolStarts,
  };
}

// A sibling pauses. The handoff has not started when the run pauses;
// after the approval the sibling finishes and then the handoff runs.
{
  const { state, callbacks } = makeCapture();
  const paused = await siblingPause({ callbacks });
  const requestsAtPause = state.requests.length;
  const toolStartsAtPause = [...state.toolStarts];
  const resumed = await respondToInterrupts(paused.data, [approve()], {
    metadata: { callbacks },
  });
  const final = last(state);
  results.siblingPause = {
    result: resumed.data,
    requestsAtPause,
    toolStartsAtPause,
    requestCount: state.requests.length,
    allWellFormed: allWellFormed(state),
    bodySawSibling: toolTexts(state.requests[1]).includes("ran p5"),
    roles: roles(final),
    resumes: count(final, "[subagent finished. siblingPause inner]"),
    toolStarts: state.toolStarts,
  };
}

// thread {} inside a handoff body still isolates: the body's request
// starts empty and none of its messages reach the caller.
{
  const { state, callbacks } = makeCapture();
  const result = await threadInside({ callbacks });
  results.threadInside = {
    result: result.data,
    requestCount: state.requests.length,
    allWellFormed: allWellFormed(state),
    bodyRequestLength: state.requests[1].length,
    roles: roles(last(state)),
    resume: count(last(state), "[threadedAgent finished. threaded answer]"),
  };
}

// subthread {} inside a handoff body inherits the caller's history and
// does not flow back.
{
  const { state, callbacks } = makeCapture();
  const result = await subthreadInside({ callbacks });
  results.subthreadInside = {
    result: result.data,
    requestCount: state.requests.length,
    allWellFormed: allWellFormed(state),
    bodySawCaller: count(state.requests[1], text(state.requests[0][0])) >= 1,
    roles: roles(last(state)),
    resume: count(last(state), "[subthreadedAgent finished. subthreaded answer]"),
  };
}

// An interrupt inside the body pauses the run. After approval the run
// resumes without a second marker or a second resume message.
{
  const { state, callbacks } = makeCapture();
  const paused = await pauseInside({ callbacks });
  const pausedWithInterrupt = Array.isArray(paused.data) && paused.data[0]?.type === "interrupt";
  const resumed = await respondToInterrupts(paused.data, [approve()], {
    metadata: { callbacks },
  });
  const final = last(state);
  results.pauseInside = {
    pausedWithInterrupt,
    result: resumed.data,
    requestCount: state.requests.length,
    allWellFormed: allWellFormed(state),
    markers: count(final, "[dispatching pausingAgent"),
    resumes: count(final, "pausingAgent finished"),
    roles: roles(final),
    toolTexts: toolTexts(final),
  };
}

// The same pause, rejected. The rejection is the leaf tool's, inside the
// body, so it reaches the body's own model as a tool message and the
// body still hands back normally.
{
  const { state, callbacks } = makeCapture();
  const paused = await rejectInside({ callbacks });
  const resumed = await respondToInterrupts(paused.data, [reject("not today")], {
    metadata: { callbacks },
  });
  const final = last(state);
  results.rejectInside = {
    result: resumed.data,
    requestCount: state.requests.length,
    allWellFormed: allWellFormed(state),
    rejectionSeenByBody: count(final, "Tool call rejected: not today"),
    markers: count(final, "[dispatching pausingAgent"),
    resumes: count(final, "[pausingAgent finished. rejected answer]"),
    roles: roles(final),
  };
}

// A body that returns a failure hands back with no tool message anywhere.
// Its messages are still on the caller's thread, so the resume message
// says it stopped and points the caller at that work instead of carrying
// a bare error.
{
  const { state, callbacks } = makeCapture();
  const result = await failureInside({ callbacks });
  const final = last(state);
  results.failureInside = {
    result: result.data,
    requestCount: state.requests.length,
    allWellFormed: allWellFormed(state),
    roles: roles(final),
    resumeSaysStopped: count(final, "[failingAgent stopped before finishing: boom]"),
    resumePointsAtWork: count(final, "Its work so far is in the messages above"),
    finishedLineAbsent: count(final, "[failingAgent finished.") === 0,
  };
}

// The handoff call itself is rejected: the body raises before its
// llm(), the rejection makes the body return a rejected failure, and the
// outer loop's recordRejection hands back through the resume message.
// No tool message anywhere, and the marker stays.
{
  const { state, callbacks } = makeCapture();
  const paused = await rejectHandoff({ callbacks });
  const resumed = await respondToInterrupts(paused.data, [reject("nope")], {
    metadata: { callbacks },
  });
  const final = last(state);
  results.rejectHandoff = {
    result: resumed.data,
    requestCount: state.requests.length,
    allWellFormed: allWellFormed(state),
    roles: roles(final),
    markers: count(final, "[dispatching gatedAgent"),
    resumeCarriesRejection: count(final, "[gatedAgent finished. Tool call rejected: nope"),
  };
}

// A handoff inside a handoff: two markers, two resumes, no tool
// messages, all on the one thread.
{
  const { state, callbacks } = makeCapture();
  const result = await nested({ callbacks });
  const final = last(state);
  results.nested = {
    result: result.data,
    requestCount: state.requests.length,
    allWellFormed: allWellFormed(state),
    roles: roles(final),
    markers: count(final, "[dispatching"),
    resumes: count(final, "finished."),
    toolMessages: final.filter((message) => message.role === "tool").length,
  };
}

// The body pushes a persona and then pauses. Stripping it after the
// resume needs the start index recorded before the checkpoint.
{
  const { state, callbacks } = makeCapture();
  const paused = await pauseWithPersona({ callbacks });
  const resumed = await respondToInterrupts(paused.data, [approve()], {
    metadata: { callbacks },
  });
  const final = last(state);
  results.pauseWithPersona = {
    result: resumed.data,
    requestCount: state.requests.length,
    allWellFormed: allWellFormed(state),
    bodySawPersona: count(state.requests[1], "persona: be patient"),
    callerKeptPersona: count(final, "persona: be patient"),
    markers: count(final, "[dispatching pausingPersonaAgent"),
    roles: roles(final),
  };
}

// The same agent dispatched twice. ensureSystemMessage pushes the persona
// on each dispatch, because the hand-back strips it, and never twice
// within one dispatch.
{
  const { state, callbacks } = makeCapture();
  const result = await twoDispatches({ callbacks });
  const final = last(state);
  results.twoDispatches = {
    result: result.data,
    requestCount: state.requests.length,
    allWellFormed: allWellFormed(state),
    firstBodySawPersona: count(state.requests[1], "persona: be terse"),
    secondBodySawPersona: count(state.requests[3], "persona: be terse"),
    callerKeptPersona: count(final, "persona: be terse"),
    markers: count(final, "[dispatching terseAgent"),
    resumes: count(final, "terseAgent finished"),
  };
}

// Two handoffs in one round: both are refused, neither runs.
{
  const { state, callbacks } = makeCapture();
  const result = await twoHandoffs({ callbacks });
  const final = last(state);
  results.twoHandoffs = {
    result: result.data,
    requestCount: state.requests.length,
    allWellFormed: allWellFormed(state),
    refused: count(final, "only one of them can run per response"),
    refusalNamesBoth: count(final, "subagent and personaAgent were called in the same response"),
    toolStarts: state.toolStarts,
    markers: count(final, "[dispatching"),
  };
}

// A handoff beside an intrinsic saveDraft call: the draft is filed
// first, then the handoff runs.
{
  const { state, callbacks } = makeCapture();
  const draftIds = [];
  const noteDraft = ({ toolName, toolCallId }) => {
    if (toolName === "saveDraft") {
      draftIds.push(toolCallId);
    }
  };
  const result = await handoffWithDraft({
    callbacks: {
      ...callbacks,
      onToolCallStart: (data) => {
        callbacks.onToolCallStart(data);
        noteDraft(data);
      },
      onToolCallEnd: noteDraft,
    },
  });
  const final = last(state);
  results.handoffWithDraft = {
    result: result.data,
    requestCount: state.requests.length,
    allWellFormed: allWellFormed(state),
    roles: roles(final),
    resumeCarriesResult: count(final, "[subagent finished. draft inner]"),
    toolStarts: state.toolStarts,
    draftStartAndEndShareAnId:
      draftIds.length === 2 && Boolean(draftIds[0]) && draftIds[0] === draftIds[1],
  };
}

// A structured return value is stringified into the resume message.
{
  const { state, callbacks } = makeCapture();
  const result = await objectResult({ callbacks });
  const final = last(state);
  results.objectResult = {
    result: result.data,
    requestCount: state.requests.length,
    allWellFormed: allWellFormed(state),
    roles: roles(final),
    resumeCarriesJson: count(final, '[objectAgent finished. {"answer":"obj","n":1}]'),
  };
}

// A pause inside a handoff inside a handoff: two runPrompt frames each
// hold their own start index, and both resume without duplicating a
// marker or a resume message.
{
  const { state, callbacks } = makeCapture();
  const paused = await nestedPause({ callbacks });
  const resumed = await respondToInterrupts(paused.data, [approve()], {
    metadata: { callbacks },
  });
  const final = last(state);
  results.nestedPause = {
    result: resumed.data,
    requestCount: state.requests.length,
    allWellFormed: allWellFormed(state),
    roles: roles(final),
    markers: count(final, "[dispatching"),
    resumes: count(final, "finished."),
    toolTexts: toolTexts(final),
  };
}

// A handoff inside an async prompt lands on the prompt's subthread. The
// main thread's next request must not see any of it.
{
  const { state, callbacks } = makeCapture();
  const result = await asyncHandoff({ callbacks });
  const final = last(state);
  results.asyncHandoff = {
    result: result.data,
    requestCount: state.requests.length,
    allWellFormed: allWellFormed(state),
    bodySawCaller: count(state.requests[1], text(state.requests[0][0])) >= 1,
    asyncFinalRoles: roles(state.requests[2]),
    mainThreadRoles: roles(final),
    mainThreadSawHandoff: count(final, "[dispatching") + count(final, "async inner"),
  };
}

// Explicit messages seed the active thread, so a handoff inside that
// prompt lands on the active thread and the next request sees all of it.
{
  const { state, callbacks } = makeCapture();
  const result = await explicitMessages({ callbacks });
  const final = last(state);
  results.explicitMessages = {
    result: result.data,
    requestCount: state.requests.length,
    allWellFormed: allWellFormed(state),
    bodySawExplicit:
      count(state.requests[1], "earlier context") === 1 &&
      count(state.requests[1], "Answer with the subagent.") === 1,
    explicitFinalRoles: roles(state.requests[2]),
    activeThreadRoles: roles(final),
    activeThreadSawHandoff: count(final, "[dispatching") + count(final, "explicit inner"),
  };
}

// The caller's own system prompt is visible to the body and is still
// there after the hand-back; the strip reaches only past the marker.
{
  const { state, callbacks } = makeCapture();
  const result = await callerSystemVisible({ callbacks });
  const final = last(state);
  results.callerSystemVisible = {
    result: result.data,
    requestCount: state.requests.length,
    allWellFormed: allWellFormed(state),
    bodySawCallerRules: count(state.requests[1], "caller rules"),
    bodySawOwnPersona: count(state.requests[1], "persona: be terse"),
    callerKeptRules: count(final, "caller rules"),
    callerKeptPersona: count(final, "persona: be terse"),
    roles: roles(final),
  };
}

// The scenarios below need a model that answers by what it was asked,
// because their requests interleave and a queue in call order would
// hand the wrong script to the wrong prompt. `lastUserText` is the most
// recent user message of the request.
const USAGE = { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0, totalTokens: 2 };
const COST = { inputCost: 0, outputCost: 0, totalCost: 0, currency: "USD" };
const lastUserText = (config) => {
  const json = config.messages.map((message) =>
    typeof message.toJSON === "function" ? message.toJSON() : message,
  );
  const user = [...json].reverse().find((message) => message.role === "user");
  return typeof user?.content === "string" ? user.content : "";
};
const answer = (output) => ({
  success: true,
  value: { output, toolCalls: [], model: "test", usage: USAGE, cost: COST },
});
const dispatch = (name, args) => ({
  success: true,
  value: {
    output: null,
    toolCalls: [new ToolCall(`call-${name}`, name, args)],
    model: "test",
    usage: USAGE,
    cost: COST,
  },
});
const parkUntilAbort = (config) =>
  new Promise((resolve, reject) => {
    const abortError = () =>
      Object.assign(new Error("Request was aborted."), { name: "AbortError" });
    const signal = config?.abortSignal;
    if (!signal) {
      reject(new Error("expected an abortSignal on the parked request"));
      return;
    }
    if (signal.aborted) {
      reject(abortError());
      return;
    }
    signal.addEventListener("abort", () => reject(abortError()));
  });
const answeringClient = (rules) => ({
  async text(config) {
    return rules(lastUserText(config), config);
  },
  async *textStream(config) {
    const reply = await this.text(config);
    yield { type: "done", result: reply.value };
  },
  async embed() {
    return { success: false, error: "not implemented" };
  },
});

// Two async prompts, each dispatching a handoff at the same time. Each
// prompt's final request holds exactly its own body; the main thread
// holds neither.
{
  __setLLMClient(
    answeringClient((asked) => {
      if (asked === "A" || asked === "B") {
        return dispatch("subagent", { question: asked });
      }
      if (asked.startsWith("brief:")) {
        return answer("inner");
      }
      if (asked.startsWith("[subagent finished")) {
        return answer("async done");
      }
      return answer("main sees");
    }),
  );
  const { state, callbacks } = makeCapture();
  const result = await twoAsyncHandoffs({ callbacks });
  const finals = state.requests.filter((messages) => count(messages, "[subagent finished") === 1);
  const main = last(state);
  results.twoAsyncHandoffs = {
    result: result.data,
    requestCount: state.requests.length,
    allWellFormed: allWellFormed(state),
    asyncFinals: finals.length,
    eachFinalHoldsOneBody: finals.every(
      (messages) =>
        roles(messages).join(",") === "user,user,assistant,user" &&
        count(messages, "[dispatching subagent") === 0 &&
        count(messages, "brief: " + text(messages[0])) === 1,
    ),
    mainThreadRoles: roles(main),
    mainThreadSawHandoff: count(main, "[dispatching"),
  };
}

// A race loser inside a handoff body. The winner is held until the
// loser's body has pushed its persona and sent its request, so the abort
// lands mid-body. The persona is gone from the loser's thread afterwards;
// the resume message is the record of the attempt.
{
  let releaseWinner = () => {};
  const parkedRequestStarted = new Promise((resolve) => {
    releaseWinner = resolve;
  });
  __setLLMClient(
    answeringClient(async (asked, config) => {
      if (asked === "fast") {
        await parkedRequestStarted;
        return answer("fast");
      }
      if (asked === "slow") {
        return dispatch("parkingAgent", { question: "p" });
      }
      releaseWinner();
      return parkUntilAbort(config);
    }),
  );
  const { state, callbacks } = makeCapture();
  const result = await cancelledHandoff({ callbacks });
  const threads = Array.isArray(result.data) ? result.data : [];
  const loser = threads.find((messages) => count(messages, "[parkingAgent finished.") === 1);
  results.cancelledHandoff = {
    loserThreadFound: loser !== undefined,
    parkedRequestSawPersona: state.requests.some(
      (messages) =>
        count(messages, "parked: p") === 1 && count(messages, "persona: be parked") === 1,
    ),
    loserKeptPersona: loser === undefined ? null : count(loser, "persona: be parked"),
    loserKeptMarker: loser === undefined ? null : count(loser, "[dispatching parkingAgent"),
    loserMarkedCancelled: loser === undefined ? null : count(loser, "[Response cancelled.]"),
  };
}

// The first request's charge trips a cost guard. The guard fires after
// the sibling ran and before the handoff started, and the approval's
// message lands between the sibling's tool result and the body's first
// request.
{
  const PRICED = {
    inputCost: 0.000001,
    outputCost: 0.000001,
    totalCost: 0.000002,
    currency: "USD",
  };
  __setLLMClient(
    answeringClient((asked) => {
      if (asked === "Check the key and ask the subagent.") {
        return {
          success: true,
          value: {
            output: null,
            toolCalls: [
              new ToolCall("call-lookup", "lookup", { key: "k9" }),
              new ToolCall("call-subagent", "subagent", { question: "f1" }),
            ],
            model: "test",
            usage: USAGE,
            cost: PRICED,
          },
        };
      }
      if (asked.startsWith("brief:")) {
        return answer("feedback inner");
      }
      return answer("feedback done");
    }),
  );
  const { state, callbacks } = makeCapture();
  // The guard and tool starts in the order they happened.
  const events = [];
  const result = await feedbackBeforeHandoff({
    callbacks: {
      ...callbacks,
      onToolCallStart: ({ toolName }) => events.push(toolName),
      onFunctionStart: ({ functionName }) => {
        if (functionName === "noteGuard") {
          events.push("guard");
        }
      },
    },
  });
  const bodyFirst = state.requests[1];
  const feedbackAt = bodyFirst.findIndex((message) =>
    text(message).includes("budget raised: keep it short"),
  );
  const siblingAt = bodyFirst.findIndex((message) => text(message) === "value-of-k9");
  const briefAt = bodyFirst.findIndex((message) => text(message).startsWith("brief: f1"));
  results.feedbackBeforeHandoff = {
    result: result.data,
    requestCount: state.requests.length,
    allWellFormed: allWellFormed(state),
    bodySawFeedback: feedbackAt !== -1,
    feedbackAfterSibling: siblingAt !== -1 && siblingAt < feedbackAt,
    feedbackBeforeBrief: feedbackAt !== -1 && feedbackAt < briefAt,
    feedbackDeliveredOnce: count(last(state), "budget raised: keep it short"),
    events,
  };
}

// The same trip, rejected. The round ends at the gate between the
// sibling and the handoff. The handoff's tool call gets a tool message
// saying it was not run, so the next request on the thread is well formed.
{
  const PRICED = {
    inputCost: 0.000001,
    outputCost: 0.000001,
    totalCost: 0.000002,
    currency: "USD",
  };
  __setLLMClient(
    answeringClient((asked) => {
      if (asked === "Look up the key and ask the subagent.") {
        return {
          success: true,
          value: {
            output: null,
            toolCalls: [
              new ToolCall("call-lookup", "lookup", { key: "k10" }),
              new ToolCall("call-subagent", "subagent", { question: "g1" }),
            ],
            model: "test",
            usage: USAGE,
            cost: PRICED,
          },
        };
      }
      return answer("after");
    }),
  );
  const { state, callbacks } = makeCapture();
  const result = await guardStopsHandoff({ callbacks });
  const final = last(state);
  results.guardStopsHandoff = {
    result: result.data,
    requestCount: state.requests.length,
    allWellFormed: allWellFormed(state),
    roles: roles(final),
    toolTexts: toolTexts(final),
    toolStarts: state.toolStarts,
  };
}

// A round warning sent inside a handoff body lands on the caller's thread,
// which the body shares, and expires when the body's call returns. The
// body's last request carries it; the caller's next request does not.
{
  __setLLMClient(
    answeringClient((asked) => {
      if (asked === "Answer with the briefed agent.") {
        return dispatch("briefedAgent", { question: "w1" });
      }
      if (asked === "brief: w1") {
        return dispatch("lookup", { key: "w" });
      }
      if (asked.startsWith("This is the last tool round")) {
        return answer("briefed inner");
      }
      return answer("briefed done");
    }),
  );
  const { state, callbacks } = makeCapture();
  const result = await warningInsideHandoff({ callbacks });
  results.warningInsideHandoff = {
    result: result.data,
    requestCount: state.requests.length,
    allWellFormed: allWellFormed(state),
    bodySawFinalWarning: count(state.requests[2], "last tool round"),
    callerSawWarning: count(last(state), "tool round"),
  };
}

writeFileSync("__result.json", JSON.stringify(results, null, 2));
