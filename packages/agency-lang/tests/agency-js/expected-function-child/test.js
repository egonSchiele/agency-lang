// A tool file run in a child process calls functions the host of this
// program provides. See docs/dev/language/expected-functions.md.
import { runTool, runWaiting, learnTool, hasInterrupts, approve, respondToInterrupts } from "./agent.js";
import { nodeHost } from "agency-lang/runtime";
import { writeFileSync } from "fs";
import { contained, containedConfig, containedHost } from "../containment.mjs";

// Every URL the host's function was really called with, in this process.
const opened = [];
// How each `wait` call ended.
const waits = [];
const host = nodeHost({
  ...containedHost(),
  functions: {
    openUrl: {
      interrupt: { effect: "app::open", message: "Open this page?" },
      run: async ({ url }) => {
        opened.push(url);
        return `opened ${url}`;
      },
    },
    // Never returns by itself: it ends when its signal aborts.
    wait: {
      run: (_args, call) =>
        new Promise((_resolve, reject) => {
          call.signal.addEventListener("abort", () => {
            waits.push("aborted");
            reject(new Error("the wait was aborted"));
          });
        }),
    },
  },
});

// Every run here is given the same `hostConfig`, a resume too.
const hostConfig = containedConfig();
const launch = { "std::run": [{ action: "approve" }] };
const launchAndOpen = { ...launch, "app::open": [{ action: "approve" }] };

/** What the child's node returned, out of `runFile`'s Result. */
const returnedBy = (data) => (data.success ? data.value.data : `run failed: ${data.error}`);

// The child's interrupt reaches this program. Nothing in the
// policy answers it, so the child pauses, and the host is not called.
const paused = await runTool("tool.agency", "https://example.com", { host, hostConfig, policy: launch });
const interrupt = hasInterrupts(paused.data) ? paused.data[0] : null;
const calledBeforeApproval = opened.length;
const approved = await respondToInterrupts(paused.data, [approve()], {
  invocation: { host, hostConfig, policy: launch },
});

// A rule of this program's approves the child's interrupt with no pause.
const byPolicy = await runTool("tool.agency", "https://agency-lang.com", {
  host,
  hostConfig,
  policy: launchAndOpen,
});

// A child of a child: the call is passed up through the middle process. A
// contained child can't start a program, so there the tool runs directly.
const grandchildFile = contained ? "tool.agency" : "middle.agency";
const grandchild = await runTool(grandchildFile, "https://grandchild.test", {
  host,
  hostConfig,
  policy: launchAndOpen,
});

// A tool approves its own call, and no rule of this program's mentions it.
// By default the tool's approval is enough. Under "propagate" it is not:
// the child pauses, and the host is not called.
const selfApproved = await runTool("selfApproving.agency", "https://self.test", {
  host,
  hostConfig,
  policy: launch,
});
const heldBack = await runTool("selfApproving.agency", "https://held-back.test", {
  host,
  policy: launch,
  hostConfig: containedConfig({ sandbox: { unansweredChildInterrupts: "propagate" } }),
});

// A tool that needs a function this host lacks does not start.
const needsMore = await runTool("needsMore.agency", "/tmp/chart.png", { host, hostConfig, policy: launch });

// Learning that file fails the same way, before any tool is called.
const learned = await learnTool("needsMore.agency", { host, hostConfig, policy: launch });
const learnedTool = await learnTool("tool.agency", { host, hostConfig, policy: launch });

// The child is killed at its time limit while it waits on the host. The
// host's function sees its signal abort.
const waited = await runWaiting({ host, hostConfig, policy: launch });
await new Promise((resolve) => setTimeout(resolve, 50));

const result = {
  interruptEffect: interrupt?.effect,
  interruptMessage: interrupt?.message,
  interruptData: interrupt?.data,
  calledBeforeApproval,
  approved: returnedBy(approved.data),
  byPolicyPaused: hasInterrupts(byPolicy.data),
  byPolicy: returnedBy(byPolicy.data),
  grandchild: returnedBy(grandchild.data),
  selfApproved: returnedBy(selfApproved.data),
  heldBackPaused: hasInterrupts(heldBack.data),
  needsMoreNamesTheFunction: String(returnedBy(needsMore.data)).includes(
    "This program needs the host function displayImage",
  ),
  learnNamesTheFunction: String(learned.data).includes(
    "This program needs the host function displayImage",
  ),
  learnedAToolTheHostCovers: learnedTool.data,
  waitedSucceeded: waited.data.success,
  waits,
  opened,
};

writeFileSync("__result.json", JSON.stringify(result, null, 2));
