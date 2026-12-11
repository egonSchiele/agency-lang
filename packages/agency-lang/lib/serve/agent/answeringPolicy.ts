// The policy an answering run of `agency agent --listen` works under. It is
// the built-in `recommended` policy cut down to the effects that read: an
// answering run reads the session's folder for another agent and changes
// nothing. Whatever this policy does not approve is declined, and nobody
// is asked (`served.agency`). See docs/dev/agents/agent-listening.md.
import { recommendedAutoApprovePolicy } from "../../runtime/builtinPolicies.js";
import type { Policy } from "../../runtime/policy.js";

/** The effects `recommended` approves that an answering run keeps, with
 *  `recommended`'s own rules. Each one reads, or launches something whose
 *  own effects come back through this same policy (`std::run`). */
export const ANSWERING_EFFECTS = [
  "std::read",
  "std::readBinary",
  "std::ls",
  "std::glob",
  "std::grep",
  "std::env",
  "std::bash::readonly",
  "std::run",
  "std::memory::recall",
  "std::skills::skillsDir",
  "std::skills::commandsDir",
  "std::toolbox::scan",
  "std::git::status",
  "std::git::log",
  "std::git::diff",
  "std::git::show",
  "std::git::branchList",
  "std::git::remoteList",
  "std::git::blame",
  "std::git::stashList",
  "std::github::prGet",
  "std::github::prList",
  "std::github::prDiff",
  "std::github::prFiles",
  "std::github::prReviewList",
  "std::github::prReviewCommentList",
  "std::github::prChecks",
  "std::github::issueGet",
  "std::github::issueList",
  "std::github::issueCommentList",
  "std::github::issueSearch",
  "std::github::runGet",
  "std::github::runLog",
  "std::github::runJobs",
  "std::github::runList",
  "std::github::checkRunAnnotations",
  "std::wikipedia::search",
  "std::wikipedia::summary",
  "std::wikipedia::article",
  "std::http::fetch",
  "std::http::fetchJSON",
  "std::http::fetchMarkdown",
  "std::weather",
  "std::search",
  "std::tavilySearch",
];

/** The effects `recommended` approves that an answering run does not. Each
 *  one changes something the session's user owns. */
export const NOT_FOR_ANSWERING = [
  // Files: `recommended` approves these in the agent's scratch folders,
  // the session's own among them.
  "std::write",
  "std::writeBinary",
  "std::edit",
  "std::mkdir",
  "std::remove",
  // The user's memory, which their own sessions read later.
  "std::memory::remember",
  "std::memory::forget",
  "std::memory::enableMemory",
  "std::memory::disableMemory",
  // The toolbox's own files under the agent home.
  "std::toolbox::recordUse",
  "std::toolbox::writeFile",
  "std::toolbox::createStaging",
  "std::toolbox::removeStaging",
  "std::toolbox::removeStagedFile",
  // The user's screen and clipboard.
  "std::notify",
  "std::clipboardCopy",
  // `agency doc` and `agency literate` write their output files, and
  // `recommended` approves both.
  "std::exec",
  // The host's shell sandbox is part of what contains an answering run.
  "std::bash::outsideSandbox",
];

/** `recommended`'s rules for `ANSWERING_EFFECTS` and nothing else. For
 *  `served.agency`. */
export function _answeringPolicy(): Policy {
  const policy: Policy = {};
  for (const effect of ANSWERING_EFFECTS) {
    const rules = recommendedAutoApprovePolicy[effect];
    if (rules !== undefined) {
      policy[effect] = rules;
    }
  }
  return policy;
}
