import {
  handlerRejects,
  interactiveReject,
  fiveRejectionsRemove,
  destructiveReject,
  approvalResets,
  parallelRejectAndPause,
  emptyIdRounds,
  removalRace,
  callLimitKeeps,
  branchLimitRemoves,
  retryAllowed,
  branchRetryAllowed,
  toolReturnsReject,
  respondToInterrupts,
  approve,
  reject,
} from "./agent.js";
import { writeFileSync } from "fs";

// Capture every tool-role message the model sees, via onLLMCallStart:
// each round's request carries the tool results of the previous round.
const makeCapture = () => {
  const state = { toolMessages: [], toolStarts: 0, toolEnds: [], lastMessages: [] };
  const callbacks = {
    onLLMCallStart: ({ messages }) => {
      state.lastMessages = messages;
      for (const m of messages) {
        if (m.role === "tool") {
          const text = typeof m.content === "string" ? m.content : JSON.stringify(m.content);
          if (!state.toolMessages.includes(text)) state.toolMessages.push(text);
        }
      }
    },
    onToolCallStart: () => {
      state.toolStarts += 1;
    },
    onToolCallEnd: ({ toolName, result }) => {
      state.toolEnds.push({ toolName, rejected: result?.rejected === true });
    },
  };
  return { state, callbacks };
};

const seen = (state, substring) => state.toolMessages.some((m) => m.includes(substring));

const results = {};

// Handler rejects with a reason. The model must see the reason (not a
// generic error), the no-retry instruction, and — on the scripted
// identical retry — the already-rejected refusal, with the tool invoked
// only once.
{
  const { state, callbacks } = makeCapture();
  const result = await handlerRejects({ callbacks });
  results.handlerRejects = {
    result: result.data,
    toolStarts: state.toolStarts,
    toolEnds: state.toolEnds,
    reasonSeen: seen(state, "Tool call rejected: no tools for you"),
    noRetrySuffixSeen: seen(state, "Do not call this tool with the same arguments again"),
    identicalRetryRefused: seen(state, "was already rejected and will not be executed"),
    framedAsError: seen(state, "Error:"),
  };
}

// No handler: the run pauses, the test rejects interactively with a
// reason. After resume the model must see that reason.
{
  const { state, callbacks } = makeCapture();
  const paused = await interactiveReject({ callbacks });
  const endsAtPause = [...state.toolEnds];
  const pausedWithInterrupt =
    Array.isArray(paused.data) && paused.data[0]?.type === "interrupt";
  const resumed = await respondToInterrupts(
    paused.data,
    [reject("b is forbidden today")],
    { metadata: { callbacks } },
  );
  results.interactiveReject = {
    endsAtPause,
    toolEnds: state.toolEnds,
    pausedWithInterrupt,
    result: resumed.data,
    reasonSeen: seen(state, "Tool call rejected: b is forbidden today"),
  };
}

// Five consecutive rejections remove the tool: the fifth rejection's
// message says so, and the sixth scripted call never starts.
{
  const { state, callbacks } = makeCapture();
  const result = await fiveRejectionsRemove({ callbacks });
  results.fiveRejectionsRemove = {
    result: result.data,
    toolStarts: state.toolStarts,
    removalSeen: seen(state, "rejected too many times"),
  };
}

// A destructive def commits destructiveRan at entry, so its rejected gate
// is not a clean rejection: the destructive failure tier removes the tool
// immediately, and the second scripted call never starts.
{
  const { state, callbacks } = makeCapture();
  const result = await destructiveReject({ callbacks });
  results.destructiveReject = {
    result: result.data,
    toolStarts: state.toolStarts,
    destructiveTierSeen: seen(state, "Verify state manually"),
    rejectionPathSeen: seen(state, "Tool call rejected:"),
  };
}

// An approved call resets the count: four rejections, an approval, one
// more rejection, then another approved call. Without the reset, the
// post-approval rejection would be the fifth strike and the final call
// would never start (toolStarts 6, not 7).
{
  const { state, callbacks } = makeCapture();
  const result = await approvalResets({ callbacks });
  results.approvalResets = {
    result: result.data,
    toolStarts: state.toolStarts,
    removalSeen: seen(state, "rejected too many times"),
  };
}

