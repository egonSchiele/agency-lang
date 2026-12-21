import { open, look, hasInterrupts, approve, reject, respondToInterrupts } from "./agent.js";
import { nodeHost } from "agency-lang/runtime";
import { writeFileSync } from "fs";

// Every URL the host's function was really called with.
const opened = [];
const openUrl = (interrupt) => ({
  interrupt,
  run: async ({ url }) => {
    opened.push(url);
    return `opened ${url}`;
  },
});
const find = { run: async ({ name }) => `${name} in the drawer` };
const host = nodeHost({
  functions: { openUrl: openUrl({ effect: "app::open", message: "Open this page?" }), find },
});
const invocation = { host };

// With no handler and no policy, the interrupt reaches this program. Its
// data is the call's arguments.
const paused = await open("https://example.com", { host });
const interrupt = hasInterrupts(paused.data) ? paused.data[0] : null;
const calledBeforeApproval = opened.length;
const approved = await respondToInterrupts(paused.data, [approve()], { invocation });

// A policy rule that matches the data approves a call with no pause.
const policy = {
  "app::open": [{ match: { url: "https://github.com/*" }, action: "approve" }],
};
const byPolicy = await open("https://github.com/egonSchiele", { host, policy });

// A rejection returns a failure and never calls the host.
const second = await open("https://unwanted.test", { host });
const rejected = await respondToInterrupts(second.data, [reject("not that one")], { invocation });

// An interrupt whose effect the declaration does not list refuses the call.
const otherHost = nodeHost({
  functions: { openUrl: openUrl({ effect: "app::other", message: "Open?" }), find },
});
const unlisted = await open("https://example.com", { host: otherHost });

const looked = await look("the key", { host });

const result = {
  interruptEffect: interrupt?.effect,
  interruptMessage: interrupt?.message,
  interruptData: interrupt?.data,
  calledBeforeApproval,
  approvedValue: approved.data.value,
  byPolicyPaused: hasInterrupts(byPolicy.data),
  byPolicyValue: byPolicy.data.value,
  rejectedSucceeded: rejected.data.success,
  rejectedError: rejected.data.error,
  unlistedSucceeded: unlisted.data.success,
  unlistedSaysToListIt: String(unlisted.data.error).includes("Add it: `raises <app::other>`."),
  looked: looked.data,
  opened,
};

writeFileSync("__result.json", JSON.stringify(result, null, 2));