// Replay safety: guardedTool is rejected while its parallel sibling
// pauses. On resume, the rejected branch's message is already in the
// checkpointed thread — the replay must not push a second one. The
// final request must hold exactly TWO tool messages (one rejection,
// one success), counted WITH duplicates via lastMessages.
{
  const { state, callbacks } = makeCapture();
  const paused = await parallelRejectAndPause({ callbacks });
  const endsAtPause = [...state.toolEnds];
  const pausedWithInterrupt =
    Array.isArray(paused.data) && paused.data[0]?.type === "interrupt";
  const resumed = await respondToInterrupts(paused.data, [approve()], {
    metadata: { callbacks },
  });
  const toolContents = state.lastMessages
    .filter((m) => m.role === "tool")
    .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)));
  results.parallelRejectAndPause = {
    endsAtPause,
    toolEnds: state.toolEnds,
    pausedWithInterrupt,
    result: resumed.data,
    toolMessagesInFinalRequest: toolContents.length,
    rejectionMessages: toolContents.filter((c) => c.includes("Tool call rejected: no guardedTool"))
      .length,
  };
}

// Empty-id providers: round 1's call (slug "0_") is rejected; round 2's
// fresh call shares the slug and must NOT be mistaken for a replay —
// both calls run, both rejection messages reach the final request.
{
  const { state, callbacks } = makeCapture();
  const result = await emptyIdRounds({ callbacks });
  const toolContents = state.lastMessages
    .filter((m) => m.role === "tool")
    .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)));
  results.emptyIdRounds = {
    result: result.data,
    toolStarts: state.toolStarts,
    toolMessagesInFinalRequest: toolContents.length,
    rejectionMessages: toolContents.filter((c) => c.startsWith("Tool call rejected: denied"))
      .length,
  };
}

// The removal race: the fifth consecutive rejection lands in the same
// parallel round as a sibling call that pauses for the user. The
// sibling started before the removal, so the approval must be honored
// on resume — the call runs and "ran keep" reaches the model, instead
// of a removal refusal that silently ignores the approval.
{
  const { state, callbacks } = makeCapture();
  const paused = await removalRace({ callbacks });
  const pausedWithInterrupt =
    Array.isArray(paused.data) && paused.data[0]?.type === "interrupt";
  const resumed = await respondToInterrupts(paused.data, [approve()], {
    metadata: { callbacks },
  });
  results.removalRace = {
    pausedWithInterrupt,
    result: resumed.data,
    approvedCallRan: seen(state, "ran keep"),
    removalSeen: seen(state, "rejected too many times"),
  };
}

// `maxToolRejections: 8` on the call: six rejections in a row, past the
// default of five, and the tool is never removed.
{
  const { state, callbacks } = makeCapture();
  const result = await callLimitKeeps({ callbacks });
  results.callLimitKeeps = {
    result: result.data,
    toolStarts: state.toolStarts,
    removalSeen: seen(state, "rejected too many times"),
  };
}

// `setLlmOptions({ maxToolRejections: 2 })`: the second rejection removes
// the tool, and the third scripted call never starts.
{
  const { state, callbacks } = makeCapture();
  const result = await branchLimitRemoves({ callbacks });
  results.branchLimitRemoves = {
    result: result.data,
    toolStarts: state.toolStarts,
    removalSeen: seen(state, "rejected too many times"),
  };
}

// `retryRejectedCalls: true`: the identical retry of a rejected call
// reaches the tool, is approved and runs. The rejection carries the
// reason and not the line that says a retry will not be executed. Set
// on the call, then for the branch with `setLlmOptions`.
for (const [name, run] of [
  ["retryAllowed", retryAllowed],
  ["branchRetryAllowed", branchRetryAllowed],
]) {
  const { state, callbacks } = makeCapture();
  const result = await run({ callbacks });
  results[name] = {
    result: result.data,
    toolStarts: state.toolStarts,
    reasonSeen: seen(state, "Tool call rejected: not yet"),
    noRetrySuffixSeen: seen(state, "Do not call this tool with the same arguments again"),
    identicalRetryRefused: seen(state, "was already rejected and will not be executed"),
    retryRan: seen(state, "ran again"),
  };
}

// The tool returns `reject("...")`. That counts as a rejection: the model reads
// the reason, and the scripted identical retry never starts the tool.
{
  const { state, callbacks } = makeCapture();
  const result = await toolReturnsReject({ callbacks });
  results.toolReturnsReject = {
    result: result.data,
    toolStarts: state.toolStarts,
    reasonSeen: seen(state, "Tool call rejected: the file is protected"),
    identicalRetryRefused: seen(state, "was already rejected and will not be executed"),
    rawRejectionSeen: seen(state, '"type":"reject"'),
  };
}

writeFileSync("__result.json", JSON.stringify(results, null, 2));
